import 'reflect-metadata';
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { LogoConfigService } from '../src/logo-database/logo-config.service';
import { LogoDatabaseService } from '../src/logo-database/logo-database.service';
import { importPaymentSnapshot } from '../src/finance-sync/import-payment-snapshot';

async function main() {
  const logo = new LogoDatabaseService(
    new LogoConfigService(new ConfigService(process.env)),
  );
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {
      rejectUnauthorized: true,
      ca: readFileSync(resolve('supabase-ca.crt'), 'utf8'),
    },
  });
  try {
    console.log(JSON.stringify(await importPaymentSnapshot(logo, pool)));
  } finally {
    await logo.onModuleDestroy();
    await pool.end();
  }
}
main().catch((error) => {
  console.error(
    error instanceof Error ? error.message : 'Snapshot import failed',
  );
  process.exitCode = 1;
});
