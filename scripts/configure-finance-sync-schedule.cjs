// Run after migrations as the existing database operator. No Logo credentials needed.
require('dotenv').config({ quiet: true });
const fs = require('node:fs');
const { Client } = require('pg');

(async () => {
  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: { ca: fs.readFileSync('supabase-ca.crt', 'utf8'), rejectUnauthorized: true }, connectionTimeoutMillis: 15000 });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog');
    await client.query('GRANT USAGE ON SCHEMA cron TO postgres');
    await client.query('GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA cron TO postgres');
    const conflict = await client.query("SELECT jobname FROM cron.job WHERE jobname IN ('crm-logo-auto-sync','crm-logo-snapshot-retention') AND username<>current_user");
    if (conflict.rowCount) throw Error('An existing schedule belongs to a different operator; no job was replaced');
    await client.query('SELECT cron.schedule($1,$2,$3)', ['crm-logo-auto-sync', '* * * * *', 'SELECT public.finance_sync_tick();']);
    await client.query('SELECT cron.schedule($1,$2,$3)', ['crm-logo-snapshot-retention', '45 * * * *', `SELECT public.prune_finance_sync_snapshots();
      DELETE FROM cron.job_run_details WHERE jobid IN
        (SELECT jobid FROM cron.job WHERE username=current_user AND jobname IN ('crm-logo-auto-sync','crm-logo-snapshot-retention'))
        AND end_time<now()-interval '7 days';`]);
    await client.query(`UPDATE "FinanceSyncSchedule" SET enabled=true,"intervalMinutes"=15,"staleAfterMinutes"=30,
      "retryMinutes"=5,"maxAttempts"=3,"retentionHours"=24,"keepBatches"=3,"updatedAt"=now() WHERE id='logo'`);
    await client.query('COMMIT');
    const state = await client.query('SELECT enabled,"intervalMinutes","staleAfterMinutes","retryMinutes","maxAttempts","retentionHours","keepBatches" FROM "FinanceSyncSchedule" WHERE id=$1', ['logo']);
    const jobs = await client.query("SELECT jobname,schedule,active FROM cron.job WHERE username=current_user AND jobname IN ('crm-logo-auto-sync','crm-logo-snapshot-retention') ORDER BY jobname");
    console.log(JSON.stringify({ configuration: state.rows[0], jobs: jobs.rows }));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { await client.end(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
