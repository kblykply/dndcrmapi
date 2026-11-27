ALTER TABLE public."FinanceSyncJob" ALTER COLUMN "requestedById" DROP NOT NULL;
ALTER TABLE public."FinanceSyncJob" ADD COLUMN "trigger" TEXT NOT NULL DEFAULT 'MANUAL';
ALTER TABLE public."FinanceSyncJob" ADD CONSTRAINT "FinanceSyncJob_trigger_check"
  CHECK (("trigger" = 'MANUAL' AND "requestedById" IS NOT NULL)
      OR ("trigger" = 'AUTOMATIC' AND "requestedById" IS NULL));

CREATE TABLE public."FinanceSyncSchedule" (
  id TEXT PRIMARY KEY CHECK (id = 'logo'),
  enabled BOOLEAN NOT NULL DEFAULT false,
  "intervalMinutes" INTEGER NOT NULL DEFAULT 15 CHECK ("intervalMinutes" BETWEEN 5 AND 1440),
  "retryMinutes" INTEGER NOT NULL DEFAULT 5 CHECK ("retryMinutes" BETWEEN 1 AND 60),
  "maxAttempts" INTEGER NOT NULL DEFAULT 3 CHECK ("maxAttempts" BETWEEN 1 AND 10),
  "staleAfterMinutes" INTEGER NOT NULL DEFAULT 30 CHECK ("staleAfterMinutes" >= "intervalMinutes"),
  "retentionHours" INTEGER NOT NULL DEFAULT 24 CHECK ("retentionHours" BETWEEN 24 AND 8760),
  "keepBatches" INTEGER NOT NULL DEFAULT 3 CHECK ("keepBatches" BETWEEN 2 AND 100),
  "lastCheckedAt" TIMESTAMPTZ,
  "lastEnqueuedAt" TIMESTAMPTZ,
  "nextAttemptAt" TIMESTAMPTZ,
  "blockedReason" TEXT,
  "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO public."FinanceSyncSchedule" (id) VALUES ('logo');
ALTER TABLE public."FinanceSyncSchedule" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public."FinanceSyncSchedule" FROM anon, authenticated;

-- Invoker rights: only the database scheduler/admin can enqueue system jobs.
-- The existing outbound worker needs no new privileges or deployment.
CREATE FUNCTION public.finance_sync_tick() RETURNS JSONB
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  config public."FinanceSyncSchedule"%ROWTYPE;
  source_time TIMESTAMPTZ;
  worker_online BOOLEAN;
  recent RECORD;
  attempts INTEGER;
  due_at TIMESTAMPTZ;
  next_at TIMESTAMPTZ;
  job_id TEXT;
  reason TEXT := 'DISABLED';
  blocked TEXT;
BEGIN
  SELECT * INTO config FROM public."FinanceSyncSchedule" WHERE id='logo' FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('reason','BUSY'); END IF;

  <<decision>>
  BEGIN
    IF NOT config.enabled THEN EXIT decision; END IF;

    UPDATE public."FinanceSyncJob" SET status='FAILED',stage='FAILED',"finishedAt"=now(),"errorCode"='WORKER_TIMEOUT'
    WHERE (status='RUNNING' AND ("leaseUntil" < now() OR "startedAt" < now()-interval '10 minutes'))
       OR (status='QUEUED' AND "requestedAt" < now()-interval '30 minutes');

    IF EXISTS (SELECT 1 FROM public."FinanceSyncJob" WHERE status IN ('QUEUED','RUNNING')) THEN
      reason := 'IN_PROGRESS'; EXIT decision;
    END IF;

    SELECT "lastSeenAt">now()-interval '60 seconds' INTO worker_online
      FROM public."FinanceSyncWorker" WHERE id='logo';
    IF worker_online IS DISTINCT FROM true THEN
      reason := 'WORKER_OFFLINE'; blocked := reason; EXIT decision;
    END IF;

    SELECT "importedAt" INTO source_time FROM public."PaymentSourceBatch" WHERE active=true;
    SELECT status,"finishedAt","errorCode" INTO recent FROM public."FinanceSyncJob"
      WHERE "requestedAt">COALESCE(source_time,'epoch'::timestamptz)
      ORDER BY "requestedAt" DESC,id DESC LIMIT 1;

    IF recent.status='FAILED' AND recent."errorCode" IN (
      'SOURCE_DROP_REVIEW','EMPTY_SOURCE','SOURCE_ATTRIBUTES_UNAVAILABLE',
      'SOURCE_ATTRIBUTES_UNMATCHED','SOURCE_CLOSURE_UNAVAILABLE'
    ) THEN
      reason := 'REVIEW_REQUIRED'; blocked := reason; EXIT decision;
    END IF;

    SELECT count(*) INTO attempts FROM public."FinanceSyncJob"
      WHERE "trigger"='AUTOMATIC' AND "requestedAt">COALESCE(source_time,'epoch'::timestamptz);
    IF attempts>=config."maxAttempts" THEN
      reason := 'RETRY_LIMIT_REACHED'; blocked := reason; EXIT decision;
    END IF;

    due_at := COALESCE(source_time + make_interval(mins=>config."intervalMinutes"),now());
    IF recent.status='FAILED' THEN
      due_at := GREATEST(due_at,recent."finishedAt" + make_interval(mins=>config."retryMinutes"));
    END IF;
    IF due_at>now() THEN
      reason := 'WAITING'; next_at := due_at; EXIT decision;
    END IF;

    INSERT INTO public."FinanceSyncJob" (id,status,stage,"requestedById","trigger")
      VALUES (gen_random_uuid()::text,'QUEUED','QUEUED',NULL,'AUTOMATIC')
      ON CONFLICT DO NOTHING RETURNING id INTO job_id;
    reason := CASE WHEN job_id IS NULL THEN 'IN_PROGRESS' ELSE 'ENQUEUED' END;
  END decision;

  UPDATE public."FinanceSyncSchedule" SET "lastCheckedAt"=now(),"nextAttemptAt"=next_at,
    "lastEnqueuedAt"=CASE WHEN job_id IS NOT NULL THEN now() ELSE "lastEnqueuedAt" END,
    "blockedReason"=blocked WHERE id='logo';
  RETURN jsonb_build_object('reason',reason,'jobId',job_id,'nextAttemptAt',next_at);
END;
$$;
REVOKE ALL ON FUNCTION public.finance_sync_tick() FROM PUBLIC;

-- Remove only old read-model payloads. Keep batch/job audit metadata, active data,
-- the latest rollback copies, and every CRM tracking/assignment/message record.
CREATE FUNCTION public.prune_finance_sync_snapshots() RETURNS INTEGER
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  config public."FinanceSyncSchedule"%ROWTYPE;
  removed INTEGER;
BEGIN
  SELECT * INTO config FROM public."FinanceSyncSchedule" WHERE id='logo';
  IF NOT FOUND OR NOT config.enabled THEN RETURN 0; END IF;
  DELETE FROM public."PaymentSourceDataset" d USING public."PaymentSourceBatch" b
    WHERE d."batchId"=b.id AND NOT b.active
      AND b."importedAt"<now()-make_interval(hours=>config."retentionHours")
      AND b.id NOT IN (
        SELECT keep.id FROM public."PaymentSourceBatch" keep
        WHERE EXISTS (SELECT 1 FROM public."PaymentSourceDataset" payload WHERE payload."batchId"=keep.id)
        ORDER BY keep."importedAt" DESC,keep.id DESC LIMIT config."keepBatches"
      );
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;
REVOKE ALL ON FUNCTION public.prune_finance_sync_snapshots() FROM PUBLIC;
