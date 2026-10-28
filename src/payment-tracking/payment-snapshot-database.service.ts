import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import {
  LogoDatabaseService,
  type LogoQueryParameters,
} from '../logo-database/logo-database.service';
import { LogoConfigService } from '../logo-database/logo-config.service';
import { PrismaService } from '../prisma/prisma.service';
import { paymentSnapshotKey } from './payment-snapshot-key';

/** Private, versioned read model. Never silently falls back to a live Logo connection. */
@Injectable()
export class PaymentSnapshotDatabaseService extends LogoDatabaseService {
  private readonly context = new AsyncLocalStorage<{
    id: string;
    importedAt: Date;
  }>();
  private lastImportedAt: string | null = null;
  get importedAt() {
    return (
      this.context.getStore()?.importedAt.toISOString() ?? this.lastImportedAt
    );
  }
  get sourceBatchId() {
    return this.context.getStore()?.id ?? null;
  }
  async currentBatchId(): Promise<string | null> {
    if (process.env.PAYMENT_SOURCE_MODE === 'logo') return null;
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM "PaymentSourceBatch" WHERE active=true`;
    if (rows.length !== 1) throw new ServiceUnavailableException('Finans kaynak aktarımı bulunamadı.');
    return rows[0].id;
  }
  async withSnapshot<T>(read: () => Promise<T>): Promise<T> {
    if (process.env.PAYMENT_SOURCE_MODE === 'logo' || this.context.getStore())
      return read();
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; importedAt: Date }>
    >`SELECT id,"importedAt" FROM "PaymentSourceBatch" WHERE active=true`;
    if (rows.length !== 1)
      throw new ServiceUnavailableException(
        'Finans kaynak aktarımı bulunamadı.',
      );
    return this.context.run(rows[0], read);
  }
  constructor(
    config: LogoConfigService,
    private readonly prisma: PrismaService,
  ) {
    super(config);
  }

  override async query<T extends Record<string, unknown>>(
    query: string,
    parameters: LogoQueryParameters = {},
  ): Promise<T[]> {
    if (process.env.PAYMENT_SOURCE_MODE === 'logo')
      return super.query<T>(query, parameters);
    if (!this.context.getStore())
      return this.withSnapshot(() => this.query<T>(query, parameters));
    const batchId = this.context.getStore()!.id;
    const key = paymentSnapshotKey(query, parameters);
    const rows = await this.prisma.$queryRaw<
      Array<{ payload: T[]; importedAt: Date }>
    >`
      SELECT d.payload, b."importedAt"
      FROM "PaymentSourceDataset" d JOIN "PaymentSourceBatch" b ON b.id = d."batchId"
      WHERE b.id = ${batchId} AND d.key = ${key}`;
    if (rows.length !== 1 || !Array.isArray(rows[0].payload))
      throw new ServiceUnavailableException({
        code: 'PAYMENT_SNAPSHOT_UNAVAILABLE',
        message:
          'Finans kaynak aktarımı bulunamadı veya uygulama sürümüyle uyumlu değil.',
      });
    this.lastImportedAt = rows[0].importedAt.toISOString();
    const data = rows[0].payload;
    return key === 'contacts' && parameters.customerCode !== undefined
      ? data
          .filter((row) => row.customerCode === parameters.customerCode)
          .slice(0, 101)
      : data;
  }
}
