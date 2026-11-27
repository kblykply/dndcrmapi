/* Outbound-only worker. Supports Windows local files or a read-only mounted root.
 * No Supabase service key, no inbound HTTP listener, no startup PDF import. */
const fs = require('node:fs/promises'),
  path = require('node:path'),
  crypto = require('node:crypto');
const { Pool } = require('pg'),
  sql = require('mssql');
const {
  DOCUMENT_CATALOGUE_QUERY,
} = require('../dist/src/logo-documents/catalogue.query.js');
const {
  identityKey,
  normalizeDocuments,
  filePath,
  validatePdf,
  storagePath,
} = require('../dist/src/logo-documents/core.js');
const {
  PAYMENT_RECEIPTS_QUERY,
  normalizeReceipts,
  receiptReportKey,
  RECEIPT_WORKER_ID,
} = require('../dist/src/logo-documents/receipt-report-core.js');
async function catalogue(logo, identity) {
  if (
    !identity ||
    !['customerCode', 'unitCode', 'currency'].every(
      (key) =>
        typeof identity[key] === 'string' &&
        identity[key].length > 0 &&
        identity[key].length <= 255,
    )
  )
    throw Error('INVALID_IDENTITY');
  const request = logo.request();
  for (const [key, value] of Object.entries(identity))
    request.input(key, sql.NVarChar(255), value);
  return normalizeDocuments(
    (await request.query(DOCUMENT_CATALOGUE_QUERY)).recordset,
  );
}
async function runJob(job, dependencies) {
  const {
    logo,
    root,
    origin,
    readFile = fs.readFile,
    realpath = fs.realpath,
    stat = fs.stat,
    upload = fetch,
  } = dependencies;
  const identity = job.payload.identity;
  if (identityKey(identity) !== job.caseKey) throw Error('INVALID_IDENTITY');
  if (job.kind === 'CATALOGUE' && job.payload.reportType === 'receipts-v1') {
    const reportKey = receiptReportKey(identity);
    const request = logo
      .request()
      .input('customerCode', sql.NVarChar(255), identity.customerCode)
      .input('currency', sql.NVarChar(255), identity.currency);
    const receipts = normalizeReceipts(
      (await request.query(PAYMENT_RECEIPTS_QUERY)).recordset,
    );
    if (
      receipts.some(
        (row) =>
          row.customerCode !== identity.customerCode ||
          row.currency !== identity.currency,
      )
    )
      throw Error('INVALID_RECEIPTS');
    return { receipts, reportKey, identity };
  }
  const documents = await catalogue(logo, identity);
  if (job.kind === 'CATALOGUE') return { documents };
  const document = documents.find(
    (item) => item.id === job.documentId && item.caseKeys.includes(job.caseKey),
  );
  if (!document) throw Error('SOURCE_CHANGED');
  const target = storagePath(document),
    url = new URL(job.payload.upload?.url);
  if (
    url.origin !== origin ||
    url.protocol !== 'https:' ||
    decodeURIComponent(url.pathname) !==
      `/storage/v1/object/upload/sign/logo-documents/${target}` ||
    job.payload.upload.path !== target
  )
    throw Error('INVALID_UPLOAD_TARGET');
  const base = await realpath(root),
    candidate = await realpath(filePath(root, document.relativePath));
  if (!candidate.startsWith(base + path.sep))
    throw Error('INVALID_DOCUMENT_PATH');
  const info = await stat(candidate);
  if (!info.isFile() || info.size !== document.fileSize)
    throw Error('SOURCE_CHANGED');
  const bytes = await readFile(candidate),
    sha256 = validatePdf(bytes, document.fileSize);
  const response = await upload(url, {
    method: 'PUT',
    headers: {
      'content-type': 'application/pdf',
      'cache-control': '0',
      'x-upsert': 'true',
    },
    body: bytes,
    signal: AbortSignal.timeout(90000),
  });
  if (!response.ok) throw Error('UPLOAD_HTTP_' + response.status);
  return { document, storagePath: target, sha256 };
}
async function main() {
  if (process.env.LOGO_DOCUMENT_ENV)
    require('dotenv').config({
      path: process.env.LOGO_DOCUMENT_ENV,
      quiet: true,
    });
  const env = process.env,
    root = env.KETS_FILES_ROOT,
    origin = new URL(env.SUPABASE_URL).origin;
  if (!root || !env.LOGO_DOCUMENT_DATABASE_URL)
    throw Error('WORKER_CONFIG_MISSING');
  await fs.access(root, require('node:fs').constants.R_OK);
  const db = new Pool({
    connectionString: env.LOGO_DOCUMENT_DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 15000,
    ssl: {
      ca: await fs.readFile(
        env.LOGO_DOCUMENT_CA_PATH || 'supabase-ca.crt',
        'utf8',
      ),
      rejectUnauthorized: true,
    },
  });
  let logo,
    stopping = false;
  process.on('SIGTERM', () => (stopping = true));
  process.on('SIGINT', () => (stopping = true));
  try {
    const identity = await db.query('SELECT current_user AS name');
    if (identity.rows[0].name !== 'crm_logo_documents')
      throw Error('DEDICATED_WORKER_ROLE_REQUIRED');
    logo = await new sql.ConnectionPool({
      server: env.LOGO_DB_HOST,
      port: Number(env.LOGO_DB_PORT || 1433),
      database: 'LOGO_DND',
      user: env.LOGO_DB_USER,
      password: env.LOGO_DB_PASSWORD,
      connectionTimeout: 10000,
      requestTimeout: 90000,
      pool: { max: 1, min: 0 },
      options: {
        encrypt: false,
        trustServerCertificate: true,
        enableArithAbort: true,
      },
    }).connect();
    if (process.argv.includes('--check')) {
      console.log('LOGO_DOCUMENT_CONNECTIONS_OK');
      return;
    }
    do {
      await db.query(
        `UPDATE "LogoDocumentJob" SET status='FAILED',"errorCode"='REQUEST_EXPIRED',"leaseToken"=NULL,"leaseUntil"=NULL,payload=payload-'upload' WHERE status IN ('QUEUED','RUNNING') AND "createdAt"<now()-interval '15 minutes'`,
      );
      await db.query(
        'INSERT INTO "LogoDocumentWorker"(id,"lastSeenAt") VALUES($1,now()) ON CONFLICT(id) DO UPDATE SET "lastSeenAt"=now()',
        [RECEIPT_WORKER_ID],
      );
      const lease = crypto.randomUUID();
      const claimed = await db.query(
        `WITH next AS(SELECT id FROM "LogoDocumentJob" WHERE "createdAt">now()-interval '15 minutes' AND attempts<3 AND ((status='QUEUED' AND "availableAt"<=now()) OR(status='RUNNING' AND "leaseUntil"<now())) ORDER BY "createdAt" FOR UPDATE SKIP LOCKED LIMIT 1)
   UPDATE "LogoDocumentJob" j SET status='RUNNING',attempts=attempts+1,"leaseToken"=$1,"leaseUntil"=now()+interval '3 minutes' FROM next WHERE j.id=next.id RETURNING j.*`,
        [lease],
      );
      const job = claimed.rows[0];
      if (job) {
        let renewing = Promise.resolve();
        const timer = setInterval(() => {
          renewing = renewing
            .then(async () => {
              await db.query(
                'UPDATE "LogoDocumentWorker" SET "lastSeenAt"=now() WHERE id=$1',
                [RECEIPT_WORKER_ID],
              );
              await db.query(
                'UPDATE "LogoDocumentJob" SET "leaseUntil"=now()+interval \'3 minutes\' WHERE id=$1 AND "leaseToken"=$2 AND status=\'RUNNING\'',
                [job.id, lease],
              );
            })
            .catch(() => {});
        }, 15000);
        try {
          const result = await runJob(job, { logo, root, origin });
          const client = await db.connect();
          try {
            await client.query('BEGIN');
            const live = await client.query(
              'SELECT id FROM "LogoDocumentJob" WHERE id=$1 AND "leaseToken"=$2 AND status=\'RUNNING\' AND "leaseUntil">now() FOR UPDATE',
              [job.id, lease],
            );
            if (!live.rows.length) throw Error('LEASE_LOST');
            if (job.payload.reportType === 'receipts-v1')
              await client.query(
                'INSERT INTO "LogoReceiptReport"(key,"customerCode",currency,rows) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(key) DO UPDATE SET rows=EXCLUDED.rows,"updatedAt"=now()',
                [
                  result.reportKey,
                  result.identity.customerCode,
                  result.identity.currency,
                  JSON.stringify(result.receipts),
                ],
              );
            else if (job.kind === 'CATALOGUE')
              await client.query(
                'INSERT INTO "LogoDocumentCatalogue"("caseKey",documents) VALUES($1,$2::jsonb) ON CONFLICT("caseKey") DO UPDATE SET documents=EXCLUDED.documents,"updatedAt"=now()',
                [job.caseKey, JSON.stringify(result.documents)],
              );
            else
              await client.query(
                'INSERT INTO "LogoDocumentCache"(id,"storagePath","fileSize",sha256) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING',
                [
                  job.documentId,
                  result.storagePath,
                  result.document.fileSize,
                  result.sha256,
                ],
              );
            await client.query(
              'UPDATE "LogoDocumentJob" SET status=\'SUCCEEDED\',"finishedAt"=now(),"leaseToken"=NULL,"leaseUntil"=NULL,payload=payload-\'upload\' WHERE id=$1 AND "leaseToken"=$2',
              [job.id, lease],
            );
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          } finally {
            client.release();
          }
          console.log(
            JSON.stringify({
              jobId: job.id,
              kind: job.kind,
              status: 'SUCCEEDED',
            }),
          );
        } catch (error) {
          const known = [
            'SOURCE_CHANGED',
            'INVALID_RECEIPTS',
            'INVALID_IDENTITY',
            'INVALID_PDF',
            'INVALID_DOCUMENT_PATH',
            'INVALID_UPLOAD_TARGET',
            'ENOENT',
            'EACCES',
            'DOCUMENT_CATALOGUE_TOO_LARGE',
            'INVALID_DOCUMENT_IDENTITY',
          ];
          const code = known.includes(error.code || error.message)
            ? error.code || error.message
            : [error.code, error.cause?.code, error.message].find((value) =>
                /^(EPERM|EACCES|ENOENT|UPLOAD_HTTP_[0-9]{3}|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|ECONNRESET|ETIMEDOUT|ENOTFOUND|UND_ERR_CONNECT_TIMEOUT|42501|23505|23502)$/.test(
                  value || '',
                ),
              ) || 'DOCUMENT_TRANSFER_FAILED';
          const retry = !known.includes(code) && job.attempts < 3;
          await db.query(
            'UPDATE "LogoDocumentJob" SET status=$3,"errorCode"=$4,"availableAt"=now()+interval \'20 seconds\',"leaseToken"=NULL,"leaseUntil"=NULL WHERE id=$1 AND "leaseToken"=$2',
            [job.id, lease, retry ? 'QUEUED' : 'FAILED', code],
          );
          console.error(
            JSON.stringify({
              jobId: job.id,
              status: retry ? 'RETRY' : 'FAILED',
              code,
            }),
          );
        } finally {
          clearInterval(timer);
          await renewing;
        }
      }
      if (!stopping && !process.argv.includes('--once'))
        await new Promise((resolve) => setTimeout(resolve, 5000));
    } while (!stopping && !process.argv.includes('--once'));
  } finally {
    if (logo) await logo.close();
    await db.end();
  }
}
module.exports = { catalogue, runJob };
if (require.main === module)
  main().catch(() => {
    console.error('LOGO_DOCUMENT_WORKER_UNAVAILABLE');
    process.exitCode = 1;
  });
