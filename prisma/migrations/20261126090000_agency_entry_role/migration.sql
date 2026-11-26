ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'AGENCY_ENTRY';

ALTER TABLE "User" ADD COLUMN "entryAgencyId" TEXT;
ALTER TABLE "Customer" ADD COLUMN "createdById" TEXT;

CREATE INDEX "User_entryAgencyId_idx" ON "User"("entryAgencyId");
CREATE INDEX "Customer_createdById_agencyId_createdAt_idx" ON "Customer"("createdById", "agencyId", "createdAt");

ALTER TABLE "User" ADD CONSTRAINT "User_entryAgencyId_fkey"
  FOREIGN KEY ("entryAgencyId") REFERENCES "Agency"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_createdById_fkey"
  FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
