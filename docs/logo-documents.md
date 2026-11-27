# On-demand Kets PDFs

Both the finance detail and salesperson ledger detail offer a collapsed invoice/receipt panel. Opening it reads only the private metadata catalogue. An explicit catalogue refresh queues one exact customer/unit/currency request. It does not read PDF bytes. Clicking Open PDF queues a single file transfer; cached copies can be opened while the worker is offline. The HTTP API always reapplies the current financial case scope before listing, requesting, polling or issuing a 60-second signed download URL. AGENCY_ENTRY and PREVIEW cannot access either controller.

The source is fixed to LOGO_DND company 223, period 1, and KetsDocPlace. Invoice and incoming bank/cash receipt links use exact Logo GUIDs and PAYTRANS allocations, never customer-name matching. A PDF spanning several units/currencies is visible to sales only when every related case is accessible and every invoice is DND with blank authorization. A bank slip with unallocated/foreign lines is excluded from sales. Invoice dates/amounts and PDF contents are not reconstructed.

## Storage and job protocol

`logo-documents` must be private, application/pdf only, maximum 32 MiB per file. The index is PostgreSQL JSON; PDF bytes are in Storage. Immutable object identities include company, period, Kets doc/file identifiers, source size and relative path. Cached files are retained; there is no automatic whole-archive import or cache pruning.

The API creates CATALOGUE and FETCH jobs in LogoDocumentJob. Job keys deduplicate concurrent requests under a PostgreSQL advisory lock. The private worker uses SKIP LOCKED leases, three bounded attempts and a 15-minute request expiry. Only an authorized FETCH request receives a scoped signed upload URL. No Storage administrator key is installed on the worker. Completed jobs remove their upload token. Raw paths, source GUIDs and tokens are not exposed to the browser.

The worker rechecks current Kets metadata before each FETCH, validates the root/relative/real path, source size and PDF header, and records a SHA256 hash after successful upload. Old file identifiers are not silently replaced. No financial business tables are written. Changes to source metadata are picked up by an explicit catalogue refresh.

## Deployment

1. Apply 20261127130000_logo_documents_on_demand and deploy the API before the web client.
2. Create the private PDF bucket with the restrictions above using server credentials.
3. As PostgreSQL administrator, apply deploy/logo-documents-worker-role.sql and provision a random password for crm_logo_documents. This role can access only the four document tables and cannot create queue entries or read CRM users/customers.
4. Configure the dedicated connection URL, Supabase project URL, CA, existing read-only Logo SQL account and KETS_FILES_ROOT. No JWT secret, CRM administrator database URL or Supabase service key belongs in the worker configuration.
5. Run scripts/logo-documents-worker.cjs under Node.js 24, with compiled core.js and catalogue.query.js. Dependencies are pg, mssql and dotenv. --check validates connections without claiming a job; --once processes at most one requested job.

A private Windows bundle can include deploy/install-logo-documents-worker.ps1 as Install.ps1, deploy/grant-logo-document-batch.ps1 as Grant-Batch-Logon.ps1, plus worker.env. Run it elevated from an extracted folder distinct from C:\CRM-Kets. It verifies the portable Node.js runtime checksum, installs pinned dependencies, provisions a managed non-admin local account and startup task, grants and verifies SeBatchLogonRight only for that managed account through LsaAddAccountRights, grants source read permission and explicitly denies source writes/deletes for that account. It does not enable SMB or change firewall/Kets services. The normal worker opens outbound PostgreSQL/SQL/HTTPS connections only.

The bundle contains dedicated worker/Logo read credentials and must remain private. Do not commit generated worker.env, runtime archives, bundles or logs. Stop the Windows task to stop new transfers; already cached documents remain subject to API authorization. Removing a cache record/object is an administrator operation, never propagated as a Kets deletion.

If a Windows task remains Ready with SCHED_S_TASK_HAS_NOT_RUN, collect task state, operational log and current settings. For stored-credential errors, deploy/repair-logo-documents-start.ps1 validates the managed non-admin account/task, backs up the task XML, resets only that account to a fresh random secret and re-registers the task with matching credentials. It also permits on-demand/unattended start. It never changes source ACLs or runs the task as Administrator. Editing a Password-logon task with Set-ScheduledTask without supplying credentials can itself fail with 0x8007052e and should not be treated as proof of a source-file failure.

Error 2147943785 / 0x80070569 in the task operational log means the requested logon type is not granted. Add only the managed account to Log on as a batch job, or run Grant-Batch-Logon.ps1 elevated. Its -CheckOnly mode makes no change. This right does not grant administrator or file-write access, needs no reboot, and does not override an explicit deny/domain policy. Preserve existing policy members. Task state Running with result 267009 / 0x41301 is expected for the long-running worker.

## Verification

Run the logo-documents Jest suites, scripts/verify-logo-documents.cjs and the isolated browser test. The worker fixture verifies metadata-only discovery, exactly one requested transfer, path/version validation, source size/hash and scoped upload destination. Run an isolated PostgreSQL migration/constraint check before applying it. A synthetic real Storage upload/download may be used and must be deleted afterwards. Windows installation and a real source PDF require a live worker and are separate acceptance checks.

After building, scripts/verify-logo-documents-database.cjs explicitly tests the actual Prisma enqueue/deduplication path against the configured database, always rolling back its synthetic job. It never commits a worker request or reads a source PDF. This catches unsupported PostgreSQL return types that mocked unit tests cannot detect.

For an older installation with a SYNCHRONIZE deny on the dedicated SID, use deploy/repair-logo-document-read-permission.ps1 (included as Repair-Read-Permission.ps1). The installer also runs this after registering the limited task. A root mask of 0x10156 with a child mask of 0x110156 means the child still denies SYNCHRONIZE. The helper examines parents before children, backs up each DACL before changing it, and strips only this bit from the managed SID's explicit deny ACEs. Write/delete denies, other SIDs, allow rules, ownership and inheritance settings are retained. No PDF bytes are changed. It verifies the selected PDF before restarting and aborts the entire block on failure. Never use a global ACL reset or grant the worker administrator access.

The worker reports only a bounded allowlist of technical filesystem, HTTPS and upload HTTP error codes. Raw source paths, database errors and credentials are not exposed in its job failure codes.
