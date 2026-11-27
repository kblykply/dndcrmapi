// Uses an isolated, temporary schema. No CRM jobs or finance data are touched.
require('dotenv').config({quiet:true});
const fs=require('node:fs'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {Pool}=require('pg');
const {FinanceSyncQueue}=require('../dist/src/finance-sync/finance-sync.queue');
const schema='finance_sync_test_'+crypto.randomBytes(6).toString('hex');
const options={connectionString:process.env.DATABASE_URL,ssl:{ca:fs.readFileSync('supabase-ca.crt','utf8'),rejectUnauthorized:true},connectionTimeoutMillis:15000};
const admin=new Pool({...options,max:1});
let isolated;
(async()=>{
 await admin.query(`CREATE SCHEMA "${schema}"`);
 isolated=new Pool({...options,max:4,options:`-c search_path=${schema}`});
 await isolated.query('CREATE TABLE "User" (id TEXT PRIMARY KEY)');
 await isolated.query('INSERT INTO "User" VALUES ($1)',['fixture-user']);
 await isolated.query(fs.readFileSync('prisma/migrations/20261009010000_payment_source_snapshot/migration.sql','utf8'));
 await isolated.query(fs.readFileSync('prisma/migrations/20261026120000_finance_sync_jobs/migration.sql','utf8'));
 await isolated.query(fs.readFileSync('prisma/migrations/20261127090000_finance_sync_schedule/migration.sql','utf8')
   .replace(/\bpublic\./g, `"${schema}".`).replace('search_path = pg_catalog, public', `search_path = pg_catalog, "${schema}"`));
 const queue=new FinanceSyncQueue(isolated);
 const results=await Promise.all(Array.from({length:8},()=>queue.enqueue('fixture-user')));
 assert.equal(new Set(results.map(r=>r.job.id)).size,1,'Concurrent clicks must share one job');
 assert.ok(results.every(r=>!('leaseToken' in r.job)),'Lease tokens must not reach the browser');
 const claims=await Promise.all([queue.claim(),queue.claim(),queue.claim()]);
 assert.equal(claims.filter(Boolean).length,1,'Only one worker may claim');
 const job=claims.find(Boolean);
 await queue.heartbeat();
 assert.equal((await queue.status()).workerOnline,true);
 await queue.renew(job,'VALIDATING');
 assert.equal((await queue.status()).job.stage,'VALIDATING');
 await isolated.query('UPDATE "FinanceSyncJob" SET "leaseUntil"=now()-interval \'1 second\' WHERE id=$1',[job.id]);
 assert.equal((await queue.status()).job.status,'FAILED');
 await assert.rejects(()=>queue.renew(job,'SAVING'),/SYNC_LEASE_LOST/);
 const next=await queue.enqueue('fixture-user');
 assert.notEqual(next.job.id,job.id);
 await queue.fail(job,'STALE_WORKER');
 assert.equal((await queue.status()).job.id,next.job.id);
 assert.equal((await queue.status()).job.status,'QUEUED');
 await isolated.query('UPDATE "FinanceSyncJob" SET "requestedAt"=now()-interval \'31 minutes\' WHERE id=$1',[next.job.id]);
 assert.equal((await queue.status()).job.status,'FAILED');
 console.log('PASS: concurrent enqueue/claim, no token leakage, worker heartbeat, lease expiry/fencing, retries, queued expiry.');
})().catch(e=>{console.error(e.message);process.exitCode=1}).finally(async()=>{
 if(isolated)await isolated.end();
 await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await admin.end();
});
