-- Invoice reopen and re-issue (invoice-reopen-edit; plan .claude/pipeline/invoice-reopen-edit/01-plan.md).
-- Additive only: ONE new table, BillingDocumentRevision (append-only snapshots of an issued invoice, one row per reopen), its two
-- indexes and its three foreign keys. No existing table, column, index, constraint or row is changed; no CHECK; no backfill.
-- The new invoice status "reopened" needs no DDL (BillingDocument.status is TEXT with no CHECK).
-- Generated offline with `prisma migrate diff` (no database was contacted).
-- NOT applied by the coder: it is applied only when the owner OKs the push (the deploy runs `prisma migrate deploy`).

-- CreateTable
CREATE TABLE "BillingDocumentRevision" (
    "id" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "snapshotVersion" INTEGER NOT NULL DEFAULT 1,
    "snapshot" JSONB NOT NULL,
    "displayNumber" TEXT NOT NULL,
    "totalCents" INTEGER NOT NULL,
    "allocatedCents" INTEGER NOT NULL,
    "linksRevoked" INTEGER NOT NULL DEFAULT 0,
    "reopenedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingDocumentRevision_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BillingDocumentRevision_entityId_createdAt_idx" ON "BillingDocumentRevision"("entityId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "BillingDocumentRevision_documentId_revision_key" ON "BillingDocumentRevision"("documentId", "revision");

-- AddForeignKey
ALTER TABLE "BillingDocumentRevision" ADD CONSTRAINT "BillingDocumentRevision_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "Entity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingDocumentRevision" ADD CONSTRAINT "BillingDocumentRevision_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "BillingDocument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingDocumentRevision" ADD CONSTRAINT "BillingDocumentRevision_reopenedById_fkey" FOREIGN KEY ("reopenedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
