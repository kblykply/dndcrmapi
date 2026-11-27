import { LogoConfigService } from '../logo-database/logo-config.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { LogoDatabaseService } from '../logo-database/logo-database.service';
import { PaymentSnapshotDatabaseService } from './payment-snapshot-database.service';
import { PaymentTrackingSourceService } from './payment-tracking-source.service';
import { SalesLedgerService } from './sales-ledger.service';
import { assertCustomerCommunicationAllowed } from './payment-unallocated-credit';
import type { PaymentActor } from './payment-tracking.types';
import {
  normalizeReceipts,
  PAYMENT_RECEIPTS_QUERY,
  receiptTotals,
} from './payment-receipts';

@Injectable()
export class PaymentReceiptDatabaseService extends LogoDatabaseService {
  constructor(config: LogoConfigService) {
    super(config);
  }
}
@Injectable()
export class PaymentReceiptReportService {
  constructor(
    private readonly database: LogoDatabaseService,
    private readonly source: PaymentTrackingSourceService,
    private readonly ledger: SalesLedgerService,
    private readonly receipts: PaymentReceiptDatabaseService,
  ) {}
  async report(actor: PaymentActor, key: string, sales: boolean) {
    const flags = actor as PaymentActor & {
      originalRole?: string;
      isPreview?: boolean;
    };
    if (
      !(
        sales ? ['ADMIN', 'MANAGER', 'SALES'] : ['ADMIN', 'ACCOUNTING']
      ).includes(actor.role) ||
      flags.originalRole === 'PREVIEW' ||
      flags.isPreview
    )
      throw new ForbiddenException();
    if (!/^[a-f0-9]{64}$/.test(key))
      throw new BadRequestException('Geçersiz cari.');
    const database = this.database as PaymentSnapshotDatabaseService;
    const read = async () => {
      const snapshot = await this.source.snapshot(true);
      if (
        database.sourceBatchId &&
        snapshot.sourceBatchId !== database.sourceBatchId
      )
        throw new ConflictException(
          'Kaynak güncellendi. Raporu yeniden hazırlayın.',
        );
      const scoped = sales
        ? await this.ledger.scoped(actor, snapshot)
        : snapshot;
      const item = scoped.cases.find((item) => item.key === key);
      if (!item)
        throw new NotFoundException('Cari bulunamadı veya erişiminiz yok.');
      assertCustomerCommunicationAllowed(item);
      const customerCode = item.identity.customerCode,
        currency = item.identity.currency;
      if (!customerCode || !currency)
        throw new BadRequestException('Cari kimliği doğrulanamadı.');
      // A customer ledger movement can cover several units. Do not infer unit
      // ownership from free text or reveal another salesperson's customer rows.
      const accountCases = snapshot.cases.filter(
        (entry) =>
          entry.identity.customerCode === customerCode &&
          entry.identity.currency === currency,
      );
      const accessible = new Set(scoped.cases.map((entry) => entry.key));
      if (accountCases.some((entry) => !accessible.has(entry.key)))
        throw new ForbiddenException(
          'Bu cari kodu ve dövizdeki tüm daire hareketleri için erişiminiz yok.',
        );
      const allRows = normalizeReceipts(
        await this.receipts.query(PAYMENT_RECEIPTS_QUERY, {
          customerCode,
          currency,
        }),
      );
      const rows = allRows.filter(
        (row) => row.customerCode === customerCode && row.currency === currency,
      );
      if (sales) {
        const units = new Set(
          scoped.cases
            .filter(
              (entry) =>
                entry.identity.customerCode === customerCode &&
                entry.identity.currency === currency,
            )
            .map((entry) => entry.identity.unitCode),
        );
        if (
          rows.some(
            (row) =>
              !row.accountScope.length ||
              row.accountScope.some(
                (scope) =>
                  !units.has(scope.unitCode) ||
                  scope.invoiceOk.trim() !== 'DND' ||
                  scope.authorizationCode.trim() !== '',
              ),
          )
        )
          throw new ForbiddenException(
            'Cari hesabın tüm fatura ve daire kapsamı doğrulanamadı.',
          );
      }
      return {
        key,
        source: {
          importedAt: null,
          generatedAt: new Date().toISOString(),
          asOf: snapshot.asOf,
          sourceBatchId: snapshot.sourceBatchId ?? null,
        },
        account: {
          customerCode,
          customerName: rows[0]?.customerName || item.customerName,
          currency,
          unitCodes: [
            ...new Set(
              [
                ...accountCases.map((entry) => entry.identity.unitCode),
                ...rows.flatMap((row) =>
                  row.accountScope.map((scope) => scope.unitCode),
                ),
              ].filter((v): v is string => !!v),
            ),
          ].sort(),
          scope: 'customer_currency' as const,
        },
        rows: rows.map((row) => ({
          id: row.id,
          customerCode: row.customerCode,
          customerName: row.customerName,
          date: row.date,
          ficheNo: row.ficheNo,
          documentNo: row.documentNo,
          description: row.description,
          currency: row.currency,
          kind: row.kind,
          amount: row.amount,
        })),
        totals: receiptTotals(rows),
      };
    };
    return typeof database.withSnapshot === 'function'
      ? database.withSnapshot(read)
      : read();
  }
}
