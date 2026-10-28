import 'reflect-metadata';
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { LogoConfigService } from '../src/logo-database/logo-config.service';
import { LogoDatabaseService } from '../src/logo-database/logo-database.service';
import { FinanceSyncQueue } from '../src/finance-sync/finance-sync.queue';
import { importPaymentSnapshot } from '../src/finance-sync/import-payment-snapshot';

async function main() {
  if (!process.env.FINANCE_SYNC_DATABASE_URL)
    throw new Error(
      'FINANCE_SYNC_DATABASE_URL is required (dedicated worker role)',
    );
  const pool = new Pool({
    connectionString: process.env.FINANCE_SYNC_DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 15000,
    ssl: {
      rejectUnauthorized: true,
      ca: readFileSync(
        resolve(process.env.FINANCE_SYNC_CA_PATH || 'supabase-ca.crt'),
        'utf8',
      ),
    },
  });
  const queue = new FinanceSyncQueue(pool);
  let stopping = false;
  process.on('SIGTERM', () => {
    stopping = true;
  });
  process.on('SIGINT', () => {
    stopping = true;
  });
  try {
    const identity = await pool.query('SELECT current_user AS name');
    if (identity.rows[0].name !== 'crm_finance_sync')
      throw new Error('Dedicated crm_finance_sync role required');
    do {
      try {
        await queue.heartbeat();
        const job = await queue.claim();
        if (job) {
          const logo = new LogoDatabaseService(
            new LogoConfigService(new ConfigService(process.env)),
          );
          let stage = 'READING';
          let heartbeatPending: Promise<void> = Promise.resolve();
          const timer = setInterval(() => {
            heartbeatPending = heartbeatPending
              .then(async () => {
                await queue.heartbeat();
                await queue.renew(job, stage);
              })
              .catch(() => {
                /* Activation checks the persisted lease; stale workers cannot publish. */
              });
          }, 15000);
          try {
            await importPaymentSnapshot(logo, pool, job, async (next) => {
              stage = next;
              await queue.renew(job, stage);
            });
            console.log(JSON.stringify({ jobId: job.id, status: 'SUCCEEDED' }));
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            const code = [
              'SOURCE_DROP_REVIEW',
              'EMPTY_SOURCE',
              'NEWER_IMPORT_EXISTS',
              'SYNC_LEASE_LOST',
              'SOURCE_ATTRIBUTES_UNAVAILABLE',
              'SOURCE_ATTRIBUTES_UNMATCHED',
              'SOURCE_CLOSURE_UNAVAILABLE',
            ].includes(message)
              ? message
              : 'SOURCE_IMPORT_FAILED';
            await queue.fail(job, code);
            console.error(
              JSON.stringify({ jobId: job.id, status: 'FAILED', code }),
            );
          } finally {
            clearInterval(timer);
            await heartbeatPending;
            await logo.onModuleDestroy();
          }
        }
      } catch {
        console.error('FINANCE_SYNC_CONNECTION_UNAVAILABLE');
      }
      if (!stopping && !process.argv.includes('--once'))
        await new Promise((resolve) => setTimeout(resolve, 5000));
    } while (!stopping && !process.argv.includes('--once'));
  } finally {
    await pool.end();
  }
}
main().catch((error) => {
  console.error(
    error instanceof Error ? error.message : 'Worker startup failed',
  );
  process.exitCode = 1;
});
