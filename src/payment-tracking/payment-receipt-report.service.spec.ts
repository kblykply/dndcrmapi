import type { LogoDatabaseService } from '../logo-database/logo-database.service';
import type { PaymentTrackingSourceService } from './payment-tracking-source.service';
import type { SalesLedgerService } from './sales-ledger.service';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  PaymentReceiptReportService,
  PaymentReceiptDatabaseService,
} from './payment-receipt-report.service';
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
    query: jest.Mock<Promise<ReturnType<typeof row>[]>, []>;
    sourceBatchId: string;
    withSnapshot: jest.Mock<Promise<unknown>, [() => Promise<unknown>]>;
  };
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
    database = {
      query: jest
        .fn<Promise<ReturnType<typeof row>[]>, []>()
        .mockResolvedValue([row()]),
      sourceBatchId: 'batch-1',
      withSnapshot: jest.fn((callback: () => Promise<unknown>) => callback()),
    };
    service = new PaymentReceiptReportService(
      database as unknown as LogoDatabaseService,
      source as unknown as PaymentTrackingSourceService,
      ledger as unknown as SalesLedgerService,
      database as unknown as PaymentReceiptDatabaseService,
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
      transfer: 37787,
      total: 89774,
    });
  });
  it('filters other customer accounts and currencies before exposing any rows', async () => {
    database.query.mockResolvedValue([
      row(),
      row({ id: '2', customerCode: 'C2' }),
      row({ id: '3', currency: 'EUR' }),
      row({ id: '4', kind: 'transfer', amount: 0.01 }),
    ]);
    const result = await service.report(actor, key, true);
    expect(result.rows.map((row) => row.id)).toEqual(['1', '4']);
    expect(result.rows[0]).not.toHaveProperty('accountScope');
    expect(result.totals.total).toBe(5175.01);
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
    expect(database.query).not.toHaveBeenCalled();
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
    expect(database.query).not.toHaveBeenCalled();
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
      database.query.mockResolvedValue([
        row({ accountScope: JSON.stringify(proof) }),
      ]);
      await expect(service.report(actor, key, true)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    },
  );
  it('permits accounting to report the complete account without claiming a unit allocation', async () => {
    database.query.mockResolvedValue([row({ accountScope: '[]' })]);
    const result = await service.report(
      { id: 'finance', role: 'ACCOUNTING' },
      key,
      false,
    );
    expect(result.account.scope).toBe('customer_currency');
    expect(result.totals.cash).toBe(5175);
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
    expect(database.query).not.toHaveBeenCalled();
  });
  it('rejects a source version change while authorizing the case', async () => {
    database.sourceBatchId = 'new-batch';
    await expect(service.report(actor, key, true)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(database.query).not.toHaveBeenCalled();
  });
  it('never turns a failed Logo read into a zero-receipt report', async () => {
    database.query.mockRejectedValue(new Error('dataset unavailable'));
    await expect(service.report(actor, key, true)).rejects.toThrow(
      'dataset unavailable',
    );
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
