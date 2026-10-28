CREATE TABLE "FinanceSyncJob" (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','SUCCEEDED','FAILED')),
  stage TEXT NOT NULL,
  "requestedById" TEXT NOT NULL REFERENCES "User"(id),
  "requestedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "startedAt" TIMESTAMPTZ,
  "finishedAt" TIMESTAMPTZ,
  "leaseToken" TEXT,
  "leaseUntil" TIMESTAMPTZ,
  "batchId" TEXT REFERENCES "PaymentSourceBatch"(id),
  "recordCount" INTEGER,
  "caseCount" INTEGER,
  "errorCode" TEXT
);
CREATE UNIQUE INDEX "FinanceSyncJob_one_open" ON "FinanceSyncJob" ((true)) WHERE status IN ('QUEUED','RUNNING');
CREATE INDEX "FinanceSyncJob_recent" ON "FinanceSyncJob" ("requestedAt" DESC);
CREATE TABLE "FinanceSyncWorker" (
  id TEXT PRIMARY KEY CHECK (id = 'logo'),
  "lastSeenAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE "FinanceSyncJob" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FinanceSyncWorker" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "FinanceSyncJob", "FinanceSyncWorker" FROM anon, authenticated;
