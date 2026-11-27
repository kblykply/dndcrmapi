# CRM-triggered Logo updates

POST /finance-sync queues a job; GET /finance-sync returns the latest job, active
source import time, and worker availability. Both routes use JWT and
FinanceSyncGuard (ADMIN/ACCOUNTING/MANAGER/SALES, never preview or agency-entry
users). This allows salespeople to refresh their source without granting access
to the finance portfolio: PaymentTrackingGuard remains ADMIN/ACCOUNTING only.
The browser cannot query these tables directly. Requests retain their requesting
user for audit.

The Ubuntu process polls Supabase outbound every five seconds. It uses the
existing read-only Logo account over the AWS private network (or Tailscale when needed). No SSH endpoint or inbound port is
required for a CRM click. The website and HTTP API can stay on Vercel/Render.

All snapshot-backed finance reports and sales customer ledgers share one active
source batch. An authorized user can click “Logo verilerini güncelle” in Payment
Tracking or My Customer Accounts. Supabase Cron also checks once per minute and
queues an AUTOMATIC job when the last successful import is at least 15 minutes
old. The same outbound worker processes both job types, with one active job
globally. Worker polling does not query Logo while idle. Opening a report or
using its normal refresh button reads the existing snapshot, not live Logo.

The schedule is disabled by default in the migration. After validation, enable it
with `node scripts/configure-finance-sync-schedule.cjs` from the API directory.
This installs pg_cron using Supabase's supported setup and registers two named
jobs: `crm-logo-auto-sync` (minute checks) and `crm-logo-snapshot-retention`
(hourly maintenance). It is independent of the web/API processes and requires no
worker credentials, SSH deployment, HTTP calls, or additional worker privileges.
The existing worker can claim automatic jobs without a code change.

`FinanceSyncSchedule` holds the 15-minute interval, five-minute retry delay,
three-attempt limit per successful source version, 30-minute stale threshold,
and retention settings. AUTOMATIC jobs have no requesting employee; MANUAL jobs
retain their authenticated requester. Browser roles cannot call the scheduler
functions or read the configuration table directly.

No automatic job is queued while the worker heartbeat is stale. Transient errors
are retried after five minutes, up to three automatic attempts until the next
successful import. Empty/dropped sources, unreadable or unmatched invoice data,
and unavailable closure data stop automatic retries immediately for review.
A new manual request is always available; a successful import resets the cycle.
Failures preserve the last successful snapshot. The UI displays the automatic
interval, stalled scheduler/review status, and a warning after 30 minutes without
a successful Logo import. This age is based on importedAt, not calculation time.

Hourly maintenance deletes only inactive snapshot payloads older than 24 hours,
while keeping at least the latest three payload-bearing source versions and the
active version. Batch/job metadata and every CRM tracking, assignment and message
record are retained. Only this feature's cron run logs older than seven days are
removed. To stop scheduling, set FinanceSyncSchedule.enabled=false; manual jobs
continue to work. Do not drop pg_cron, which could affect unrelated schedules.

The importer reads invoice attributes using a fixed read-only SELECT equivalent
to the verified invoice view, without its `PARENTCLREF=4553` customer-group
restriction. This restores coverage for payment cases in other groups, retaining
the original joins and KDV branches. Financial amounts still come from the payment
view. Captured attributes keep the existing query fingerprint and row contract so
already deployed CRM readers can read new batches. No Logo view is modified.
The 26 October comparison confirmed exact parity with the existing view when the
same parent filter was applied, and complete coverage of all 814 payment cases
without that filter. Coverage and JSON replay validation remain mandatory.

## Unallocated customer credits

Every manual import captures `L_223_KAPATMA_YAPILMAYAN` into the existing
`PaymentSourceDataset` table under `unallocated-credits`, in the same atomic batch
as the financial data. No Logo changes or additional database grants are needed.
The view selects credit movements (`SIGN=1`, `CROSSREF=0`, `MODULENR<>4`);
these are not necessarily cash receipts. Any matching customer code blocks
all account mutations and customer statement PDF/Excel exports across all of
that customer's units and currencies. Balances are never adjusted automatically.

Missing, malformed or oversized closure data fails closed in the CRM and stops
new imports with `SOURCE_CLOSURE_UNAVAILABLE`. A successful manual refresh after
finance resolves the movements in Logo removes the block. Ordinary account
viewing remains available; notes, contact logging, follow-up changes and owner
assignments are also blocked. Sales lists highlight these accounts in amber and
show a dialog directing the user to Tanem before allowing read-only detail access.
Both finance and salesperson detail screens
use the same guard; statement requests always recheck the active source batch.

## Provisioning

1. Deploy Prisma migrations, then run deploy/finance-sync-worker-role.sql as the
   database administrator. This creates a non-login worker role initially.
2. Provision a random password securely and enable LOGIN for crm_finance_sync.
   Store it only in /etc/crm-finance-sync/worker.env (root-owned, mode 600).
   Use the database provider's supported connection address for this custom role.
   Verify the session's current_user is crm_finance_sync; the worker enforces it.
   This role has no CRM business table access and cannot create jobs itself;
   automatic jobs are created by the database scheduler.
3. Install a supported Node.js runtime and the repository at
   /opt/crm-finance-sync/api. Run npm ci and npm run build during installation.
   Do not copy the application's .env or its administrative database password.
4. Populate worker.env using deploy/finance-sync-worker.env.example. Configure
   the existing Logo read-only credentials and the reachable private Logo host. Verify Ubuntu can
   reach both Logo SQL Server and Supabase. Include the Supabase CA certificate.
5. Create an unprivileged Linux user crm-finance-sync. Install
   deploy/finance-sync-worker.service into /etc/systemd/system, then run
   systemctl daemon-reload and systemctl enable --now finance-sync-worker.
   Adjust /usr/bin/node in the unit if Node is installed elsewhere.
6. Confirm GET /finance-sync reports workerOnline=true. Trigger one authorized
   update in CRM and confirm SUCCEEDED, a new active batch, report refresh, and
   preserved tracking/assignment/message records. Do not declare installation
   complete until this real end-to-end check passes.

## Failure and concurrency behavior

A database unique index allows only one queued/running job globally. Workers
claim with row locks. A 90-second lease is renewed every 15 seconds. Expired
workers cannot activate results; jobs stop after 10 minutes, queued requests expire
after 30 minutes. The UI shows failure and permits a new request. Scheduled
retries use the bounded policy above; old manual requests are not replayed.

The importer uses verified financial source queries and a JSON replay check.
Empty snapshots or a drop over 30% in payment-row count require investigation
instead of activation. Every dataset and job success are committed in the same
transaction. Previous batches remain available. CRM tracking and assignments are
separate tables and are never overwritten. Sequential Logo source reads are
validated, but are not claimed to be a point-in-time SQL Server transaction.

`SOURCE_ATTRIBUTES_UNAVAILABLE` means invoice attributes could not be read.
`SOURCE_ATTRIBUTES_UNMATCHED` means a payment case has no exact customer/unit/
currency match in the invoice view. Both stop publication and retain the prior
active batch. Investigate source-view coverage with finance before retrying;
never silently remove unmatched financial rows or guess salesperson permissions.

Each report read pins its queries to one source batch. Each backend replica checks
for a new active batch before serving its cached financial snapshot. The initiating
UI polls progress and forces a report refresh when it sees a new source batch.
Never confuse the report calculation time with the Logo import timestamp.

The command-line importer still works for an operator, sharing the same validation,
activation lock and stale-import protection. Run migrations before it; it no longer
creates tables at every import. Never run a web-process shell/SSH command from a
request handler.

## Checks

- npm test -- --runInBand --watchman=false finance-sync payment-snapshot-database payment-tracking-source
- node scripts/verify-finance-sync-queue.cjs (uses a temporary schema, removed afterward)
- node scripts/verify-finance-sync-schedule.cjs (isolated scheduling, retry, provenance, retention and permission checks)
- FINANCE_SYNC_ONLY=true PLAYWRIGHT_MODULE=... node tests/payment-tracking.browser.cjs (web repository; synthetic traffic only)
