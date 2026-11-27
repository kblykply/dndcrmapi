-- Separate worker: no application tables or Storage administrator credentials.
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='crm_logo_documents') THEN
 CREATE ROLE crm_logo_documents NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
 END IF;
END $$;
GRANT CONNECT ON DATABASE postgres TO crm_logo_documents;
GRANT USAGE ON SCHEMA public TO crm_logo_documents;
GRANT SELECT,INSERT,UPDATE ON "LogoDocumentCatalogue","LogoDocumentCache","LogoDocumentWorker" TO crm_logo_documents;
GRANT SELECT,UPDATE ON "LogoDocumentJob" TO crm_logo_documents;
DROP POLICY IF EXISTS kets_worker ON "LogoDocumentCatalogue";
CREATE POLICY kets_worker ON "LogoDocumentCatalogue" TO crm_logo_documents USING(true) WITH CHECK(true);
DROP POLICY IF EXISTS kets_worker ON "LogoDocumentCache";
CREATE POLICY kets_worker ON "LogoDocumentCache" TO crm_logo_documents USING(true) WITH CHECK(true);
DROP POLICY IF EXISTS kets_worker ON "LogoDocumentWorker";
CREATE POLICY kets_worker ON "LogoDocumentWorker" TO crm_logo_documents USING(true) WITH CHECK(true);
DROP POLICY IF EXISTS kets_worker ON "LogoDocumentJob";
CREATE POLICY kets_worker ON "LogoDocumentJob" TO crm_logo_documents USING(true) WITH CHECK(true);

GRANT SELECT,INSERT,UPDATE ON "LogoReceiptReport" TO crm_logo_documents;
DROP POLICY IF EXISTS kets_worker ON "LogoReceiptReport";
CREATE POLICY kets_worker ON "LogoReceiptReport" TO crm_logo_documents USING(true) WITH CHECK(true);
