import type { PrismaService } from '../prisma/prisma.service';
import type { PaymentTrackingSourceService } from './payment-tracking-source.service';
import type { SalesLedgerService } from './sales-ledger.service';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PaymentReceiptReportService } from './payment-receipt-report.service';
import {
  normalizeReceipts,
  PAYMENT_RECEIPTS_QUERY,
  receiptTotals,
} from './payment-receipts';
import { assertReadOnlyLogoQuery } from '../logo-database/logo-database.service';

const key = 'a'.repeat(64),
  sibling = 'b'.repeat(64);
const actor = { id: 'sales-1', role: 'SALES' };
const item = {
  key,
  identity: { customerCode: 'C1', unitCode: 'U1', currency: 'GBP' },
  customerName: 'Customer',
  unallocatedCredit: { status: 'clear', recordCount: 0 },
};
const scope = JSON.stringify([
  { unitCode: 'U1', invoiceOk: 'DND', authorizationCode: '' },
]);
const row = (overrides: Record<string, unknown> = {}) => ({
  id: '1',
  customerCode: 'C1',
  customerName: 'Customer',
  currency: 'GBP',
  date: '2026-03-04',
  ficheNo: '000001',
  documentNo: '5932',
  description: 'U1',
  kind: 'cash',
  amount: 5175,
  accountScope: scope,
  ...overrides,
});
describe('Receipt and transfer report', () => {
  type Snapshot = {
    cases: Array<typeof item>;
    sourceBatchId: string;
    importedAt: string;
    generatedAt: string;
    asOf: string;
  };
  let source: { snapshot: jest.Mock<Promise<Snapshot>, [boolean?]> };
  let ledger: {
    scoped: jest.Mock<Promise<Snapshot>, [typeof actor, Snapshot]>;
  };
  let database: {
    $queryRawUnsafe: jest.Mock<Promise<unknown[]>, [string, ...unknown[]]>;
    $executeRawUnsafe: jest.Mock;
    $transaction: jest.Mock;
  };
  let sourceRows: ReturnType<typeof row>[];
  let jobStatus: string;
  let updatedAt: Date;
  let online: boolean;
  let service: PaymentReceiptReportService;
  beforeEach(() => {
    source = {
      snapshot: jest.fn<Promise<Snapshot>, [boolean?]>().mockResolvedValue({
        cases: [item],
        sourceBatchId: 'batch-1',
        importedAt: '2026-11-27T10:00:00Z',
        generatedAt: '2026-11-27T10:01:00Z',
        asOf: '2026-11-27',
      }),
    };
    ledger = {
      scoped: jest
        .fn<Promise<Snapshot>, [typeof actor, Snapshot]>()
        .mockImplementation((_actor, snapshot) => Promise.resolve(snapshot)),
    };
    sourceRows = [row()];
    jobStatus = 'SUCCEEDED';
    updatedAt = new Date();
    online = true;
    database = {
      $queryRawUnsafe: jest.fn(async (query: string) => {
        if (query.includes('LogoDocumentWorker')) return [{ online }];
        if (query.includes('LogoReceiptReport'))
          return [
            {
              customerCode: 'C1',
              currency: 'GBP',
              updatedAt,
              rows: normalizeReceipts(sourceRows),
            },
          ];
        if (query.includes('COUNT(*)')) return [{ n: 0 }];
        if (query.includes('LogoDocumentJob'))
          return [
            {
              status: jobStatus,
              createdAt: new Date(Date.now() - 10_000),
              leaseUntil: null,
            },
          ];
        return [];
      }),
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      $transaction: jest.fn(
        (callback: (tx: typeof database) => Promise<unknown>) =>
          callback(database),
      ),
    };
    service = new PaymentReceiptReportService(
      database as unknown as PrismaService,
      source as unknown as PaymentTrackingSourceService,
      ledger as unknown as SalesLedgerService,
    );
  });
  it('uses read-only source movements and rounds the eight example transactions to the printed total', () => {
    expect(() => assertReadOnlyLogoQuery(PAYMENT_RECEIPTS_QUERY)).not.toThrow();
    const amounts = [5175, 33412, 10000, 15000, 6424, 6800, 6363, 6600];
    const rows = normalizeReceipts(
      amounts.map((amount, i) =>
        row({
          id: String(i + 1),
          amount,
          kind: [2, 3, 4, 6].includes(i) ? 'transfer' : 'cash',
        }),
      ),
    );
    expect(receiptTotals(rows)).toEqual({
      cash: 51987,
      bank: 0,
      card: 0,
      cheque: 0,
      note: 0,
      transfer: 37787,
      total: 89774,
    });
  });
  it('includes cash and cheque rows without any receipt document or attachment', async () => {
    sourceRows = [
      row({ ficheNo: '', documentNo: null }),
      row({ id: '2', kind: 'cheque', documentNo: '', amount: 250 }),
    ];
    const result = await service.report(actor, key, true);
    expect(result).toMatchObject({
      status: 'READY',
      report: {
        rows: [
          { id: '1', ficheNo: '', documentNo: '', kind: 'cash' },
          { id: '2', documentNo: '', kind: 'cheque' },
        ],
        totals: { cash: 5175, cheque: 250, total: 5425 },
      },
    });
    expect(result.report?.rows[0]).not.toHaveProperty('accountScope');
  });
  it.each([{ customerCode: 'C2' }, { currency: 'EUR' }])(
    'rejects out-of-scope cached rows without returning any content',
    async (otherScope) => {
      sourceRows.push(row({ id: '2', ...otherScope }));
      await expect(service.report(actor, key, true)).resolves.toMatchObject({
        status: 'FAILED',
      });
    },
  );
  it('enqueues a read request without any document ID or upload target', async () => {
    await expect(service.request(actor, key, true)).resolves.toEqual({
      status: 'QUEUED',
    });
    const [, , jobKey, caseKey, requestedBy, payload] = database
      .$executeRawUnsafe.mock.calls[0] as string[];
    expect(jobKey).toMatch(/^RECEIPTS:/);
    expect(caseKey).toBe(key);
    expect(requestedBy).toBe(actor.id);
    expect(JSON.parse(payload)).toEqual({
      identity: item.identity,
      reportType: 'receipts-v1',
    });
  });
  it('keeps active requests deduplicated and does not enqueue when the report worker is offline', async () => {
    jobStatus = 'QUEUED';
    await service.request(actor, key, true);
    expect(database.$executeRawUnsafe).not.toHaveBeenCalled();
    online = false;
    await expect(service.request(actor, key, true)).rejects.toThrow(
      'servisine',
    );
    expect(database.$executeRawUnsafe).not.toHaveBeenCalled();
  });
  it.each(['PREVIEW', 'AGENCY_ENTRY', 'CALLCENTER'])(
    'denies %s before any financial source read',
    async (role) => {
      await expect(
        service.report({ id: 'x', role }, key, true),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(source.snapshot).not.toHaveBeenCalled();
    },
  );
  it('does not allow a salesperson to call the finance endpoint', async () => {
    await expect(service.report(actor, key, false)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
  it('does not read receipt data for an unowned case', async () => {
    ledger.scoped.mockResolvedValue({
      ...(await source.snapshot()),
      cases: [],
    });
    await expect(service.report(actor, key, true)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(database.$queryRawUnsafe).not.toHaveBeenCalled();
  });
  it('blocks customer-wide reporting if another unit belongs to another salesperson', async () => {
    source.snapshot.mockResolvedValue({
      ...(await source.snapshot()),
      cases: [
        item,
        {
          ...item,
          key: sibling,
          identity: { ...item.identity, unitCode: 'U2' },
        },
      ],
    });
    ledger.scoped.mockResolvedValue({
      ...(await source.snapshot()),
      cases: [item],
    });
    await expect(service.report(actor, key, true)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(database.$queryRawUnsafe).not.toHaveBeenCalled();
  });
  it.each(
    [
      [{ unitCode: 'U2', invoiceOk: 'DND', authorizationCode: '' }],
      [{ unitCode: 'U1', invoiceOk: 'OTHER', authorizationCode: '' }],
      [{ unitCode: 'U1', invoiceOk: 'DND', authorizationCode: 'PRIVATE' }],
      [],
    ].map((proof) => ({ proof })),
  )(
    'requires independent complete invoice scope for sales',
    async ({ proof }) => {
      sourceRows = [row({ accountScope: JSON.stringify(proof) })];
      await expect(service.report(actor, key, true)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    },
  );
  it('permits accounting to report the complete account without claiming a unit allocation', async () => {
    sourceRows = [row({ accountScope: '[]' })];
    const result = await service.report(
      { id: 'finance', role: 'ACCOUNTING' },
      key,
      false,
    );
    expect(result.report?.account.scope).toBe('customer_currency');
    expect(result.report?.totals.cash).toBe(5175);
  });
  it('keeps the existing unallocated-credit export block', async () => {
    source.snapshot.mockResolvedValue({
      ...(await source.snapshot()),
      cases: [
        { ...item, unallocatedCredit: { status: 'blocked', recordCount: 1 } },
      ],
    });
    await expect(service.report(actor, key, true)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(database.$queryRawUnsafe).not.toHaveBeenCalled();
  });
  it('does not return stale rows or a zero report after a failed read', async () => {
    updatedAt = new Date(0);
    await expect(service.report(actor, key, true)).resolves.toMatchObject({
      status: 'FAILED',
    });
    updatedAt = new Date();
    jobStatus = 'FAILED';
    await expect(service.report(actor, key, true)).resolves.toMatchObject({
      status: 'FAILED',
    });
  });
  it.each(
    [
      [row(), row()],
      [row({ amount: null })],
      [row({ amount: NaN })],
      [row({ kind: 'invoice' })],
      [row({ accountScope: 'malformed' })],
    ].map((rows) => ({ rows })),
  )('rejects incomplete or duplicate source rows', ({ rows }) => {
    expect(() => normalizeReceipts(rows)).toThrow();
  });
});
