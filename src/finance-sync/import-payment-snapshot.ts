import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  LogoDatabaseService,
  type LogoQueryParameters,
} from '../logo-database/logo-database.service';
import { PaymentTrackingSourceService, PAYMENT_ATTRIBUTE_QUERY } from '../payment-tracking/payment-tracking-source.service';
import { IMPORT_INVOICE_ATTRIBUTES_QUERY } from './invoice-attributes.query';
import { PaymentTrackingCatalogService } from '../payment-tracking/payment-tracking-catalog.service';
import {
  CONTACT_SNAPSHOT_QUERY,
  paymentSnapshotKey,
} from '../payment-tracking/payment-snapshot-key';

import type { SyncClaim } from './finance-sync.queue';

export async function importPaymentSnapshot(
  logo: LogoDatabaseService,
  pool: Pool,
  job?: SyncClaim,
  onStage: (stage: string) => Promise<void> = async () => {},
) {
  const sourceStartedAt = new Date();
  const datasets = new Map<string, unknown[]>();
  const captured = {
    async query<T extends Record<string, unknown>>(
      query: string,
      parameters: LogoQueryParameters = {},
    ): Promise<T[]> {
      // The import captures the complete invoice scope under the existing reader
      // key, so deployed CRM versions can consume the new batch without a rollout.
      const rows = await logo.query<T>(
        query === PAYMENT_ATTRIBUTE_QUERY ? IMPORT_INVOICE_ATTRIBUTES_QUERY : query,
        parameters,
      );
      datasets.set(paymentSnapshotKey(query, parameters), rows);
      return rows;
    },
  };
  const source = new PaymentTrackingSourceService(
    captured as LogoDatabaseService,
    new PaymentTrackingCatalogService(captured as LogoDatabaseService),
  );
  try {
    await onStage('READING');
    const snapshot = await source.snapshot(true);
    if (!snapshot.recordCount || !snapshot.cases.length)
      throw new Error('EMPTY_SOURCE');
    if (snapshot.unallocatedCreditSource?.status !== 'available')
      throw new Error('SOURCE_CLOSURE_UNAVAILABLE');
    await onStage('VALIDATING');
    if (snapshot.authorizationSource.status !== 'available')
      throw new Error('SOURCE_ATTRIBUTES_UNAVAILABLE');
    if (snapshot.authorizationSource.unmatchedCases > 0)
      throw new Error('SOURCE_ATTRIBUTES_UNMATCHED');
    const contacts = await captured.query(CONTACT_SNAPSHOT_QUERY);
    if (contacts.length > 25000)
      throw new Error('Contact snapshot exceeds bounded import size');
    // Read contact view metadata too: runtime validates the exact columns before contact lookup.
    await new PaymentTrackingCatalogService(
      captured as LogoDatabaseService,
    ).requireView('L_223_OZET_SATIS');
    // Validate the exact JSON round trip used by PostgreSQL before activating anything.
    const replay = {
      async query<T extends Record<string, unknown>>(
        query: string,
        parameters: LogoQueryParameters = {},
      ): Promise<T[]> {
        const stored = datasets.get(paymentSnapshotKey(query, parameters));
        if (!stored) throw new Error('Snapshot query missing from import');
        return JSON.parse(JSON.stringify(stored)) as T[];
      },
    };
    const replaySource = new PaymentTrackingSourceService(
      replay as LogoDatabaseService,
      new PaymentTrackingCatalogService(replay as LogoDatabaseService),
    );
    try {
      const restored = await replaySource.snapshot(true);
      if (
        JSON.stringify(restored.cases) !== JSON.stringify(snapshot.cases) ||
        restored.recordCount !== snapshot.recordCount
      )
        throw new Error('JSON replay differs from live finance source');
    } finally {
      replaySource.onModuleDestroy();
    }
    await onStage('SAVING');
    const importedAt = new Date();
    const batchId = randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '60s'");
      await client.query(
        "SET LOCAL idle_in_transaction_session_timeout = '60s'",
      );
      await client.query('LOCK TABLE "PaymentSourceBatch" IN EXCLUSIVE MODE');
      if (job) {
        const lease = await client.query(
          `SELECT id FROM "FinanceSyncJob" WHERE id=$1 AND "leaseToken"=$2
          AND status='RUNNING' AND "leaseUntil">now() AND "startedAt">now()-interval '10 minutes' FOR UPDATE`,
          [job.id, job.leaseToken],
        );
        if (!lease.rows.length) throw new Error('SYNC_LEASE_LOST');
      }
      const previous = (
        await client.query(
          'SELECT "recordCount","importedAt" FROM "PaymentSourceBatch" WHERE active=true',
        )
      ).rows[0];
      if (
        previous &&
        new Date(previous.importedAt).getTime() > sourceStartedAt.getTime()
      )
        throw new Error('NEWER_IMPORT_EXISTS');
      if (previous && snapshot.recordCount < previous.recordCount * 0.7)
        throw new Error('SOURCE_DROP_REVIEW');
      await client.query(
        'INSERT INTO "PaymentSourceBatch" (id,"importedAt","recordCount","caseCount") VALUES ($1,$2,$3,$4)',
        [batchId, importedAt, snapshot.recordCount, snapshot.cases.length],
      );
      for (const [key, payload] of datasets)
        await client.query(
          'INSERT INTO "PaymentSourceDataset" ("batchId",key,payload) VALUES ($1,$2,$3::jsonb)',
          [batchId, key, JSON.stringify(payload)],
        );
      await client.query(
        'UPDATE "PaymentSourceBatch" SET active=false WHERE active=true',
      );
      await client.query(
        'UPDATE "PaymentSourceBatch" SET active=true WHERE id=$1',
        [batchId],
      );
      if (job) {
        const completed = await client.query(
          `UPDATE "FinanceSyncJob" SET status='SUCCEEDED',stage='SUCCEEDED',"finishedAt"=now(),
        "batchId"=$3,"recordCount"=$4,"caseCount"=$5 WHERE id=$1 AND "leaseToken"=$2 AND status='RUNNING'
        AND "leaseUntil">clock_timestamp() AND "startedAt">clock_timestamp()-interval '10 minutes' RETURNING id`,
          [
            job.id,
            job.leaseToken,
            batchId,
            snapshot.recordCount,
            snapshot.cases.length,
          ],
        );
        if (!completed.rows.length) throw new Error('SYNC_LEASE_LOST');
      }
      await client.query('COMMIT');
      return {
        batchId,
        importedAt: importedAt.toISOString(),
        records: snapshot.recordCount,
        cases: snapshot.cases.length,
        contactRows: contacts.length,
        datasets: datasets.size,
        jsonBytes: [...datasets.values()].reduce(
          (sum, rows) => sum + Buffer.byteLength(JSON.stringify(rows)),
          0,
        ),
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    source.onModuleDestroy();
  }
}
