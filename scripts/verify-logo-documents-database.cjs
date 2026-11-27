// Explicit integration check: the real Prisma queue path, always rolled back.
// No job becomes visible to a worker and no source PDF or Storage object is read.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('@prisma/client');
const { LogoDocumentsService } = require('../dist/src/logo-documents/logo-documents.service.js');
require('dotenv').config({ quiet: true });
(async () => {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2,
    ssl: { ca: fs.readFileSync('supabase-ca.crt', 'utf8'), rejectUnauthorized: true },
  });
  const db = new PrismaClient({ adapter: new PrismaPg(pool) });
  const rollback = new Error('VERIFICATION_ROLLBACK');
  const key = crypto.randomBytes(32).toString('hex');
  const jobKey = `CATALOGUE:${key}`;
  try {
    try {
      await db.$transaction(async tx => {
        // Only the health query is stubbed: this check may run without Windows online.
        const scoped = {
          $queryRawUnsafe: (query, ...args) => query.includes('LogoDocumentWorker')
            ? Promise.resolve([{ online: true }]) : tx.$queryRawUnsafe(query, ...args),
          $transaction: callback => callback(tx),
        };
        const service = new LogoDocumentsService(scoped, null, null, {
          signedUpload: () => { throw Error('Metadata check must not create upload access'); },
        });
        const actor = { id: `verification-${crypto.randomUUID()}`, role: 'ACCOUNTING' };
        const payload = { identity: { customerCode: 'TEST-ONLY', unitCode: 'TEST', currency: 'GBP' } };
        await service.enqueue(actor, jobKey, 'CATALOGUE', key, null, payload);
        const first = await tx.$queryRawUnsafe('SELECT id,payload,status FROM "LogoDocumentJob" WHERE "jobKey"=$1', jobKey);
        assert.equal(first.length, 1);
        assert.equal(first[0].status, 'QUEUED');
        assert.deepEqual(first[0].payload, payload);
        await service.enqueue(actor, jobKey, 'CATALOGUE', key, null, payload);
        const second = await tx.$queryRawUnsafe('SELECT id,payload,status FROM "LogoDocumentJob" WHERE "jobKey"=$1', jobKey);
        assert.deepEqual(second, first, 'A repeated request must retain the existing queued job');
        throw rollback;
      }, { maxWait: 30000, timeout: 30000 });
    } catch (error) { if (error !== rollback) throw error; }
    const remaining = await db.$queryRawUnsafe('SELECT id FROM "LogoDocumentJob" WHERE "jobKey"=$1', jobKey);
    assert.equal(remaining.length, 0);
    console.log(JSON.stringify({ prismaQueue: 'passed', deduplication: 'passed', rollback: 'passed', committedJobs: 0, sourcePdfBytesRead: 0 }));
  } finally { await db.$disconnect(); await pool.end(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
