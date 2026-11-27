import { randomUUID } from 'node:crypto';

export interface SyncSql {
  query<T = any>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
}
export interface SyncClaim {
  id: string;
  leaseToken: string;
}
const PUBLIC_FIELDS =
  'id,status,stage,"trigger","requestedAt","startedAt","finishedAt","batchId","recordCount","caseCount","errorCode"';

/** Shared by the HTTP API and the separate outbound-only Ubuntu worker. */
export class FinanceSyncQueue {
  constructor(private readonly sql: SyncSql) {}
  async expire() {
    await this.sql
      .query(`UPDATE "FinanceSyncJob" SET status='FAILED', stage='FAILED', "finishedAt"=now(), "errorCode"='WORKER_TIMEOUT'
      WHERE (status='RUNNING' AND ("leaseUntil" < now() OR "startedAt" < now()-interval '10 minutes'))
        OR (status='QUEUED' AND "requestedAt" < now()-interval '30 minutes')`);
  }
  async status() {
    await this.expire();
    const latest = await this.sql.query(
      `SELECT ${PUBLIC_FIELDS} FROM "FinanceSyncJob" ORDER BY "requestedAt" DESC,id DESC LIMIT 1`,
    );
    const batch = await this.sql.query(
      'SELECT id,"importedAt","recordCount","caseCount" FROM "PaymentSourceBatch" WHERE active=true',
    );
    const worker = await this.sql.query(
      `SELECT ("lastSeenAt">now()-interval '60 seconds') AS online FROM "FinanceSyncWorker" WHERE id='logo'`,
    );
    const schedule = await this.sql.query(
      `SELECT enabled,"intervalMinutes","staleAfterMinutes","lastCheckedAt","lastEnqueuedAt","nextAttemptAt","blockedReason",
        (SELECT "importedAt"<now()-make_interval(mins=>s."staleAfterMinutes") FROM "PaymentSourceBatch" WHERE active=true) AS "sourceStale",
        (s.enabled AND (s."lastCheckedAt" IS NULL OR s."lastCheckedAt"<now()-interval '3 minutes')) AS "schedulerStale"
       FROM "FinanceSyncSchedule" s WHERE id='logo'`,
    );
    return {
      job: latest.rows[0] ?? null,
      source: batch.rows[0] ?? null,
      workerOnline: worker.rows[0]?.online === true,
      automatic: schedule.rows[0] ?? null,
    };
  }
  async enqueue(actorId: string) {
    await this.expire();
    await this.sql.query(
      `INSERT INTO "FinanceSyncJob" (id,status,stage,"requestedById") VALUES ($1,'QUEUED','QUEUED',$2)
      ON CONFLICT DO NOTHING RETURNING id`,
      [randomUUID(), actorId],
    );
    return this.status();
  }
  async heartbeat() {
    await this.sql
      .query(`INSERT INTO "FinanceSyncWorker" (id,"lastSeenAt") VALUES ('logo',now())
      ON CONFLICT (id) DO UPDATE SET "lastSeenAt"=now()`);
  }
  async claim(): Promise<SyncClaim | null> {
    await this.expire();
    const result = await this.sql.query<SyncClaim>(
      `WITH candidate AS (
      SELECT id FROM "FinanceSyncJob" WHERE status='QUEUED' ORDER BY "requestedAt" LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE "FinanceSyncJob" j SET status='RUNNING',stage='READING',"startedAt"=now(),"leaseToken"=$1,"leaseUntil"=now()+interval '90 seconds'
    FROM candidate c WHERE j.id=c.id RETURNING j.id,j."leaseToken"`,
      [randomUUID()],
    );
    return result.rows[0] ?? null;
  }
  async renew(job: SyncClaim, stage: string) {
    const result = await this.sql.query(
      `UPDATE "FinanceSyncJob" SET stage=$3,"leaseUntil"=now()+interval '90 seconds'
      WHERE id=$1 AND "leaseToken"=$2 AND status='RUNNING' AND "leaseUntil">now()
        AND "startedAt">now()-interval '10 minutes' RETURNING id`,
      [job.id, job.leaseToken, stage],
    );
    if (!result.rows.length) throw new Error('SYNC_LEASE_LOST');
  }
  async fail(job: SyncClaim, code: string) {
    await this.sql.query(
      `UPDATE "FinanceSyncJob" SET status='FAILED',stage='FAILED',"errorCode"=$3,"finishedAt"=now()
      WHERE id=$1 AND "leaseToken"=$2 AND status='RUNNING'`,
      [job.id, job.leaseToken, code],
    );
  }
}
