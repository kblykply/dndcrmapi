// Database integration tests confined to a random temporary schema; no Logo reads.
require('dotenv').config({ quiet: true });
const fs = require('node:fs'), crypto = require('node:crypto'), assert = require('node:assert/strict');
const { Pool } = require('pg');
const schema = 'finance_schedule_test_' + crypto.randomBytes(6).toString('hex');
const options = { connectionString: process.env.DATABASE_URL, ssl: { ca: fs.readFileSync('supabase-ca.crt', 'utf8'), rejectUnauthorized: true }, connectionTimeoutMillis: 15000 };
const admin = new Pool({ ...options, max: 1 });
let db;
const tick = async () => (await db.query(`SELECT "${schema}".finance_sync_tick() AS result`)).rows[0].result;
async function fixture(age = 20, online = true) {
  await db.query('TRUNCATE "FinanceSyncJob","PaymentSourceDataset","PaymentSourceBatch","FinanceSyncWorker"');
  await db.query('UPDATE "FinanceSyncSchedule" SET enabled=true,"lastEnqueuedAt"=NULL,"nextAttemptAt"=NULL,"blockedReason"=NULL');
  await db.query('INSERT INTO "PaymentSourceBatch" (id,"importedAt",active,"recordCount","caseCount") VALUES ($1,now()-make_interval(mins=>$2),true,100,10)', ['source', age]);
  if (online) await db.query('INSERT INTO "FinanceSyncWorker" VALUES ($1,now())', ['logo']);
}
async function failed(code = 'SOURCE_IMPORT_FAILED', age = 2, trigger = 'AUTOMATIC') {
  return db.query(`INSERT INTO "FinanceSyncJob" (id,status,stage,"trigger","requestedById","requestedAt","finishedAt","errorCode")
    VALUES ($1,'FAILED','FAILED',$2,$3,now()-make_interval(mins=>$4),now()-make_interval(mins=>$4)+interval '1 minute',$5)`,
  [crypto.randomUUID(), trigger, trigger === 'MANUAL' ? 'fixture-user' : null, age, code]);
}
(async () => {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  db = new Pool({ ...options, max: 8, options: `-c search_path=${schema}` });
  await db.query('CREATE TABLE "User" (id TEXT PRIMARY KEY)');
  await db.query("INSERT INTO \"User\" VALUES ('fixture-user')");
  for (const name of ['20261009010000_payment_source_snapshot','20261026120000_finance_sync_jobs','20261127090000_finance_sync_schedule']) {
    const sql = fs.readFileSync(`prisma/migrations/${name}/migration.sql`, 'utf8').replace(/\bpublic\./g, `"${schema}".`).replace('search_path = pg_catalog, public', `search_path = pg_catalog, "${schema}"`);
    await db.query(sql);
  }

  await fixture(1);
  await db.query('UPDATE "FinanceSyncSchedule" SET enabled=false');
  assert.equal((await tick()).reason, 'DISABLED');
  await db.query('UPDATE "FinanceSyncSchedule" SET enabled=true');
  const fresh = await tick();
  assert.equal(fresh.reason, 'WAITING');
  assert(Date.parse(fresh.nextAttemptAt)>Date.now());
  console.log('PASS disabled defaults and 15-minute freshness schedule');

  await fixture(20, false);
  assert.equal((await tick()).reason, 'WORKER_OFFLINE');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM "FinanceSyncJob"')).rows[0].n, 0);
  await db.query("INSERT INTO \"FinanceSyncWorker\" VALUES ('logo',now()-interval '2 minutes')");
  assert.equal((await tick()).reason, 'WORKER_OFFLINE');
  await db.query('UPDATE "FinanceSyncWorker" SET "lastSeenAt"=now()');
  const due = await tick();
  assert.equal(due.reason, 'ENQUEUED');
  const automatic = (await db.query('SELECT "requestedById","trigger" FROM "FinanceSyncJob" WHERE id=$1', [due.jobId])).rows[0];
  assert.equal(automatic.trigger, 'AUTOMATIC'); assert.equal(automatic.requestedById, null);
  const results = await Promise.all(Array.from({ length: 6 }, () => tick()));
  assert(results.every(r => ['BUSY','IN_PROGRESS'].includes(r.reason)));
  await db.query(`INSERT INTO "FinanceSyncJob" (id,status,stage,"requestedById") VALUES ($1,'QUEUED','QUEUED','fixture-user') ON CONFLICT DO NOTHING`, [crypto.randomUUID()]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM "FinanceSyncJob"')).rows[0].n, 1);
  console.log('PASS worker availability, honest system provenance, concurrent/manual deduplication');

  // The deployed old worker can claim a system job without knowing about the schedule.
  const { FinanceSyncQueue } = require('../dist/src/finance-sync/finance-sync.queue');
  const queue = new FinanceSyncQueue(db);
  const claim = await queue.claim(); assert.equal(claim.id, due.jobId);
  await queue.renew(claim, 'VALIDATING');
  await db.query("UPDATE \"FinanceSyncJob\" SET status='SUCCEEDED',stage='SUCCEEDED',\"finishedAt\"=now() WHERE id=$1", [claim.id]);
  await db.query('UPDATE "PaymentSourceBatch" SET "importedAt"=now()');
  assert.equal((await tick()).reason, 'WAITING');
  console.log('PASS existing worker compatibility and success resets scheduling');

  await fixture(); await failed();
  assert.equal((await tick()).reason, 'WAITING');
  await db.query("UPDATE \"FinanceSyncJob\" SET \"requestedAt\"=now()-interval '7 minutes',\"finishedAt\"=now()-interval '6 minutes'");
  assert.equal((await tick()).reason, 'ENQUEUED');
  await fixture(); for (let i=0;i<3;i++) await failed('SOURCE_IMPORT_FAILED', i+2);
  assert.equal((await tick()).reason, 'RETRY_LIMIT_REACHED');
  await db.query(`INSERT INTO "FinanceSyncJob" (id,status,stage,"requestedById") VALUES ($1,'QUEUED','QUEUED','fixture-user')`, [crypto.randomUUID()]);
  assert.equal((await tick()).reason, 'IN_PROGRESS');
  console.log('PASS five-minute backoff, three-attempt ceiling and manual recovery');

  for (const code of ['SOURCE_DROP_REVIEW','EMPTY_SOURCE','SOURCE_ATTRIBUTES_UNAVAILABLE','SOURCE_ATTRIBUTES_UNMATCHED','SOURCE_CLOSURE_UNAVAILABLE']) {
    await fixture(); await failed(code, 2, 'MANUAL');
    assert.equal((await tick()).reason, 'REVIEW_REQUIRED');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM "FinanceSyncJob"')).rows[0].n, 1);
  }
  await fixture(1); await failed('SOURCE_DROP_REVIEW', 3);
  assert.equal((await tick()).reason, 'WAITING');
  console.log('PASS validation failures stop retries; a newer successful import clears old failures');

  await fixture();
  await db.query(`INSERT INTO "FinanceSyncJob" (id,status,stage,"requestedAt","requestedById","trigger")
    VALUES ('expired','QUEUED','QUEUED',now()-interval '31 minutes',NULL,'AUTOMATIC')`);
  assert.equal((await tick()).reason, 'ENQUEUED');
  assert.equal((await db.query("SELECT status FROM \"FinanceSyncJob\" WHERE id='expired'")).rows[0].status, 'FAILED');
  // The expired job predates the latest source and cannot consume its retry budget.
  console.log('PASS expired-job recovery and source-relative retry accounting');

  await fixture(14400);
  for (const [id, age] of [['old-one',200],['old-two',180],['old-three',160],['recent',1]]) {
    await db.query('INSERT INTO "PaymentSourceBatch" (id,"importedAt",active,"recordCount","caseCount") VALUES ($1,now()-make_interval(hours=>$2),false,100,10)', [id, age]);
  }
  await db.query(`INSERT INTO "PaymentSourceDataset" ("batchId",key,payload) SELECT id,'fixture','[]'::jsonb FROM "PaymentSourceBatch"`);
  const removed = (await db.query(`SELECT "${schema}".prune_finance_sync_snapshots() AS n`)).rows[0].n;
  assert.equal(removed, 1);
  const retained = (await db.query('SELECT "batchId" FROM "PaymentSourceDataset" ORDER BY "batchId"')).rows.map(r => r.batchId);
  assert.deepEqual(retained, ['old-three','old-two','recent','source']);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM "PaymentSourceBatch"')).rows[0].n, 5);
  console.log('PASS retention protects active data, last three rollback copies, recent payloads and audit metadata');

  await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO authenticated`);
  const client = await db.connect();
  try {
    await client.query('BEGIN'); await client.query('SET LOCAL ROLE authenticated');
    await assert.rejects(() => client.query(`SELECT "${schema}".finance_sync_tick()`), /permission denied/);
    await client.query('ROLLBACK');
  } finally { client.release(); }
  console.log('PASS scheduler functions are not callable by browser roles');
})().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(async () => {
  if (db) await db.end();
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.end();
});
