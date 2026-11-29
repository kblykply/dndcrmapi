-- Leads can record the agency (emlakçı) that referred or presented the person.
ALTER TABLE "Lead" ADD COLUMN "agencyId" TEXT;

CREATE INDEX "Lead_agencyId_createdAt_idx" ON "Lead"("agencyId", "createdAt");

ALTER TABLE "Lead" ADD CONSTRAINT "Lead_agencyId_fkey"
  FOREIGN KEY ("agencyId") REFERENCES "Agency"("id") ON DELETE SET NULL ON UPDATE CASCADE;
