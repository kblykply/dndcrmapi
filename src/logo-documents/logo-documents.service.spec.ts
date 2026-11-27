import { LogoDocumentStorageService } from './logo-document-storage.service';
import { LogoDocumentsService } from './logo-documents.service';
import { normalizeDocuments, identityKey } from './core';
const identity = { customerCode: 'C-1', unitCode: 'A-1', currency: 'GBP' },
  key = identityKey(identity);
const actor = { id: 'sales', role: 'SALES' };
const document = normalizeDocuments([
  {
    ...identity,
    docId: 1,
    fileId: 2,
    fileName: 'i.pdf',
    fileSize: 99,
    relativePath: '2026/11/20261117/12/2.pdf',
    kind: 'invoice',
    invoiceOk: 'DND',
    complete: 1,
  },
])[0];
describe('Logo document current account authorization', () => {
  const db = { $queryRawUnsafe: jest.fn(), $transaction: jest.fn() },
    source = { snapshot: jest.fn() },
    ledger = { scoped: jest.fn() };
  const storage = { signedRead: jest.fn(), signedUpload: jest.fn() };
  let service: LogoDocumentsService;
  beforeEach(() => {
    jest.resetAllMocks();
    source.snapshot.mockResolvedValue({ cases: [{ key, identity }] });
    ledger.scoped.mockResolvedValue({ cases: [{ key, identity }] });
    db.$queryRawUnsafe.mockImplementation(async (q: string) =>
      q.includes('EXISTS')
        ? [{ online: false }]
        : q.includes('documents,')
          ? [{ documents: [document], updatedAt: new Date() }]
          : [],
    );
    service = new LogoDocumentsService(
      db as never,
      source as never,
      ledger as never,
      storage as unknown as LogoDocumentStorageService,
    );
  });
  it('lists metadata without triggering file transfer or queue mutations', async () => {
    const result = await service.list(actor, key, true);
    expect(result.documents[0].id).toBe(document.id);
    expect(result.documents[0]).not.toHaveProperty('relativePath');
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('denies an unowned case before touching document metadata', async () => {
    ledger.scoped.mockResolvedValue({ cases: [] });
    await expect(service.list(actor, key, true)).rejects.toThrow(
      'Cari bulunamadı',
    );
    expect(db.$queryRawUnsafe).not.toHaveBeenCalled();
  });
  it.each(['AGENCY_ENTRY', 'PREVIEW', 'AFTERSALES', 'CALLCENTER'])(
    'does not admit role %s',
    async (role) => {
      await expect(
        service.list({ ...actor, role }, key, true),
      ).rejects.toThrow();
      expect(db.$queryRawUnsafe).not.toHaveBeenCalled();
    },
  );
  it('denies SALES through the accounting endpoint', async () => {
    await expect(service.list(actor, key, false)).rejects.toThrow();
    expect(source.snapshot).not.toHaveBeenCalled();
  });
  it('denies a guessed document id even inside an allowed case', async () => {
    await expect(
      service.open(actor, key, 'f'.repeat(64), true),
    ).rejects.toThrow('Belge bulunamadı');
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('checks current ownership again for a cached file', async () => {
    ledger.scoped.mockResolvedValue({ cases: [] });
    await expect(
      service.status(actor, key, document.id, true),
    ).rejects.toThrow();
    expect(db.$queryRawUnsafe).not.toHaveBeenCalled();
  });
  it('does not enqueue unavailable service requests', async () => {
    await expect(service.refresh(actor, key, true)).rejects.toThrow(
      'Belgelere',
    );
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('does not disclose a shared PDF covering a foreign case', async () => {
    db.$queryRawUnsafe.mockImplementation(async (q: string) =>
      q.includes('documents,')
        ? [
            {
              documents: [{ ...document, caseKeys: [key, 'f'.repeat(64)] }],
              updatedAt: new Date(),
            },
          ]
        : [],
    );
    expect((await service.list(actor, key, true)).documents).toEqual([]);
  });
  it('allows accounting metadata without salesperson ownership', async () => {
    expect(
      (await service.list({ ...actor, role: 'ACCOUNTING' }, key, false))
        .documents,
    ).toHaveLength(1);
    expect(ledger.scoped).not.toHaveBeenCalled();
  });
  it('opens an existing cache without a worker, file read or upload request', async () => {
    storage.signedRead.mockResolvedValue(
      'https://private.example.invalid/temporary',
    );
    db.$queryRawUnsafe.mockImplementation(async (q: string) =>
      q.includes('documents,')
        ? [{ documents: [document], updatedAt: new Date() }]
        : q.includes('storagePath')
          ? [{ storagePath: 'test.pdf' }]
          : [],
    );
    await expect(service.open(actor, key, document.id, true)).resolves.toEqual({
      status: 'READY',
      url: 'https://private.example.invalid/temporary',
    });
    expect(storage.signedRead).toHaveBeenCalledTimes(1);
    expect(storage.signedUpload).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('queues only the requested PDF and deduplicates an existing transfer', async () => {
    let queued = false;
    const execute = jest.fn(async () => {
      queued = true;
      return 1;
    });
    db.$queryRawUnsafe.mockImplementation(async (q: string) => {
      if (q.includes('EXISTS')) return [{ online: true }];
      if (q.includes('documents,'))
        return [{ documents: [document], updatedAt: new Date() }];
      if (q.includes('SELECT status') && queued)
        return [{ status: 'QUEUED', createdAt: new Date(), leaseUntil: null }];
      if (q.includes('COUNT(*)')) return [{ n: 0 }];
      return [];
    });
    db.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<void>) =>
        callback({
          $queryRawUnsafe: db.$queryRawUnsafe,
          $executeRawUnsafe: execute,
        }),
    );
    storage.signedUpload.mockResolvedValue({
      url: 'https://private.example.invalid/scoped-upload',
      path: 'one.pdf',
    });
    await service.open(actor, key, document.id, true);
    await service.open(actor, key, document.id, true);
    expect(storage.signedUpload).toHaveBeenCalledTimes(1);
    expect(storage.signedUpload).toHaveBeenCalledWith(document.id);
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it('refreshes catalogue metadata without generating PDF upload access', async () => {
    const execute = jest.fn(async () => 1);
    db.$queryRawUnsafe.mockImplementation(async (q: string) =>
      q.includes('EXISTS')
        ? [{ online: true }]
        : q.includes('documents,')
          ? [{ documents: [document], updatedAt: new Date() }]
          : q.includes('COUNT(*)')
            ? [{ n: 0 }]
            : [],
    );
    db.$transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<void>) =>
        callback({
          $queryRawUnsafe: db.$queryRawUnsafe,
          $executeRawUnsafe: execute,
        }),
    );
    await service.refresh(actor, key, true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(storage.signedUpload).not.toHaveBeenCalled();
  });
});
