// Read-only loader of the saved issued versions of an invoice (invoice-reopen-edit; table BillingDocumentRevision, migration
// 20261207000000_invoice_revisions). No writes, explicit select, no auth of its own (the pages call `auth()`, the owner actions
// `requireAuth()`). Fail-soft: before the migration is applied (a missing table P2021 / 42P01 or column P2022 / 42703) it answers
// "not_set_up" and the invoice pages render without "Previous versions" (Reopen is then disabled / refused).

import { db } from "@/lib/db";
import { isMissingColumn, isMissingInvoicingTable } from "@/lib/invoicing/errors";
import { parseRevisionSnapshot, type RevisionSnapshot } from "@/lib/invoicing/revision";

export interface RevisionView {
  id: string;
  revision: number;
  /** The owner's reason (kept with the saved copy; never shown to the client). */
  reason: string;
  displayNumber: string;
  /** The issued total that was reopened, and what was applied at that moment. */
  totalCents: number;
  allocatedCents: number;
  linksRevoked: number;
  /** ISO time of the reopen. */
  createdAt: string;
  /** null when the stored copy could not be read. */
  snapshot: RevisionSnapshot | null;
}

export type InvoiceRevisions = { status: "ok"; revisions: RevisionView[] } | { status: "not_set_up" };

const notSetUp = (err: unknown) => isMissingInvoicingTable(err) || isMissingColumn(err);

export async function loadInvoiceRevisions(entityId: string, documentId: string): Promise<InvoiceRevisions> {
  try {
    const rows = await db.billingDocumentRevision.findMany({
      where: { entityId, documentId },
      select: { id: true, revision: true, reason: true, snapshotVersion: true, snapshot: true, displayNumber: true, totalCents: true, allocatedCents: true, linksRevoked: true, createdAt: true },
      orderBy: { revision: "asc" },
      take: 200,
    });
    const revisions = rows
      .map((r) => ({
        id: r.id,
        revision: r.revision,
        reason: r.reason,
        displayNumber: r.displayNumber,
        totalCents: r.totalCents,
        allocatedCents: r.allocatedCents,
        linksRevoked: r.linksRevoked,
        createdAt: r.createdAt.toISOString(),
        snapshot: parseRevisionSnapshot(r.snapshot),
      }))
      .sort((a, b) => a.revision - b.revision);
    return { status: "ok", revisions };
  } catch (err) {
    if (notSetUp(err)) return { status: "not_set_up" };
    throw err;
  }
}
