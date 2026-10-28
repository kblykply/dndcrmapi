import { importPaymentSnapshot } from './import-payment-snapshot';
import { PaymentTrackingSourceService, PAYMENT_ATTRIBUTE_QUERY } from '../payment-tracking/payment-tracking-source.service';
import { IMPORT_INVOICE_ATTRIBUTES_QUERY } from './invoice-attributes.query';
import { paymentSnapshotKey } from '../payment-tracking/payment-snapshot-key';
import { assertReadOnlyLogoQuery } from '../logo-database/logo-database.service';
import { PaymentTrackingCatalogService } from '../payment-tracking/payment-tracking-catalog.service';
import { PaymentTrackingGuard } from '../payment-tracking/payment-tracking.guard';

describe('Finance sync activation safety', () => {
  let query: jest.Mock;
  let calls: string[];
  let pool: any;
  let logo: any;
  beforeEach(() => {
    calls = [];
    jest
      .spyOn(PaymentTrackingSourceService.prototype, 'snapshot')
      .mockResolvedValue({
        unallocatedCreditSource: { status: 'available', recordCount: 0 }, recordCount: 100,
        cases: [{ id: 'fixture' }],
        authorizationSource: { status: 'available', unmatchedCases: 0 },
      } as any);
    jest
      .spyOn(PaymentTrackingCatalogService.prototype, 'requireView')
      .mockResolvedValue({} as any);
    logo = {
      query: jest.fn().mockResolvedValue([{ customerCode: 'fixture' }]),
    };
    query = jest.fn(async (sql: string) => {
      calls.push(sql);
      if (sql.includes("SET status='SUCCEEDED'"))
        return { rows: [{ id: 'job' }] };
      if (sql.includes('SELECT id FROM "FinanceSyncJob"'))
        return { rows: [{ id: 'job' }] };
      if (sql.startsWith('SELECT "recordCount"'))
        return { rows: [{ recordCount: 100, importedAt: new Date(0) }] };
      return { rows: [] };
    });
    pool = {
      connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
    };
  });
  afterEach(() => jest.restoreAllMocks());
  it('does not activate an import when closure records could not be read', async () => {
    jest.mocked(PaymentTrackingSourceService.prototype.snapshot).mockResolvedValue({ recordCount: 100, cases: [{ id: 'fixture' }], unallocatedCreditSource: { status: 'unavailable' } } as any);
    await expect(importPaymentSnapshot(logo, pool)).rejects.toThrow('SOURCE_CLOSURE_UNAVAILABLE');
    expect(pool.connect).not.toHaveBeenCalled();
  });
  it('imports complete invoice scope under the unchanged deployed snapshot key', async () => {
    expect(() => assertReadOnlyLogoQuery(IMPORT_INVOICE_ATTRIBUTES_QUERY)).not.toThrow();
    expect(paymentSnapshotKey(PAYMENT_ATTRIBUTE_QUERY)).toBe(
      'a2017deb2071b61510948062aced4ad9239fe4f46899d86dd03f7fcbf42263b2',
    );
    jest.mocked(PaymentTrackingSourceService.prototype.snapshot).mockImplementationOnce(async function (this: any) {
      await this.database.query(PAYMENT_ATTRIBUTE_QUERY, {});
      return { unallocatedCreditSource: { status: 'available', recordCount: 0 }, recordCount: 100, cases: [{ id: 'fixture' }], authorizationSource: { status: 'available', unmatchedCases: 0 } } as any;
    });
    await importPaymentSnapshot(logo, pool);
    expect(logo.query).toHaveBeenCalledWith(IMPORT_INVOICE_ATTRIBUTES_QUERY, {});
    expect(logo.query).not.toHaveBeenCalledWith(PAYMENT_ATTRIBUTE_QUERY, {});
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO "PaymentSourceDataset"'),
      [expect.any(String), paymentSnapshotKey(PAYMENT_ATTRIBUTE_QUERY), JSON.stringify([{ customerCode: 'fixture' }])],
    );
  });
  it.each([
    ['unavailable', 0, 'SOURCE_ATTRIBUTES_UNAVAILABLE'],
    ['available', 10, 'SOURCE_ATTRIBUTES_UNMATCHED'],
  ])('keeps the active snapshot when invoice attributes are %s', async (status, unmatchedCases, code) => {
    jest.mocked(PaymentTrackingSourceService.prototype.snapshot).mockResolvedValue({
      unallocatedCreditSource: { status: 'available', recordCount: 0 }, recordCount: 100,
      cases: [{ id: 'fixture' }],
      authorizationSource: { status, unmatchedCases },
    } as any);
    await expect(importPaymentSnapshot(logo, pool)).rejects.toThrow(code);
    expect(pool.connect).not.toHaveBeenCalled();
  });
  it('publishes the complete snapshot and success status in one transaction', async () => {
    await importPaymentSnapshot(logo, pool, { id: 'job', leaseToken: 'token' });
    const save = calls.findIndex((s) =>
      s.startsWith('INSERT INTO "PaymentSourceDataset"'),
    );
    const activate = calls.findIndex((s) =>
      s.startsWith('UPDATE "PaymentSourceBatch" SET active=true'),
    );
    const success = calls.findIndex((s) =>
      s.includes("SET status='SUCCEEDED'"),
    );
    expect(save).toBeGreaterThan(0);
    expect(activate).toBeGreaterThan(save);
    expect(success).toBeGreaterThan(activate);
    expect(calls.at(-1)).toBe('COMMIT');
    expect(calls.some((s) => /DELETE|TRUNCATE|CRM|Customer/.test(s))).toBe(
      false,
    );
  });
  it('rolls back if dataset storage fails, without activating a partial batch', async () => {
    const original = query.getMockImplementation()!;
    query.mockImplementation(async (sql, ...args) => {
      if (sql.startsWith('INSERT INTO "PaymentSourceDataset"'))
        throw new Error('storage unavailable');
      return original(sql, ...args);
    });
    await expect(
      importPaymentSnapshot(logo, pool, { id: 'job', leaseToken: 'token' }),
    ).rejects.toThrow('storage unavailable');
    expect(calls.at(-1)).toBe('ROLLBACK');
    expect(calls.some((s) => s.startsWith('UPDATE "PaymentSourceBatch"'))).toBe(
      false,
    );
  });
  it('prevents a worker whose lease expired from publishing data', async () => {
    query.mockResolvedValue({ rows: [] });
    await expect(
      importPaymentSnapshot(logo, pool, { id: 'job', leaseToken: 'old-token' }),
    ).rejects.toThrow('SYNC_LEASE_LOST');
    expect(
      query.mock.calls.some(([sql]) =>
        sql.startsWith('INSERT INTO "PaymentSourceBatch"'),
      ),
    ).toBe(false);
  });
  it('requires review before replacing the source with substantially fewer rows', async () => {
    const original = query.getMockImplementation()!;
    query.mockImplementation(async (sql, ...args) =>
      sql.startsWith('SELECT "recordCount"')
        ? { rows: [{ recordCount: 1000, importedAt: new Date(0) }] }
        : original(sql, ...args),
    );
    await expect(importPaymentSnapshot(logo, pool)).rejects.toThrow(
      'SOURCE_DROP_REVIEW',
    );
    expect(calls.at(-1)).toBe('ROLLBACK');
  });
  it.each(['ADMIN', 'ACCOUNTING'])('allows %s to trigger sync', (role) => {
    expect(
      new PaymentTrackingGuard().canActivate({
        switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
      } as any),
    ).toBe(true);
  });
  it.each(['MANAGER', 'SALES', 'CALLCENTER', 'PREVIEW'])(
    'rejects %s even for a direct API call',
    (role) => {
      expect(() =>
        new PaymentTrackingGuard().canActivate({
          switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
        } as any),
      ).toThrow();
    },
  );
});
