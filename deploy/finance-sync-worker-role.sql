-- Run as the database administrator after migrations. Set LOGIN/password separately
-- through secure provisioning; do not commit credentials or grant CRM table access.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='crm_finance_sync') THEN
    CREATE ROLE crm_finance_sync NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;
GRANT CONNECT ON DATABASE postgres TO crm_finance_sync;
GRANT USAGE ON SCHEMA public TO crm_finance_sync;
GRANT SELECT,INSERT,UPDATE ON "PaymentSourceBatch", "PaymentSourceDataset", "FinanceSyncWorker" TO crm_finance_sync;
GRANT SELECT,UPDATE ON "FinanceSyncJob" TO crm_finance_sync;
DROP POLICY IF EXISTS finance_worker ON "PaymentSourceBatch";
CREATE POLICY finance_worker ON "PaymentSourceBatch" TO crm_finance_sync USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS finance_worker ON "PaymentSourceDataset";
CREATE POLICY finance_worker ON "PaymentSourceDataset" TO crm_finance_sync USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS finance_worker ON "FinanceSyncJob";
CREATE POLICY finance_worker ON "FinanceSyncJob" TO crm_finance_sync USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS finance_worker ON "FinanceSyncWorker";
CREATE POLICY finance_worker ON "FinanceSyncWorker" TO crm_finance_sync USING (true) WITH CHECK (true);
