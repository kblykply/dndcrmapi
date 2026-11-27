import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { randomUUID } from 'node:crypto';
import {
  receiptReportKey,
  RECEIPT_WORKER_ID,
} from '../logo-documents/receipt-report-core';
import { PaymentTrackingSourceService } from './payment-tracking-source.service';
import { SalesLedgerService } from './sales-ledger.service';
import { assertCustomerCommunicationAllowed } from './payment-unallocated-credit';
import type { PaymentActor } from './payment-tracking.types';
import { normalizeReceipts, receiptTotals } from './payment-receipts';

interface SqlExecutor {
  $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}
interface ReportDatabase extends SqlExecutor {
  $transaction<T>(
    callback: (tx: SqlExecutor) => Promise<T>,
    options: { timeout: number },
  ): Promise<T>;
}
type Job = { status: string; createdAt: Date; leaseUntil: Date | null };
@Injectable()
export class PaymentReceiptReportService {
  private readonly db: ReportDatabase;
  constructor(
    prisma: PrismaService,
    private readonly source: PaymentTrackingSourceService,
    private readonly ledger: SalesLedgerService,
  ) {
    this.db = prisma as unknown as ReportDatabase;
  }
  private async access(actor: PaymentActor, key: string, sales: boolean) {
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
    const snapshot = await this.source.snapshot();
    const scoped = sales ? await this.ledger.scoped(actor, snapshot) : snapshot;
    const item = scoped.cases.find((item) => item.key === key);
    if (!item)
      throw new NotFoundException('Cari bulunamadı veya erişiminiz yok.');
    assertCustomerCommunicationAllowed(item);
    const customerCode = item.identity.customerCode,
      currency = item.identity.currency;
    if (!customerCode || !currency || !item.identity.unitCode)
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
    return { scoped, item, accountCases, customerCode, currency };
  }
  async request(actor: PaymentActor, key: string, sales: boolean) {
    const { item, customerCode, currency } = await this.access(
      actor,
      key,
      sales,
    );
    const online = await this.db.$queryRawUnsafe<Array<{ online: boolean }>>(
      `SELECT EXISTS(SELECT 1 FROM "LogoDocumentWorker" WHERE id=$1 AND "lastSeenAt">now()-interval '60 seconds') AS online`,
      RECEIPT_WORKER_ID,
    );
    if (!online[0]?.online)
      throw new ServiceUnavailableException(
        'Tahsilat raporu servisine şu anda ulaşılamıyor. Daha sonra tekrar deneyin.',
      );
    const jobKey = `RECEIPTS:${receiptReportKey({ customerCode, currency })}`;
    await this.db.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(
          'SELECT 1::int AS locked FROM pg_advisory_xact_lock(hashtextextended($1,0))',
          jobKey,
        );
        const existing = (
          await tx.$queryRawUnsafe<Job[]>(
            'SELECT status,"createdAt","leaseUntil" FROM "LogoDocumentJob" WHERE "jobKey"=$1',
            jobKey,
          )
        )[0];
        if (
          existing &&
          ['QUEUED', 'RUNNING'].includes(existing.status) &&
          Date.now() - new Date(existing.createdAt).getTime() < 15 * 60_000 &&
          (existing.status === 'QUEUED' ||
            (existing.leaseUntil &&
              new Date(existing.leaseUntil).getTime() > Date.now()))
        )
          return;
        const counts = await tx.$queryRawUnsafe<Array<{ n: number }>>(
          `SELECT COUNT(*)::int AS n FROM "LogoDocumentJob" WHERE "requestedById"=$1 AND status IN ('QUEUED','RUNNING') AND "createdAt">now()-interval '15 minutes'`,
          actor.id,
        );
        if ((counts[0]?.n ?? 0) >= 20)
          throw new HttpException(
            'Çok fazla rapor isteği var. Biraz sonra tekrar deneyin.',
            429,
          );
        await tx.$executeRawUnsafe(
          `INSERT INTO "LogoDocumentJob"(id,"jobKey",kind,"caseKey","requestedById",payload) VALUES($1::uuid,$2,'CATALOGUE',$3,$4,$5::jsonb)
        ON CONFLICT("jobKey") DO UPDATE SET id=EXCLUDED.id,"caseKey"=EXCLUDED."caseKey",payload=EXCLUDED.payload,"requestedById"=EXCLUDED."requestedById",status='QUEUED',attempts=0,"createdAt"=now(),"availableAt"=now(),"leaseToken"=NULL,"leaseUntil"=NULL,"finishedAt"=NULL,"errorCode"=NULL`,
          randomUUID(),
          jobKey,
          key,
          actor.id,
          JSON.stringify({
            identity: item.identity,
            reportType: 'receipts-v1',
          }),
        );
      },
      { timeout: 20000 },
    );
    return { status: 'QUEUED' };
  }
  async report(actor: PaymentActor, key: string, sales: boolean) {
    const { scoped, item, accountCases, customerCode, currency } =
      await this.access(actor, key, sales);
    const cacheKey = receiptReportKey({ customerCode, currency });
    const job = (
      await this.db.$queryRawUnsafe<Job[]>(
        'SELECT status,"createdAt","leaseUntil" FROM "LogoDocumentJob" WHERE "jobKey"=$1',
        `RECEIPTS:${cacheKey}`,
      )
    )[0];
    if (!job) return { status: 'NOT_REQUESTED' };
    if (
      ['QUEUED', 'RUNNING'].includes(job.status) &&
      Date.now() - new Date(job.createdAt).getTime() < 15 * 60_000
    )
      return { status: job.status };
    const failed = {
      status: 'FAILED',
      error: 'Tahsilat hareketleri okunamadı. Raporu yeniden hazırlayın.',
    };
    if (job.status !== 'SUCCEEDED') return failed;
    const cache = (
      await this.db.$queryRawUnsafe<
        Array<{
          customerCode: string;
          currency: string;
          rows: Record<string, unknown>[];
          updatedAt: Date;
        }>
      >(
        'SELECT "customerCode",currency,rows,"updatedAt" FROM "LogoReceiptReport" WHERE key=$1',
        cacheKey,
      )
    )[0];
    if (
      !cache ||
      new Date(cache.updatedAt) < new Date(job.createdAt) ||
      cache.customerCode !== customerCode ||
      cache.currency !== currency
    )
      return failed;
    let rows: ReturnType<typeof normalizeReceipts>;
    try {
      rows = normalizeReceipts(
        cache.rows.map((row) => ({
          ...row,
          accountScope: JSON.stringify(row.accountScope),
        })),
      );
      if (
        rows.some(
          (row) =>
            row.customerCode !== customerCode || row.currency !== currency,
        )
      )
        return failed;
    } catch {
      return failed;
    }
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
    const readAt = new Date(cache.updatedAt).toISOString();
    return {
      status: 'READY',
      report: {
        key,
        source: {
          importedAt: readAt,
          generatedAt: readAt,
          asOf: readAt.slice(0, 10),
          sourceBatchId: null,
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
      },
    };
  }
}
