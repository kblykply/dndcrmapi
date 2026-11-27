import { LogoDocumentStorageService } from './logo-document-storage.service';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  HttpException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentTrackingSourceService } from '../payment-tracking/payment-tracking-source.service';
import { SalesLedgerService } from '../payment-tracking/sales-ledger.service';
import type { PaymentActor } from '../payment-tracking/payment-tracking.types';
import {
  visibleDocuments,
  type LogoDocument,
  type DocumentIdentity,
} from './core';

type Catalogue = { documents: LogoDocument[]; updatedAt: Date };
type Job = {
  id: string;
  status: string;
  errorCode: string | null;
  createdAt: Date;
  leaseUntil: Date | null;
};
interface SqlExecutor {
  $queryRawUnsafe<T>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}
interface DocumentDatabase extends SqlExecutor {
  $transaction<T>(
    callback: (tx: SqlExecutor) => Promise<T>,
    options: { timeout: number },
  ): Promise<T>;
}
@Injectable()
export class LogoDocumentsService {
  private readonly db: DocumentDatabase;
  constructor(
    prisma: PrismaService,
    private readonly source: PaymentTrackingSourceService,
    private readonly ledger: SalesLedgerService,
    private readonly storage: LogoDocumentStorageService,
  ) {
    this.db = prisma as unknown as DocumentDatabase;
  }
  private async access(actor: PaymentActor, key: string, sales: boolean) {
    const flags = actor as PaymentActor & {
      originalRole?: string;
      isPreview?: boolean;
    };
    if (flags.originalRole === 'PREVIEW' || flags.isPreview)
      throw new ForbiddenException();
    if (!/^[a-f0-9]{64}$/.test(key))
      throw new BadRequestException('Geçersiz cari.');
    if (
      !(
        sales ? ['ADMIN', 'MANAGER', 'SALES'] : ['ADMIN', 'ACCOUNTING']
      ).includes(actor.role)
    )
      throw new ForbiddenException();
    const data = sales
      ? await this.ledger.scoped(actor)
      : await this.source.snapshot();
    const item = data.cases.find((item) => item.key === key);
    if (!item)
      throw new NotFoundException('Cari bulunamadı veya erişiminiz yok.');
    if (
      !item.identity.customerCode ||
      !item.identity.unitCode ||
      !item.identity.currency
    )
      throw new BadRequestException('Cari kimliği doğrulanamadı.');
    return {
      identity: item.identity as DocumentIdentity,
      keys: new Set(data.cases.map((item) => item.key)),
    };
  }
  private async online() {
    const rows = await this.db.$queryRawUnsafe<Array<{ online: boolean }>>(
      'SELECT EXISTS(SELECT 1 FROM "LogoDocumentWorker" WHERE "lastSeenAt">now()-interval \'60 seconds\') AS online',
    );
    return Boolean(rows[0]?.online);
  }
  private async catalogue(key: string) {
    return (
      await this.db.$queryRawUnsafe<Catalogue[]>(
        'SELECT documents,"updatedAt" FROM "LogoDocumentCatalogue" WHERE "caseKey"=$1',
        key,
      )
    )[0] as Catalogue | undefined;
  }
  private async job(jobKey: string) {
    return (
      await this.db.$queryRawUnsafe<Job[]>(
        'SELECT id,status,"errorCode","createdAt","leaseUntil" FROM "LogoDocumentJob" WHERE "jobKey"=$1',
        jobKey,
      )
    )[0] as Job | undefined;
  }
  private publicJob(job?: Job) {
    if (!job) return null;
    const expired =
      ['QUEUED', 'RUNNING'].includes(job.status) &&
      Date.now() - new Date(job.createdAt).getTime() > 15 * 60_000;
    return {
      status: expired ? 'FAILED' : job.status,
      error:
        expired || job.status === 'FAILED'
          ? 'Belgeye ulaşılamadı. Tekrar deneyin.'
          : null,
    };
  }
  async list(actor: PaymentActor, key: string, sales: boolean) {
    const scope = await this.access(actor, key, sales);
    const [catalogue, job, online] = await Promise.all([
      this.catalogue(key),
      this.job(`CATALOGUE:${key}`),
      this.online(),
    ]);
    const documents = visibleDocuments(
      catalogue?.documents ?? [],
      scope.keys,
      sales,
    );
    const cached = documents.length
      ? await this.db.$queryRawUnsafe<Array<{ id: string }>>(
          'SELECT id FROM "LogoDocumentCache" WHERE id=ANY($1::text[])',
          documents.map((item) => item.id),
        )
      : [];
    const ids = new Set(cached.map((item: { id: string }) => item.id));
    return {
      workerOnline: online,
      updatedAt: catalogue?.updatedAt ?? null,
      receiptLinksReady:
        catalogue?.documents.every((item) => Array.isArray(item.receiptIds)) ??
        false,
      job: this.publicJob(job),
      documents: documents.map((item) => ({
        id: item.id,
        fileName: item.fileName,
        fileSize: item.fileSize,
        kind: item.kind,
        receiptIds: item.receiptIds ?? [],
        number: item.number,
        date: item.date,
        cached: ids.has(item.id),
      })),
    };
  }
  async refresh(actor: PaymentActor, key: string, sales: boolean) {
    const scope = await this.access(actor, key, sales);
    await this.enqueue(actor, `CATALOGUE:${key}`, 'CATALOGUE', key, null, {
      identity: scope.identity,
    });
    return this.list(actor, key, sales);
  }
  private async document(
    actor: PaymentActor,
    key: string,
    id: string,
    sales: boolean,
  ) {
    const scope = await this.access(actor, key, sales);
    if (!/^[a-f0-9]{64}$/.test(id))
      throw new NotFoundException('Belge bulunamadı.');
    const catalogue = await this.catalogue(key);
    const document = visibleDocuments(
      catalogue?.documents ?? [],
      scope.keys,
      sales,
    ).find((item) => item.id === id && item.caseKeys.includes(key));
    if (!document)
      throw new NotFoundException('Belge bulunamadı veya erişiminiz yok.');
    return { document, identity: scope.identity };
  }
  private async cachedUrl(id: string) {
    const cached = (
      await this.db.$queryRawUnsafe<Array<{ storagePath: string }>>(
        'SELECT "storagePath" FROM "LogoDocumentCache" WHERE id=$1',
        id,
      )
    )[0];
    if (!cached) return null;
    return this.storage.signedRead(cached.storagePath);
  }

  async status(actor: PaymentActor, key: string, id: string, sales: boolean) {
    await this.document(actor, key, id, sales);
    const url = await this.cachedUrl(id);
    if (url) return { status: 'READY', url };
    const job = await this.job(`FETCH:${id}`);
    const publicJob = this.publicJob(job);
    return {
      status: publicJob?.status ?? 'NOT_REQUESTED',
      error: publicJob?.error ?? null,
    };
  }
  async open(actor: PaymentActor, key: string, id: string, sales: boolean) {
    const { document, identity } = await this.document(actor, key, id, sales);
    const url = await this.cachedUrl(id);
    if (url) return { status: 'READY', url };
    await this.enqueue(actor, `FETCH:${id}`, 'FETCH', key, id, {
      identity,
      document,
    });
    return { status: 'QUEUED' };
  }
  private async enqueue(
    actor: PaymentActor,
    jobKey: string,
    kind: string,
    key: string,
    id: string | null,
    input: Record<string, unknown>,
  ) {
    if (!(await this.online()))
      throw new ServiceUnavailableException(
        'Belgelere şu anda ulaşılamıyor. Daha sonra tekrar deneyin.',
      );
    return this.db.$transaction(
      async (tx: SqlExecutor) => {
        // Return a supported scalar: Prisma cannot deserialize PostgreSQL void.
        await tx.$queryRawUnsafe(
          'SELECT 1::int AS locked FROM pg_advisory_xact_lock(hashtextextended($1,0))',
          `logo-documents:${jobKey}`,
        );
        const existing = (
          await tx.$queryRawUnsafe<Job[]>(
            'SELECT status,"createdAt","leaseUntil" FROM "LogoDocumentJob" WHERE "jobKey"=$1',
            jobKey,
          )
        )[0] as Job | undefined;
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
          'SELECT COUNT(*)::int AS n FROM "LogoDocumentJob" WHERE "requestedById"=$1 AND status IN (\'QUEUED\',\'RUNNING\') AND "createdAt">now()-interval \'15 minutes\'',
          actor.id,
        );
        if (counts[0].n >= 20)
          throw new HttpException(
            'Çok fazla belge isteği var. Biraz sonra tekrar deneyin.',
            429,
          );
        const payload = { ...input };
        if (kind === 'FETCH')
          payload.upload = await this.storage.signedUpload(id!);

        await tx.$executeRawUnsafe(
          `INSERT INTO "LogoDocumentJob"(id,"jobKey",kind,"caseKey","documentId","requestedById",payload) VALUES($1::uuid,$2,$3,$4,$5,$6,$7::jsonb)
      ON CONFLICT("jobKey") DO UPDATE SET id=EXCLUDED.id,payload=EXCLUDED.payload,"requestedById"=EXCLUDED."requestedById",status='QUEUED',attempts=0,"createdAt"=now(),"availableAt"=now(),"leaseToken"=NULL,"leaseUntil"=NULL,"finishedAt"=NULL,"errorCode"=NULL`,
          randomUUID(),
          jobKey,
          kind,
          key,
          id,
          actor.id,
          JSON.stringify(payload),
        );
      },
      { timeout: 20000 },
    );
  }
}
