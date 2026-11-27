-- No PDF payload in PostgreSQL. Only explicitly requested files enter Storage.
CREATE TABLE "LogoDocumentCatalogue" (
 "caseKey" varchar(64) PRIMARY KEY, documents jsonb NOT NULL DEFAULT '[]',
 "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE "LogoDocumentCache" (
 id varchar(64) PRIMARY KEY, "storagePath" text NOT NULL UNIQUE,
 "fileSize" integer NOT NULL CHECK ("fileSize">0 AND "fileSize"<=33554432),
 sha256 varchar(64) NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE "LogoDocumentJob" (
 id uuid PRIMARY KEY, "jobKey" text NOT NULL UNIQUE,
 kind text NOT NULL CHECK(kind IN ('CATALOGUE','FETCH')),
 "caseKey" varchar(64) NOT NULL, "documentId" varchar(64),
 "requestedById" text, payload jsonb NOT NULL,
 status text NOT NULL DEFAULT 'QUEUED' CHECK(status IN ('QUEUED','RUNNING','SUCCEEDED','FAILED')),
 attempts integer NOT NULL DEFAULT 0, "availableAt" timestamptz NOT NULL DEFAULT now(),
 "leaseToken" uuid, "leaseUntil" timestamptz, "errorCode" text,
 "createdAt" timestamptz NOT NULL DEFAULT now(), "finishedAt" timestamptz
);
CREATE INDEX "LogoDocumentJob_claim" ON "LogoDocumentJob"(status,"availableAt","createdAt");
CREATE TABLE "LogoDocumentWorker" (id text PRIMARY KEY,"lastSeenAt" timestamptz NOT NULL);
ALTER TABLE "LogoDocumentCatalogue" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LogoDocumentCache" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LogoDocumentJob" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LogoDocumentWorker" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "LogoDocumentCatalogue","LogoDocumentCache","LogoDocumentJob","LogoDocumentWorker" FROM PUBLIC,anon,authenticated;
