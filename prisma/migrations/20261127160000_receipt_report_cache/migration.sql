-- Only requested receipt metadata, never source files or CRM business records.
CREATE TABLE "LogoReceiptReport" (
 key varchar(64) PRIMARY KEY,
 "customerCode" text NOT NULL,
 currency text NOT NULL,
 rows jsonb NOT NULL CHECK (jsonb_typeof(rows)='array'),
 "updatedAt" timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE "LogoReceiptReport" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "LogoReceiptReport" FROM PUBLIC,anon,authenticated;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='crm_logo_documents') THEN
 GRANT SELECT,INSERT,UPDATE ON "LogoReceiptReport" TO crm_logo_documents;
 CREATE POLICY kets_worker ON "LogoReceiptReport" TO crm_logo_documents USING(true) WITH CHECK(true);
 END IF;
END $$;
