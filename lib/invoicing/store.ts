// The ONLY writer of the invoicing tables (plan section 8.1; a guard test pins it). Server only. No auth here: the actions
// (actions/invoicing-setup.ts, clients.ts, reimbursable-items.ts, invoices.ts, billing-payments.ts) have already run
// `requireAuth()`, the entity gate and (for owner-only operations) the owner rule.
//
// Phase 2 (migration 20261023000000_invoicing_stripe) added columns to InvoicingProfile and BillingPayment. Every Phase-1 write on those
// two tables therefore carries an explicit `select`, which narrows the RETURNING clause so that Phase-1 UPDATES (both tables) and the
// BillingPayment CREATE (its new columns have no default) keep working on a database where that migration is not applied yet.
// A `select` does NOT narrow an INSERT's column list: Prisma writes every static `@default` column into the INSERT itself, so
// `invoicingProfile.create` always names the new `stripePayEnabled` / `publicTokenTtlDays` columns and fails with P2022 before the
// migration. `createProfile` maps that to a clear "not set up yet (database update not applied)" refusal instead of working.
//
// Rules this file keeps:
//  - archive-only: nothing is deleted or upserted. The ONE exception is `replaceDraftLines`, which deletes the lines of a DRAFT
//    document (a draft is not a financial record), or of a REOPENED invoice whose issued version was saved to BillingDocumentRevision
//    in the reopen transaction, after asserting, in the same transaction, that the document is still in that state.
//  - BillingDocumentRevision is insert-only (one row per reopen; never updated or deleted).
//  - BillingEvent is append-only (only `appendEvent` creates; there is no update or delete path), and its payload passes
//    `assertSafeEventData` (ids, counts and cents only).
//  - numbers are allocated AT ISSUE inside the same transaction as the status flip, under the profile row lock, so a failed
//    issue burns nothing and two tabs issuing the same draft cannot both win.
//  - allocation writes take SELECT ... FOR UPDATE on the invoice and payment rows, recompute the sums, then insert.
//  - every query carries entityId; a row of another entity is "not found".
//  - a bank Transaction is only ever READ (and locked FOR UPDATE while a deposit is linked), never written.

import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { decimalToCents } from "@/lib/invoicing/cents";
import { depositCapacityOk } from "@/lib/invoicing/deposit-match";
import { InvoicingRefusal, CHANGED_IN_OTHER_TAB, isMissingColumn, isMissingInvoicingTable, isMissingPayFeature, isUniqueViolation } from "@/lib/invoicing/errors";
import { INVOICING_NOT_SET_UP, INVOICING_SETUP_NEEDS_PAY_UPDATE, REOPEN_NEEDS_DB_UPDATE } from "@/lib/invoicing/constants";
import { assertSafeEventData, type EventKind } from "@/lib/invoicing/events";
import type { GlMap } from "@/lib/invoicing/gl-map";
import { canReissue, canReopenInvoice, canVoidInvoice, canVoidPayment } from "@/lib/invoicing/state";
import { buildRevisionSnapshot, parseRevisionSnapshot, snapshotToRestore, type RestoreHeader, type RestoreLine } from "@/lib/invoicing/revision";
import type { StripeFlagReason } from "@/lib/invoicing/constants";
import { splitStripeAmount } from "@/lib/invoicing/stripe/apply-event";
import { safeStripeIdOrNull } from "@/lib/invoicing/stripe/bank-pending";
import { canChangeCounter, formatDisplayNumber } from "@/lib/invoicing/numbering";
import { dueDateFor, type ValidatedDraft, type ValidatedPayment } from "@/lib/invoicing/validate";
import type { ValidatedItem } from "@/lib/invoicing/items";

export const TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 } as const;
type Tx = Prisma.TransactionClient;

// ── Timeline ──────────────────────────────────────────────────────────────────────

export interface EventArgs {
  entityId: string;
  kind: EventKind;
  actorId: string | null;
  documentId?: string | null;
  paymentId?: string | null;
  clientId?: string | null;
  eventKey?: string | null;
  data?: Record<string, unknown>;
}

/** Appends one timeline row. Append-only: this is the only function that creates a BillingEvent. */
async function appendEvent(client: Tx | typeof db, e: EventArgs): Promise<void> {
  await client.billingEvent.create({
    data: {
      entityId: e.entityId,
      kind: e.kind,
      actorId: e.actorId,
      documentId: e.documentId ?? null,
      paymentId: e.paymentId ?? null,
      clientId: e.clientId ?? null,
      eventKey: e.eventKey ?? null,
      data: assertSafeEventData(e.data ?? {}) as Prisma.InputJsonValue,
    },
  });
}

// ── Profile ───────────────────────────────────────────────────────────────────────

export interface ProfileSetup {
  goLiveOn: Date;
  invoicePrefix: string;
  nextInvoiceNumber: number;
  quotePrefix: string;
  nextQuoteNumber: number;
  numberPad: number;
  defaultNetDays: number;
  termsLabel: string;
  glMap: GlMap;
  businessAddress: string | null;
  replyToEmail: string | null;
  fromName: string | null;
  footerText: string | null;
  termsText: string | null;
  remitToMailingAddress: string | null;
  checkPayableTo: string | null;
}

export async function createProfile(entityId: string, data: ProfileSetup): Promise<void> {
  try {
    await db.invoicingProfile.create({
      data: { entityId, enabled: true, ...data, glMap: data.glMap as unknown as Prisma.InputJsonValue },
      select: { id: true },
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new InvoicingRefusal("Invoicing is already set up for this business.");
    // A missing column (P2022 / 42703): Prisma always INSERTs the defaulted Phase-2 columns, so first setup needs that migration too.
    // Checked first: the P2022 message also names "InvoicingProfile ... does not exist", which the table heuristic would match.
    if (isMissingPayFeature(err) && isMissingColumn(err)) throw new InvoicingRefusal(INVOICING_SETUP_NEEDS_PAY_UPDATE);
    // A missing InvoicingProfile table (P2021): the Phase-1 migration is not applied.
    if (isMissingInvoicingTable(err)) throw new InvoicingRefusal(INVOICING_NOT_SET_UP);
    throw err;
  }
}

/** Editable, non-secret profile fields. The counters and go-live have their own functions. */
export interface ProfilePatch {
  invoicePrefix?: string;
  numberPad?: number;
  defaultNetDays?: number;
  termsLabel?: string;
  businessAddress?: string | null;
  replyToEmail?: string | null;
  fromName?: string | null;
  showEinOnInvoice?: boolean;
  footerText?: string | null;
  termsText?: string | null;
  remitToMailingAddress?: string | null;
  checkPayableTo?: string | null;
  includeRemitToByDefault?: boolean;
  quotePrefix?: string;
  glMap?: GlMap;
}

export async function updateProfile(entityId: string, patch: ProfilePatch): Promise<void> {
  const { glMap, ...rest } = patch;
  const res = await db.invoicingProfile.updateMany({
    where: { entityId },
    data: { ...rest, ...(glMap ? { glMap: glMap as unknown as Prisma.InputJsonValue } : {}) },
  });
  if (res.count !== 1) throw new InvoicingRefusal("Invoicing is not set up for this business.");
}

/** Raises a document counter ("invoice" or "quote"). It can only go up and never to a number already used (numbers are never reused). */
async function setCounter(entityId: string, kind: "invoice" | "quote", requested: number): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "InvoicingProfile" WHERE "entityId" = ${entityId} FOR UPDATE`;
    const profile = await tx.invoicingProfile.findUnique({ where: { entityId }, select: { nextInvoiceNumber: true, nextQuoteNumber: true } });
    if (!profile) throw new InvoicingRefusal("Invoicing is not set up for this business.");
    const max = await tx.billingDocument.aggregate({ where: { entityId, kind, number: { not: null } }, _max: { number: true } });
    const current = kind === "invoice" ? profile.nextInvoiceNumber : profile.nextQuoteNumber;
    const ck = canChangeCounter(current, requested, max._max.number ?? null);
    if (!ck.ok) throw new InvoicingRefusal(ck.error);
    await tx.invoicingProfile.update({ where: { entityId }, data: kind === "invoice" ? { nextInvoiceNumber: requested } : { nextQuoteNumber: requested }, select: { id: true } });
  }, TX_OPTIONS);
}

/** Raises the invoice counter. It can only go up and never to a number already used. */
export async function setInvoiceCounter(entityId: string, requested: number): Promise<void> {
  await setCounter(entityId, "invoice", requested);
}

/** Raises the quote counter (same rules; the quote workflow itself is task 1.11). */
export async function setQuoteCounter(entityId: string, requested: number): Promise<void> {
  await setCounter(entityId, "quote", requested);
}

/** Go-live can only be changed while no invoice has been issued (an issued invoice pins the books to it). */
export async function setGoLive(entityId: string, goLiveOn: Date): Promise<void> {
  await db.$transaction(async (tx) => {
    const issued = await tx.billingDocument.count({ where: { entityId, status: { not: "draft" } } });
    if (issued > 0) throw new InvoicingRefusal("The start date cannot be changed once an invoice has been issued.");
    await tx.invoicingProfile.update({ where: { entityId }, data: { goLiveOn }, select: { id: true } });
  }, TX_OPTIONS);
}

export async function setBusinessEinEncrypted(entityId: string, encrypted: string | null, last4: string | null): Promise<void> {
  await db.invoicingProfile.update({ where: { entityId }, data: { einEncrypted: encrypted, einLast4: last4 }, select: { id: true } });
}

/**
 * Stores (or clears, when null) the owner-typed bank text AND the "include by default" flag in ONE statement (one write path, so the
 * text and its flag can never disagree after a partial failure). Stamps the approval pair only when text is stored; clearing the
 * text always clears the flag.
 */
export async function setRemitBankEncrypted(entityId: string, encrypted: string | null, userId: string, includeByDefault = false): Promise<void> {
  const now = new Date();
  await db.invoicingProfile.update({
    where: { entityId },
    data:
      encrypted === null
        ? { remitToEncrypted: null, remitToUpdatedAt: null, remitToApprovedAt: null, remitToApprovedById: null, includeRemitToByDefault: false }
        : { remitToEncrypted: encrypted, remitToUpdatedAt: now, remitToApprovedAt: now, remitToApprovedById: userId, includeRemitToByDefault: includeByDefault },
    select: { id: true },
  });
}

export async function setLogo(entityId: string, key: string | null, mime: string | null): Promise<void> {
  await db.invoicingProfile.update({ where: { entityId }, data: { logoKey: key, logoMime: mime }, select: { id: true } });
}

// ── Clients and contacts ──────────────────────────────────────────────────────────

export interface ClientData {
  name: string;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  country: string;
  defaultNetDays: number | null;
  defaultTaxable: boolean;
  notes: string | null;
}

export async function createClient(entityId: string, userId: string, data: ClientData): Promise<string> {
  try {
    const row = await db.client.create({ data: { entityId, createdById: userId, ...data }, select: { id: true } });
    return row.id;
  } catch (err) {
    if (isUniqueViolation(err)) throw new InvoicingRefusal("A client with that name already exists (archived clients keep their names).");
    throw err;
  }
}

export async function updateClient(entityId: string, id: string, data: ClientData): Promise<void> {
  try {
    const res = await db.client.updateMany({ where: { id, entityId, archivedAt: null }, data });
    if (res.count !== 1) throw new InvoicingRefusal("That client was not found.");
  } catch (err) {
    if (isUniqueViolation(err)) throw new InvoicingRefusal("A client with that name already exists (archived clients keep their names).");
    throw err;
  }
}

/**
 * Archives a client. Refused while any ISSUED invoice of the client still has a balance due, so an unpaid invoice never ends up with
 * a client that cannot be found (there is no restore). Void invoices, paid invoices and drafts do not block. The check and the
 * archive run in one transaction.
 */
export async function archiveClient(entityId: string, id: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const open = await tx.billingDocument.findMany({
      where: { entityId, clientId: id, kind: "invoice", status: "issued" },
      select: { totalCents: true, allocations: { where: { voidedAt: null }, select: { amountCents: true } } },
    });
    const withBalance = open.filter((i) => i.totalCents - i.allocations.reduce((s, a) => s + a.amountCents, 0) > 0).length;
    // A reopened invoice is being edited and must be re-issued first (its client cannot change while it is reopened).
    const reopened = await tx.billingDocument.findFirst({ where: { entityId, clientId: id, kind: "invoice", status: "reopened", archivedAt: null }, select: { displayNumber: true } });
    if (reopened) throw new InvoicingRefusal(`Invoice ${reopened.displayNumber ?? ""} of this client is reopened for editing. Re-issue it before archiving the client.`);
    if (withBalance > 0) {
      throw new InvoicingRefusal(
        `This client has ${withBalance} issued invoice${withBalance === 1 ? "" : "s"} with a balance due. Record the payment (or void the invoice) before archiving the client.`
      );
    }
    const res = await tx.client.updateMany({ where: { id, entityId, archivedAt: null }, data: { archivedAt: new Date() } });
    if (res.count !== 1) throw new InvoicingRefusal("That client was not found.");
  }, TX_OPTIONS);
}

export async function setClientEinEncrypted(entityId: string, id: string, encrypted: string | null, last4: string | null): Promise<void> {
  const res = await db.client.updateMany({ where: { id, entityId, archivedAt: null }, data: { einEncrypted: encrypted, einLast4: last4 } });
  if (res.count !== 1) throw new InvoicingRefusal("That client was not found.");
}

/** Links (or unlinks, with null) the W-9 Document. The document must be a live w9 document of this entity. */
export async function setClientW9(entityId: string, clientId: string, documentId: string | null, receivedOn: Date | null): Promise<void> {
  await db.$transaction(async (tx) => {
    if (documentId) {
      const doc = await tx.document.findFirst({ where: { id: documentId, entityId, docType: "w9", archivedAt: null }, select: { id: true } });
      if (!doc) throw new InvoicingRefusal("That W-9 document was not found for this business.");
    }
    const res = await tx.client.updateMany({
      where: { id: clientId, entityId, archivedAt: null },
      data: { w9DocumentId: documentId, w9ReceivedOn: documentId ? receivedOn : null },
    });
    if (res.count !== 1) throw new InvoicingRefusal("That client was not found.");
  }, TX_OPTIONS);
}

export interface ContactData {
  name: string;
  email: string;
  phone: string | null;
  role: string;
  roleLabel: string | null;
  receivesInvoices: boolean;
}

async function assertClient(tx: Tx, entityId: string, clientId: string, opts: { allowArchived?: boolean } = {}): Promise<void> {
  const c = await tx.client.findFirst({ where: { id: clientId, entityId, ...(opts.allowArchived ? {} : { archivedAt: null }) }, select: { id: true } });
  if (!c) throw new InvoicingRefusal("That client was not found.");
}

export async function addContact(entityId: string, clientId: string, data: ContactData): Promise<string> {
  return db.$transaction(async (tx) => {
    await assertClient(tx, entityId, clientId);
    const row = await tx.clientContact.create({ data: { clientId, ...data }, select: { id: true } });
    return row.id;
  }, TX_OPTIONS);
}

export async function updateContact(entityId: string, contactId: string, data: ContactData): Promise<void> {
  const res = await db.clientContact.updateMany({ where: { id: contactId, archivedAt: null, client: { entityId } }, data });
  if (res.count !== 1) throw new InvoicingRefusal("That contact was not found.");
}

export async function archiveContact(entityId: string, contactId: string): Promise<void> {
  const res = await db.clientContact.updateMany({ where: { id: contactId, archivedAt: null, client: { entityId } }, data: { archivedAt: new Date(), receivesInvoices: false } });
  if (res.count !== 1) throw new InvoicingRefusal("That contact was not found.");
}

// ── Reimbursable items ────────────────────────────────────────────────────────────

/**
 * Every account an invoice line or catalog item points at must be a live REVENUE account of this entity (GlCode.type is "revenue",
 * never "income"). The editor's dropdown already hides the others; this is the server-side rule, so a hand-built request cannot
 * post revenue credits to an expense or asset account (where accrual P&L, which sums only revenue accounts, would drop the line).
 */
async function assertGlIds(tx: Tx, entityId: string, ids: readonly string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const found = await tx.glCode.count({ where: { id: { in: unique }, entityId, archivedAt: null, type: "revenue" } });
  if (found !== unique.length) throw new InvoicingRefusal("One of the chosen income accounts was not found, is archived or is not a revenue account.");
}

export async function createItem(entityId: string, userId: string, data: ValidatedItem): Promise<string> {
  try {
    return await db.$transaction(async (tx) => {
      await assertGlIds(tx, entityId, [data.glCodeId]);
      const row = await tx.reimbursableItem.create({ data: { entityId, createdById: userId, ...data }, select: { id: true } });
      return row.id;
    }, TX_OPTIONS);
  } catch (err) {
    if (isUniqueViolation(err)) throw new InvoicingRefusal("An item with that name already exists (archived items keep their names).");
    throw err;
  }
}

export async function updateItem(entityId: string, id: string, data: ValidatedItem): Promise<void> {
  try {
    await db.$transaction(async (tx) => {
      await assertGlIds(tx, entityId, [data.glCodeId]);
      const res = await tx.reimbursableItem.updateMany({ where: { id, entityId, archivedAt: null }, data });
      if (res.count !== 1) throw new InvoicingRefusal("That item was not found.");
    }, TX_OPTIONS);
  } catch (err) {
    if (isUniqueViolation(err)) throw new InvoicingRefusal("An item with that name already exists (archived items keep their names).");
    throw err;
  }
}

export async function archiveItem(entityId: string, id: string): Promise<void> {
  const res = await db.reimbursableItem.updateMany({ where: { id, entityId, archivedAt: null }, data: { archivedAt: new Date() } });
  if (res.count !== 1) throw new InvoicingRefusal("That item was not found.");
}

// ── Invoice drafts ────────────────────────────────────────────────────────────────

/**
 * Replaces the lines of a DRAFT document, or of a REOPENED invoice. THE one place rows are deleted in this feature: drafts are not
 * financial records, and a reopened invoice had its issued version (every line) saved to BillingDocumentRevision in the reopen
 * transaction (invoice-reopen-edit). Issued and void documents have no update path. It first asserts, in the same transaction, that the
 * document is still in the `editable` state (never "issued" or "void").
 */
async function replaceDraftLines(tx: Tx, entityId: string, documentId: string, lines: ValidatedDraft["lines"], editable: "draft" | "reopened"): Promise<void> {
  const draft = await tx.billingDocument.findFirst({ where: { id: documentId, entityId, status: editable, archivedAt: null }, select: { id: true } });
  if (!draft) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
  await tx.billingLine.deleteMany({ where: { documentId } });
  if (lines.length > 0) {
    await tx.billingLine.createMany({
      data: lines.map((l) => ({
        documentId,
        sortOrder: l.sortOrder,
        description: l.description,
        quantity: new Prisma.Decimal(l.quantityMilli).div(1000).toFixed(3),
        unit: l.unit,
        unitPriceCents: l.unitPriceCents,
        discountKind: l.discount?.kind ?? null,
        discountValue: l.discount?.value ?? null,
        lineTotalCents: l.lineTotalCents,
        glCodeId: l.glCodeId,
        taxable: l.taxable,
        workDate: l.workDate,
        itemId: l.itemId,
        unitCostCents: l.unitCostCents,
        markupBps: l.markupBps,
        costTransactionId: l.costTransactionId,
        receiptId: l.receiptId,
        timeEntryIds: l.timeEntryIds,
      })),
    });
  }
}

/**
 * Benchtop time import: refuses when any of these Benchtop time entries is already billed on ANOTHER live invoice of the entity (a
 * draft, or an issued one; void invoices and archived drafts released theirs), so the same time is never billed twice.
 */
async function assertTimeEntriesFree(tx: Tx, entityId: string, documentId: string | null, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const lines = await tx.billingLine.findMany({
    where: { timeEntryIds: { hasSome: ids }, ...(documentId ? { documentId: { not: documentId } } : {}) },
    select: { documentId: true },
  });
  const docIds = [...new Set(lines.map((l) => l.documentId))];
  if (docIds.length === 0) return;
  const other = await tx.billingDocument.findFirst({
    where: { id: { in: docIds }, entityId, status: { not: "void" }, archivedAt: null },
    select: { displayNumber: true },
  });
  if (other) {
    throw new InvoicingRefusal(
      other.displayNumber
        ? `Some of this Benchtop time is already billed on invoice ${other.displayNumber}. Remove those lines first.`
        : "Some of this Benchtop time is already on another draft invoice. Remove those lines from one of the drafts first."
    );
  }
}

/** Checks every row a draft points at belongs to this entity and is live; returns the client's own payment-terms default. */
async function assertDraftReferences(tx: Tx, entityId: string, draft: ValidatedDraft): Promise<{ clientDefaultNetDays: number | null }> {
  const client = await tx.client.findFirst({ where: { id: draft.clientId, entityId, archivedAt: null }, select: { id: true, defaultNetDays: true } });
  if (!client) throw new InvoicingRefusal("That client was not found or is archived.");
  await assertGlIds(tx, entityId, draft.lines.map((l) => l.glCodeId).filter((x): x is string => x !== null));
  const itemIds = [...new Set(draft.lines.map((l) => l.itemId).filter((x): x is string => x !== null))];
  if (itemIds.length > 0 && (await tx.reimbursableItem.count({ where: { id: { in: itemIds }, entityId } })) !== itemIds.length) {
    throw new InvoicingRefusal("One of the catalog items was not found.");
  }
  const txIds = [...new Set(draft.lines.map((l) => l.costTransactionId).filter((x): x is string => x !== null))];
  if (txIds.length > 0 && (await tx.transaction.count({ where: { id: { in: txIds }, entityId, archivedAt: null } })) !== txIds.length) {
    throw new InvoicingRefusal("One of the linked cost transactions was not found.");
  }
  const receiptIds = [...new Set(draft.lines.map((l) => l.receiptId).filter((x): x is string => x !== null))];
  if (receiptIds.length > 0 && (await tx.receipt.count({ where: { id: { in: receiptIds }, entityId, archivedAt: null } })) !== receiptIds.length) {
    throw new InvoicingRefusal("One of the linked receipts was not found.");
  }
  return { clientDefaultNetDays: client.defaultNetDays ?? null };
}

function headerData(draft: ValidatedDraft, defaultNetDays: number) {
  const netDays = draft.netDays ?? defaultNetDays;
  return {
    clientId: draft.clientId,
    billingModel: draft.billingModel,
    title: draft.title,
    poNumber: draft.poNumber,
    issueDate: draft.issueDate,
    netDays,
    dueDate: draft.issueDate ? dueDateFor(draft.issueDate, netDays) : null,
    notes: draft.notes,
    internalNotes: draft.internalNotes,
    subtotalCents: draft.totals.subtotalCents,
    discountKind: draft.discount?.kind ?? null,
    discountValue: draft.discount?.value ?? null,
    discountCents: draft.totals.discountCents,
    totalCents: draft.totals.totalCents,
    includeRemitTo: draft.includeRemitTo,
    showEin: draft.showEin,
  };
}

/**
 * Creates (documentId null) or updates an invoice DRAFT with its lines. On update `expectedUpdatedAt` must match the row, otherwise
 * another tab changed it and nothing is written. The update path also edits a REOPENED invoice in place (it stays reopened; its client
 * cannot change); creating always makes a draft.
 */
export async function saveDraft(args: { entityId: string; userId: string; documentId: string | null; expectedUpdatedAt: Date | null; draft: ValidatedDraft }): Promise<{ id: string; updatedAt: Date }> {
  const { entityId, userId, documentId, expectedUpdatedAt, draft } = args;
  return db.$transaction(async (tx) => {
    const profile = await tx.invoicingProfile.findUnique({ where: { entityId }, select: { defaultNetDays: true } });
    if (!profile) throw new InvoicingRefusal("Invoicing is not set up for this business.");
    const refs = await assertDraftReferences(tx, entityId, draft);
    // Terms precedence: this invoice's own days, else the client's default, else the profile default (0 = due upon receipt).
    const data = headerData(draft, refs.clientDefaultNetDays ?? profile.defaultNetDays);
    let id: string;
    let editable: "draft" | "reopened" = "draft";
    if (documentId === null) {
      const row = await tx.billingDocument.create({ data: { entityId, kind: "invoice", status: "draft", createdById: userId, ...data }, select: { id: true } });
      id = row.id;
      await appendEvent(tx, { entityId, kind: "created", actorId: userId, documentId: id, clientId: draft.clientId, data: { lineCount: draft.lines.length, totalCents: data.totalCents } });
    } else {
      if (!expectedUpdatedAt) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
      const current = await tx.billingDocument.findFirst({
        where: { id: documentId, entityId, kind: "invoice", status: { in: ["draft", "reopened"] }, archivedAt: null },
        select: { status: true, clientId: true },
      });
      if (!current) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
      editable = current.status === "reopened" ? "reopened" : "draft";
      // A reopened invoice keeps its client: payments applied to it belong to that client, and so does its Benchtop time.
      if (editable === "reopened" && draft.clientId !== current.clientId) throw new InvoicingRefusal("The client of a reopened invoice cannot be changed.");
      const res = await tx.billingDocument.updateMany({
        where: { id: documentId, entityId, kind: "invoice", status: editable, archivedAt: null, updatedAt: expectedUpdatedAt },
        data,
      });
      if (res.count !== 1) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
      id = documentId;
      await appendEvent(tx, {
        entityId,
        kind: "edited",
        actorId: userId,
        documentId: id,
        clientId: draft.clientId,
        data: { lineCount: draft.lines.length, totalCents: data.totalCents, ...(editable === "reopened" ? { reopened: true } : {}) },
      });
    }
    await assertTimeEntriesFree(tx, entityId, id, draft.lines.flatMap((l) => l.timeEntryIds));
    await replaceDraftLines(tx, entityId, id, draft.lines, editable);
    const fresh = await tx.billingDocument.findUnique({ where: { id }, select: { updatedAt: true } });
    return { id, updatedAt: fresh?.updatedAt ?? new Date() };
  }, TX_OPTIONS);
}

export async function archiveDraft(args: { entityId: string; userId: string; documentId: string; expectedUpdatedAt: Date }): Promise<void> {
  const { entityId, userId, documentId, expectedUpdatedAt } = args;
  await db.$transaction(async (tx) => {
    const res = await tx.billingDocument.updateMany({
      where: { id: documentId, entityId, kind: "invoice", status: "draft", archivedAt: null, updatedAt: expectedUpdatedAt },
      data: { archivedAt: new Date() },
    });
    if (res.count !== 1) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
    await appendEvent(tx, { entityId, kind: "archived", actorId: userId, documentId });
  }, TX_OPTIONS);
}

/**
 * Issues a draft: allocates the next number under the profile row lock and flips the status in ONE transaction. A draft that was
 * issued or edited by someone else in the meantime updates zero rows and the whole transaction (including the counter) rolls back.
 * The caller has already re-validated the draft in strict mode and passes the date/terms it will freeze.
 */
export async function issueInvoice(args: {
  entityId: string;
  userId: string;
  documentId: string;
  expectedUpdatedAt: Date;
  issueDate: Date;
  netDays: number;
  glCodeIds: string[];
}): Promise<{ number: number; displayNumber: string }> {
  const { entityId, userId, documentId, expectedUpdatedAt, issueDate, netDays } = args;
  return db.$transaction(async (tx) => {
    await assertGlIds(tx, entityId, args.glCodeIds);
    // An archived client's draft cannot be issued (the client left the lists; only its already-issued invoices stay payable).
    const draft = await tx.billingDocument.findFirst({ where: { id: documentId, entityId, kind: "invoice", status: "draft", archivedAt: null }, select: { clientId: true } });
    if (!draft) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
    const owner = await tx.client.findFirst({ where: { id: draft.clientId, entityId }, select: { archivedAt: true } });
    if (!owner || Boolean(owner.archivedAt)) throw new InvoicingRefusal("This invoice's client is archived, so the draft cannot be issued.");
    const timeLines = await tx.billingLine.findMany({ where: { documentId }, select: { timeEntryIds: true } });
    await assertTimeEntriesFree(tx, entityId, documentId, timeLines.flatMap((l) => l.timeEntryIds ?? []));
    // The row lock on the profile serialises concurrent issues; the returned value is the number this issue takes.
    const rows = await tx.$queryRaw<{ n: number; prefix: string; pad: number }[]>`
      UPDATE "InvoicingProfile" SET "nextInvoiceNumber" = "nextInvoiceNumber" + 1
      WHERE "entityId" = ${entityId}
      RETURNING "nextInvoiceNumber" - 1 AS n, "invoicePrefix" AS prefix, "numberPad" AS pad`;
    const row = rows[0];
    if (!row) throw new InvoicingRefusal("Invoicing is not set up for this business.");
    const displayNumber = formatDisplayNumber(row.prefix, row.n, row.pad);
    const res = await tx.billingDocument.updateMany({
      where: { id: documentId, entityId, kind: "invoice", status: "draft", archivedAt: null, updatedAt: expectedUpdatedAt },
      data: { status: "issued", number: row.n, displayNumber, issuedAt: new Date(), issueDate, netDays, dueDate: dueDateFor(issueDate, netDays) },
    });
    if (res.count !== 1) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB); // rolls back the counter increment
    await appendEvent(tx, { entityId, kind: "issued", actorId: userId, documentId, data: { number: row.n } });
    return { number: row.n, displayNumber };
  }, TX_OPTIONS);
}

/**
 * Voids an issued invoice, or a REOPENED one (owner answer Q10, plan Addendum A.1.2): voiding a reopened invoice voids the version that
 * was ISSUED, so in the same transaction its latest saved version is first put back (the unsaved-to-client edits are discarded), then it
 * is voided. Refused while any payment application is active.
 */
export async function voidInvoice(args: { entityId: string; userId: string; documentId: string; reason: string }): Promise<{ fromReopened: boolean }> {
  const { entityId, userId, documentId, reason } = args;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "BillingDocument" WHERE "id" = ${documentId} FOR UPDATE`;
    const doc = await tx.billingDocument.findFirst({
      where: { id: documentId, entityId, kind: "invoice" },
      select: { status: true, clientId: true, allocations: { where: { voidedAt: null }, select: { id: true } } },
    });
    if (!doc) throw new InvoicingRefusal("That invoice was not found.");
    const ck = canVoidInvoice(doc.status, doc.allocations.length);
    if (!ck.ok) throw new InvoicingRefusal(ck.error);
    const fromReopened = doc.status === "reopened";
    let revision: number | null = null;
    if (fromReopened) {
      const latest = await latestRestorable(tx, entityId, documentId, doc.clientId);
      await applySnapshot(tx, entityId, documentId, latest.restore.header, latest.restore.lines);
      revision = latest.revision;
    }
    const res = await tx.billingDocument.updateMany({
      where: { id: documentId, entityId, status: doc.status },
      data: { status: "void", voidedAt: new Date(), voidReason: reason },
    });
    if (res.count !== 1) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
    await appendEvent(tx, { entityId, kind: "voided", actorId: userId, documentId, ...(fromReopened ? { data: { fromReopened: true, revision } } : {}) });
    return { fromReopened };
  }, TX_OPTIONS);
}

// ── Reopen and re-issue (invoice-reopen-edit) ─────────────────────────────────────

/** A stored Decimal(12,3) quantity as exact text without trailing zeros ("7.25"). */
function quantityText(q: { toFixed(dp: number): string }): string {
  const [whole, frac = ""] = q.toFixed(3).split(".");
  const trimmed = frac.replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : (whole ?? "0");
}

/**
 * Reopens an ISSUED invoice for editing (owner answers 2026-12-07), in ONE transaction under the invoice row lock: saves the issued
 * version (every line, the totals, dates, terms label and notes) as a new BillingDocumentRevision row, revokes EVERY client link of the
 * invoice (so no link can still work on a reopened invoice), then flips the status to "reopened". The number, displayNumber, issuedAt
 * and the send fields are untouched. A stale page (updatedAt changed) or a racing reopen writes nothing. Before the revisions
 * migration is applied it refuses with REOPEN_NEEDS_DB_UPDATE (the snapshot insert comes first, so nothing can be reopened without it).
 */
export async function reopenInvoice(args: {
  entityId: string;
  userId: string;
  documentId: string;
  expectedUpdatedAt: Date;
  reason: string;
  termsLabel: string;
  now: Date;
}): Promise<{ revisionId: string; revision: number; linksRevoked: number }> {
  const { entityId, userId, documentId, expectedUpdatedAt, reason, termsLabel, now } = args;
  try {
    return await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "BillingDocument" WHERE "id" = ${documentId} FOR UPDATE`;
      const doc = await tx.billingDocument.findFirst({
        where: { id: documentId, entityId, kind: "invoice", archivedAt: null },
        select: {
          status: true, clientId: true, billingModel: true, title: true, poNumber: true, issueDate: true, dueDate: true, netDays: true,
          notes: true, internalNotes: true, subtotalCents: true, discountKind: true, discountValue: true, discountCents: true, totalCents: true,
          includeRemitTo: true, showEin: true, number: true, displayNumber: true, issuedAt: true, sentAt: true, lastSentAt: true, sendCount: true,
          updatedAt: true,
          client: { select: { name: true, archivedAt: true } },
          lines: {
            select: {
              sortOrder: true, description: true, quantity: true, unit: true, unitPriceCents: true, discountKind: true, discountValue: true,
              lineTotalCents: true, glCodeId: true, taxable: true, workDate: true, itemId: true, unitCostCents: true, markupBps: true,
              costTransactionId: true, receiptId: true, timeEntryIds: true,
            },
            orderBy: { sortOrder: "asc" },
          },
          allocations: { where: { voidedAt: null }, select: { amountCents: true } },
        },
      });
      if (!doc) throw new InvoicingRefusal("That invoice was not found.");
      const ck = canReopenInvoice(doc.status);
      if (!ck.ok) throw new InvoicingRefusal(ck.error);
      if (doc.updatedAt.getTime() !== expectedUpdatedAt.getTime() || !doc.displayNumber) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
      // Its edits are saved through the draft path, which needs a live client.
      if (doc.client.archivedAt) throw new InvoicingRefusal("This invoice's client is archived, so the invoice cannot be reopened.");
      const allocatedCents = doc.allocations.reduce((s, a) => s + a.amountCents, 0);
      const max = await tx.billingDocumentRevision.aggregate({ where: { documentId }, _max: { revision: true } });
      const revision = (max._max.revision ?? 0) + 1;
      const snapshot = buildRevisionSnapshot({
        header: {
          clientId: doc.clientId,
          clientName: doc.client.name,
          billingModel: doc.billingModel,
          title: doc.title,
          poNumber: doc.poNumber,
          issueDate: doc.issueDate,
          dueDate: doc.dueDate,
          netDays: doc.netDays,
          termsLabel,
          notes: doc.notes,
          internalNotes: doc.internalNotes,
          subtotalCents: doc.subtotalCents,
          discountKind: doc.discountKind,
          discountValue: doc.discountValue,
          discountCents: doc.discountCents,
          totalCents: doc.totalCents,
          includeRemitTo: doc.includeRemitTo,
          showEin: doc.showEin,
          number: doc.number,
          displayNumber: doc.displayNumber,
          issuedAt: doc.issuedAt,
          sentAt: doc.sentAt,
          lastSentAt: doc.lastSentAt,
          sendCount: doc.sendCount,
        },
        lines: doc.lines.map((l) => ({
          sortOrder: l.sortOrder,
          description: l.description,
          quantity: quantityText(l.quantity),
          unit: l.unit,
          unitPriceCents: l.unitPriceCents,
          discountKind: l.discountKind,
          discountValue: l.discountValue,
          lineTotalCents: l.lineTotalCents,
          glCodeId: l.glCodeId,
          taxable: l.taxable,
          workDate: l.workDate,
          itemId: l.itemId,
          unitCostCents: l.unitCostCents,
          markupBps: l.markupBps,
          costTransactionId: l.costTransactionId,
          receiptId: l.receiptId,
          timeEntryIds: l.timeEntryIds,
        })),
        allocatedCents,
      });
      // 1. the frozen copy of the issued version, 2. every client link revoked, 3. the status flip (a guard test pins this order).
      const row = await tx.billingDocumentRevision.create({
        data: {
          entityId,
          documentId,
          revision,
          reason,
          snapshotVersion: snapshot.v,
          snapshot: snapshot as unknown as Prisma.InputJsonValue,
          displayNumber: doc.displayNumber,
          totalCents: doc.totalCents,
          allocatedCents,
          linksRevoked: 0,
          reopenedById: userId,
        },
        select: { id: true },
      });
      const revoked = await tx.billingAccessToken.updateMany({ where: { documentId, entityId, revokedAt: null }, data: { revokedAt: now } });
      if (revoked.count > 0) await appendEvent(tx, { entityId, kind: "link_revoked", actorId: userId, documentId, data: { count: revoked.count } });
      const res = await tx.billingDocument.updateMany({
        where: { id: documentId, entityId, kind: "invoice", status: "issued", archivedAt: null, updatedAt: expectedUpdatedAt },
        data: { status: "reopened" },
      });
      if (res.count !== 1) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB); // rolls back the revision and the revocations
      await appendEvent(tx, {
        entityId,
        kind: "reopened",
        actorId: userId,
        documentId,
        clientId: doc.clientId,
        data: { revisionId: row.id, revision, totalCents: doc.totalCents, allocatedCents, linksRevoked: revoked.count },
      });
      return { revisionId: row.id, revision, linksRevoked: revoked.count };
    }, TX_OPTIONS);
  } catch (err) {
    if (err instanceof InvoicingRefusal) throw err;
    if (isUniqueViolation(err)) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB); // two tabs reopening at once: (documentId, revision)
    if (isMissingInvoicingTable(err) || isMissingColumn(err)) throw new InvoicingRefusal(REOPEN_NEEDS_DB_UPDATE);
    throw err;
  }
}

/**
 * Re-issues a REOPENED invoice under the SAME number (owner answer 2): status back to "issued" with the (possibly edited) issue date and
 * terms; the counter, number, displayNumber and issuedAt are never touched. Refused, under the invoice row lock, when the stored total
 * is below what is already applied (no credit memos, no refunds) or the issue date is after an applied payment. One "reissued" timeline
 * row carries the old and new totals.
 */
export async function reissueInvoice(args: {
  entityId: string;
  userId: string;
  documentId: string;
  expectedUpdatedAt: Date;
  issueDate: Date;
  netDays: number;
  glCodeIds: string[];
  /** Months ("YYYY-MM") before the current New York month this re-issue changes (plan Addendum A.3; computed by the caller). */
  pastMonths?: string[];
}): Promise<{ displayNumber: string; revision: number; oldTotalCents: number; newTotalCents: number; allocatedCents: number }> {
  const { entityId, userId, documentId, expectedUpdatedAt, issueDate, netDays } = args;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "BillingDocument" WHERE "id" = ${documentId} FOR UPDATE`;
    await assertGlIds(tx, entityId, args.glCodeIds);
    const doc = await tx.billingDocument.findFirst({
      where: { id: documentId, entityId, kind: "invoice", status: "reopened", archivedAt: null },
      select: {
        totalCents: true,
        displayNumber: true,
        clientId: true,
        lines: { select: { timeEntryIds: true } },
        allocations: { where: { voidedAt: null }, select: { amountCents: true, appliedOn: true } },
      },
    });
    if (!doc || !doc.displayNumber) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
    const revisions = await tx.billingDocumentRevision.findMany({ where: { documentId, entityId }, select: { id: true, revision: true, totalCents: true } });
    const latest = revisions.reduce<(typeof revisions)[number] | null>((best, r) => (best === null || r.revision > best.revision ? r : best), null);
    if (!latest) throw new InvoicingRefusal("This invoice has no saved issued version, so it cannot be re-issued.");
    await assertTimeEntriesFree(tx, entityId, documentId, doc.lines.flatMap((l) => l.timeEntryIds ?? []));
    const allocatedCents = doc.allocations.reduce((s, a) => s + a.amountCents, 0);
    const earliest = doc.allocations.reduce<Date | null>((min, a) => (min === null || a.appliedOn.getTime() < min.getTime() ? a.appliedOn : min), null);
    const ck = canReissue({ newTotalCents: doc.totalCents, allocatedCents, issueDate, earliestActiveAppliedOn: earliest });
    if (!ck.ok) throw new InvoicingRefusal(ck.error);
    const res = await tx.billingDocument.updateMany({
      where: { id: documentId, entityId, kind: "invoice", status: "reopened", archivedAt: null, updatedAt: expectedUpdatedAt },
      data: { status: "issued", issueDate, netDays, dueDate: dueDateFor(issueDate, netDays) },
    });
    if (res.count !== 1) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
    await appendEvent(tx, {
      entityId,
      kind: "reissued",
      actorId: userId,
      documentId,
      clientId: doc.clientId,
      data: {
        revisionId: latest.id,
        revision: latest.revision,
        oldTotalCents: latest.totalCents,
        newTotalCents: doc.totalCents,
        allocatedCents,
        lineCount: doc.lines.length,
        ...(args.pastMonths && args.pastMonths.length > 0 ? { pastMonths: args.pastMonths.length, firstPastMonth: args.pastMonths[0]! } : {}),
      },
    });
    return { displayNumber: doc.displayNumber, revision: latest.revision, oldTotalCents: latest.totalCents, newTotalCents: doc.totalCents, allocatedCents };
  }, TX_OPTIONS);
}

export const ISSUED_VERSION_UNREADABLE = "The issued version of this invoice could not be read; nothing was changed.";

/** The latest saved issued version of a reopened invoice, ready to write back; refused when it is missing, unreadable or of another client. */
async function latestRestorable(tx: Tx, entityId: string, documentId: string, clientId: string): Promise<{ id: string; revision: number; restore: NonNullable<ReturnType<typeof snapshotToRestore>> }> {
  const rows = await tx.billingDocumentRevision.findMany({ where: { documentId, entityId }, select: { id: true, revision: true, snapshot: true } });
  const latest = rows.reduce<(typeof rows)[number] | null>((best, r) => (best === null || r.revision > best.revision ? r : best), null);
  const parsed = latest ? parseRevisionSnapshot(latest.snapshot) : null;
  const restore = parsed ? snapshotToRestore(parsed) : null;
  if (!latest || !restore) throw new InvoicingRefusal(ISSUED_VERSION_UNREADABLE);
  if (restore.clientId !== clientId) throw new InvoicingRefusal("The saved issued version belongs to another client; nothing was changed.");
  return { id: latest.id, revision: latest.revision, restore };
}

/**
 * Writes a saved issued version back onto a REOPENED invoice: its lines (through `replaceDraftLines`, still the single delete) and its
 * header (dates, terms, notes, discount, totals, print flags). Never the client, the number, displayNumber, issuedAt or the send fields;
 * the status is left to the caller.
 */
async function applySnapshot(tx: Tx, entityId: string, documentId: string, header: RestoreHeader, lines: RestoreLine[]): Promise<void> {
  await replaceDraftLines(tx, entityId, documentId, lines, "reopened");
  const res = await tx.billingDocument.updateMany({ where: { id: documentId, entityId, kind: "invoice", status: "reopened", archivedAt: null }, data: header });
  if (res.count !== 1) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
}

/**
 * "Discard changes" (owner answer Q6, plan Addendum A.2): puts a REOPENED invoice back exactly as its latest saved issued version and
 * returns it to "issued" under the same number. No revision row is added (it returns to a version already stored); one "restored"
 * timeline row. Client links stay revoked; Benchtop is not called (the issued version's time was never unbilled).
 */
export async function restoreIssuedVersion(args: { entityId: string; userId: string; documentId: string; expectedUpdatedAt: Date }): Promise<{ revision: number; totalCents: number }> {
  const { entityId, userId, documentId, expectedUpdatedAt } = args;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "BillingDocument" WHERE "id" = ${documentId} FOR UPDATE`;
    const doc = await tx.billingDocument.findFirst({
      where: { id: documentId, entityId, kind: "invoice", status: "reopened", archivedAt: null },
      select: { clientId: true, totalCents: true, updatedAt: true, allocations: { where: { voidedAt: null }, select: { amountCents: true, appliedOn: true } } },
    });
    if (!doc || doc.updatedAt.getTime() !== expectedUpdatedAt.getTime()) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
    const latest = await latestRestorable(tx, entityId, documentId, doc.clientId);
    const { header, lines } = latest.restore;
    await assertTimeEntriesFree(tx, entityId, documentId, lines.flatMap((l) => l.timeEntryIds));
    // Defensive: no application can be added while reopened, only removed, so this cannot normally fail.
    const allocatedCents = doc.allocations.reduce((s, a) => s + a.amountCents, 0);
    const earliest = doc.allocations.reduce<Date | null>((min, a) => (min === null || a.appliedOn.getTime() < min.getTime() ? a.appliedOn : min), null);
    if (!header.issueDate) throw new InvoicingRefusal(ISSUED_VERSION_UNREADABLE);
    const ck = canReissue({ newTotalCents: header.totalCents, allocatedCents, issueDate: header.issueDate, earliestActiveAppliedOn: earliest });
    if (!ck.ok) throw new InvoicingRefusal(ck.error);
    await applySnapshot(tx, entityId, documentId, header, lines);
    const res = await tx.billingDocument.updateMany({ where: { id: documentId, entityId, kind: "invoice", status: "reopened", archivedAt: null }, data: { status: "issued" } });
    if (res.count !== 1) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
    await appendEvent(tx, {
      entityId,
      kind: "restored",
      actorId: userId,
      documentId,
      clientId: doc.clientId,
      data: { revisionId: latest.id, revision: latest.revision, totalCents: header.totalCents, discardedTotalCents: doc.totalCents },
    });
    return { revision: latest.revision, totalCents: header.totalCents };
  }, TX_OPTIONS);
}

// ── Delivery (e-mail) ─────────────────────────────────────────────────────────────

/**
 * Records a delivered e-mail: the first send sets `sentAt`, every send sets `lastSentAt` and adds one to `sendCount`, and the
 * timeline gets an "emailed" row (recipient count and send number only; never an address). Only an issued invoice is marked.
 * `linkOnly` marks the "Email link to client" e-mail (the client's view link, no PDF attached); it counts as a send as well.
 */
export async function markInvoiceSent(args: { entityId: string; userId: string; documentId: string; recipientCount: number; at: Date; payLink?: boolean; linkOnly?: boolean }): Promise<{ sendCount: number }> {
  const { entityId, userId, documentId, recipientCount, at } = args;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "BillingDocument" WHERE "id" = ${documentId} FOR UPDATE`;
    const doc = await tx.billingDocument.findFirst({ where: { id: documentId, entityId, kind: "invoice", status: "issued" }, select: { sentAt: true, sendCount: true, clientId: true } });
    if (!doc) throw new InvoicingRefusal("Only an issued invoice can be marked as sent.");
    const sendCount = doc.sendCount + 1;
    await tx.billingDocument.updateMany({
      where: { id: documentId, entityId, kind: "invoice", status: "issued" },
      data: { sentAt: doc.sentAt ?? at, lastSentAt: at, sendCount },
    });
    await appendEvent(tx, { entityId, kind: "emailed", actorId: userId, documentId, clientId: doc.clientId, data: { recipientCount, sendNumber: sendCount, payLink: args.payLink === true, ...(args.linkOnly === true ? { linkOnly: true } : {}) } });
    return { sendCount };
  }, TX_OPTIONS);
}

/** Records a send that did not go out (a static category only), so the timeline shows the attempt. The invoice is unchanged. */
export async function recordSendFailure(args: { entityId: string; userId: string; documentId: string; category: string }): Promise<void> {
  await appendEvent(db, { entityId: args.entityId, kind: "email_failed", actorId: args.userId, documentId: args.documentId, data: { category: args.category } });
}

// ── Payments and allocations ──────────────────────────────────────────────────────

const maxDate = (a: Date, b: Date) => (a.getTime() >= b.getTime() ? a : b);

/** Locks the deposit row, checks it is a real, live, positive, non-transfer deposit of this entity and that the shared-sum rule holds. */
async function checkDeposit(tx: Tx, entityId: string, depositId: string, thisNetCents: number, excludePaymentId: string | null): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Transaction" WHERE "id" = ${depositId} FOR UPDATE`;
  const dep = await tx.transaction.findFirst({ where: { id: depositId, entityId, archivedAt: null, transferPairId: null }, select: { amount: true, pending: true } });
  if (!dep) throw new InvoicingRefusal("That bank deposit was not found (it may be archived or a transfer).");
  // Only POSTED deposits can be linked. The bank sync archives a pending row and creates the posted one under a NEW id when it
  // clears, so a link to a pending row would go stale and the posted deposit would then look like unlinked revenue (a double count).
  if (dep.pending) throw new InvoicingRefusal("That deposit is still pending at the bank. Link it after it has posted.");
  const depositCents = decimalToCents(dep.amount);
  if (depositCents <= 0) throw new InvoicingRefusal("That bank transaction is not a deposit.");
  const others = await tx.billingPayment.findMany({
    where: { depositTransactionId: depositId, status: "recorded", ...(excludePaymentId ? { id: { not: excludePaymentId } } : {}) },
    select: { amountCents: true, feeCents: true },
  });
  const otherNet = others.reduce((s, o) => s + o.amountCents - o.feeCents, 0);
  if (!depositCapacityOk(depositCents, otherNet, thisNetCents)) {
    throw new InvoicingRefusal("That deposit is already fully matched to other payments.");
  }
}

export async function recordPayment(args: { entityId: string; userId: string; payment: ValidatedPayment }): Promise<{ id: string; duplicate: boolean }> {
  const { entityId, userId, payment: p } = args;
  const dup = async () => {
    const existing = await db.billingPayment.findUnique({ where: { requestKey: p.requestKey }, select: { id: true, entityId: true } });
    if (!existing || existing.entityId !== entityId) return null;
    return { id: existing.id, duplicate: true as const };
  };
  const first = await dup();
  if (first) return first;
  try {
    const result = await db.$transaction(async (tx) => {
      const invoiceIds = p.allocations.map((a) => a.invoiceId);
      // A payment that settles an open invoice is accepted even if its client was archived later (existing archived clients must not
      // strand an unpaid invoice); the invoice checks below still require it to belong to that client and to be issued. A payment
      // that applies to no invoice still needs a live client.
      await assertClient(tx, entityId, p.clientId, { allowArchived: invoiceIds.length > 0 });
      // Lock the invoice rows in ONE deterministic order (sorted ids): two concurrent multi-invoice payments that list the same
      // invoices in opposite order then queue on the same first lock instead of deadlocking.
      const lockOrder = [...new Set(invoiceIds)].sort();
      if (lockOrder.length > 0) await tx.$queryRaw`SELECT "id" FROM "BillingDocument" WHERE "id" IN (${Prisma.join(lockOrder)}) ORDER BY "id" FOR UPDATE`;
      // Idempotency INSIDE the locked section: a second submit of the same form waits on the invoice lock, then finds the first
      // payment here instead of tripping the over-allocation check against the first one's own application.
      const again = await tx.billingPayment.findUnique({ where: { requestKey: p.requestKey }, select: { id: true, entityId: true } });
      if (again) {
        if (again.entityId !== entityId) throw new InvoicingRefusal("The form is out of date. Reload the page.");
        return { id: again.id, duplicate: true };
      }
      const invoices = invoiceIds.length
        ? await tx.billingDocument.findMany({
            where: { id: { in: invoiceIds }, entityId, kind: "invoice", clientId: p.clientId },
            select: { id: true, status: true, issueDate: true, totalCents: true, allocations: { where: { voidedAt: null }, select: { amountCents: true } } },
          })
        : [];
      if (invoices.length !== invoiceIds.length) throw new InvoicingRefusal("One of the invoices was not found for this client.");
      const byId = new Map(invoices.map((i) => [i.id, i]));
      for (const a of p.allocations) {
        const inv = byId.get(a.invoiceId)!;
        if (inv.status !== "issued") throw new InvoicingRefusal("Payments can only be applied to issued invoices (a reopened invoice takes payments again once it is re-issued).");
        const open = inv.totalCents - inv.allocations.reduce((s, x) => s + x.amountCents, 0);
        if (a.amountCents > open) throw new InvoicingRefusal("An amount applied is more than that invoice's balance.");
      }
      if (p.depositTransactionId) await checkDeposit(tx, entityId, p.depositTransactionId, p.amountCents - p.feeCents, null);
      const row = await tx.billingPayment.create({
        data: {
          entityId,
          clientId: p.clientId,
          method: p.method,
          receivedOn: p.receivedOn,
          amountCents: p.amountCents,
          feeCents: p.feeCents,
          reference: p.reference,
          notes: p.notes,
          depositTransactionId: p.depositTransactionId,
          source: "manual",
          requestKey: p.requestKey,
          createdById: userId,
        },
        select: { id: true },
      });
      for (const a of p.allocations) {
        const inv = byId.get(a.invoiceId)!;
        await tx.billingAllocation.create({
          data: {
            entityId,
            invoiceId: a.invoiceId,
            paymentId: row.id,
            amountCents: a.amountCents,
            appliedOn: maxDate(p.receivedOn, inv.issueDate ?? p.receivedOn),
            createdById: userId,
          },
        });
        await appendEvent(tx, { entityId, kind: "allocated", actorId: userId, documentId: a.invoiceId, paymentId: row.id, data: { amountCents: a.amountCents } });
      }
      await appendEvent(tx, {
        entityId,
        kind: "payment_recorded",
        actorId: userId,
        paymentId: row.id,
        clientId: p.clientId,
        data: { amountCents: p.amountCents, feeCents: p.feeCents, allocationCount: p.allocations.length, hasDeposit: p.depositTransactionId !== null },
      });
      return { id: row.id, duplicate: false };
    }, TX_OPTIONS);
    return result;
  } catch (err) {
    if (isUniqueViolation(err)) {
      const again = await dup();
      if (again) return again;
    }
    throw err;
  }
}

export async function voidPayment(args: { entityId: string; userId: string; paymentId: string; reason: string }): Promise<void> {
  const { entityId, userId, paymentId, reason } = args;
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "BillingPayment" WHERE "id" = ${paymentId} FOR UPDATE`;
    const pay = await tx.billingPayment.findFirst({
      where: { id: paymentId, entityId },
      select: { status: true, clientId: true, allocations: { where: { voidedAt: null }, select: { id: true } } },
    });
    if (!pay) throw new InvoicingRefusal("That payment was not found.");
    const ck = canVoidPayment(pay.status, pay.allocations.length);
    if (!ck.ok) throw new InvoicingRefusal(ck.error);
    const res = await tx.billingPayment.updateMany({ where: { id: paymentId, entityId, status: "recorded" }, data: { status: "void", voidedAt: new Date(), voidReason: reason } });
    if (res.count !== 1) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
    await appendEvent(tx, { entityId, kind: "payment_voided", actorId: userId, paymentId, clientId: pay.clientId });
  }, TX_OPTIONS);
}

/** Removes one application of a payment from an invoice (the allocation is voided, never deleted). */
export async function deallocate(args: { entityId: string; userId: string; allocationId: string }): Promise<void> {
  const { entityId, userId, allocationId } = args;
  await db.$transaction(async (tx) => {
    const alloc = await tx.billingAllocation.findFirst({ where: { id: allocationId, entityId, voidedAt: null }, select: { id: true, invoiceId: true, paymentId: true, amountCents: true } });
    if (!alloc) throw new InvoicingRefusal("That application was not found (it may already be removed).");
    await tx.$queryRaw`SELECT "id" FROM "BillingDocument" WHERE "id" = ${alloc.invoiceId} FOR UPDATE`;
    const res = await tx.billingAllocation.updateMany({ where: { id: allocationId, entityId, voidedAt: null }, data: { voidedAt: new Date() } });
    if (res.count !== 1) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
    await appendEvent(tx, { entityId, kind: "deallocated", actorId: userId, documentId: alloc.invoiceId, paymentId: alloc.paymentId, data: { amountCents: alloc.amountCents } });
  }, TX_OPTIONS);
}

/** Applies what is left of an existing payment to an invoice of the same client. */
export async function allocateExisting(args: { entityId: string; userId: string; paymentId: string; invoiceId: string; amountCents: number; today: Date }): Promise<void> {
  const { entityId, userId, paymentId, invoiceId, amountCents, today } = args;
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "BillingDocument" WHERE "id" = ${invoiceId} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "BillingPayment" WHERE "id" = ${paymentId} FOR UPDATE`;
    const pay = await tx.billingPayment.findFirst({
      where: { id: paymentId, entityId, status: "recorded" },
      select: { clientId: true, amountCents: true, receivedOn: true, allocations: { where: { voidedAt: null }, select: { amountCents: true } } },
    });
    if (!pay) throw new InvoicingRefusal("That payment was not found.");
    const inv = await tx.billingDocument.findFirst({
      where: { id: invoiceId, entityId, kind: "invoice", status: "issued", clientId: pay.clientId },
      select: { issueDate: true, totalCents: true, allocations: { where: { voidedAt: null }, select: { amountCents: true } } },
    });
    if (!inv) throw new InvoicingRefusal("That invoice was not found for this payment's client, or it is not issued (a reopened invoice takes payments again once it is re-issued).");
    const remainder = pay.amountCents - pay.allocations.reduce((s, x) => s + x.amountCents, 0);
    const open = inv.totalCents - inv.allocations.reduce((s, x) => s + x.amountCents, 0);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new InvoicingRefusal("The amount applied must be greater than zero.");
    if (amountCents > open) throw new InvoicingRefusal("That is more than the invoice balance.");
    if (amountCents > remainder) throw new InvoicingRefusal("That is more than what is left of this payment.");
    await tx.billingAllocation.create({
      data: { entityId, invoiceId, paymentId, amountCents, appliedOn: maxDate(maxDate(today, pay.receivedOn), inv.issueDate ?? today), createdById: userId },
    });
    await appendEvent(tx, { entityId, kind: "allocated", actorId: userId, documentId: invoiceId, paymentId, data: { amountCents } });
  }, TX_OPTIONS);
}

export async function linkDeposit(args: { entityId: string; userId: string; paymentId: string; depositTransactionId: string }): Promise<void> {
  const { entityId, userId, paymentId, depositTransactionId } = args;
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "BillingPayment" WHERE "id" = ${paymentId} FOR UPDATE`;
    const pay = await tx.billingPayment.findFirst({ where: { id: paymentId, entityId, status: "recorded" }, select: { amountCents: true, feeCents: true, depositTransactionId: true, source: true } });
    if (!pay) throw new InvoicingRefusal("That payment was not found.");
    if (pay.depositTransactionId) throw new InvoicingRefusal("This payment already has a bank deposit linked. Unlink it first.");
    // A Stripe payment (Phase 2) links only once its fee is known. Only such a payment's own row is read for that column, so a manual
    // payment never touches it (the Phase-1 path works on a database without the Phase-2 migration).
    if (pay.source === "stripe") await assertStripeFeeKnown(tx, paymentId);
    await checkDeposit(tx, entityId, depositTransactionId, pay.amountCents - pay.feeCents, paymentId);
    const res = await tx.billingPayment.updateMany({ where: { id: paymentId, entityId, status: "recorded", depositTransactionId: null }, data: { depositTransactionId } });
    if (res.count !== 1) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
    await appendEvent(tx, { entityId, kind: "deposit_linked", actorId: userId, paymentId });
  }, TX_OPTIONS);
}

export async function unlinkDeposit(args: { entityId: string; userId: string; paymentId: string }): Promise<void> {
  const { entityId, userId, paymentId } = args;
  await db.$transaction(async (tx) => {
    const res = await tx.billingPayment.updateMany({ where: { id: paymentId, entityId, status: "recorded", depositTransactionId: { not: null } }, data: { depositTransactionId: null } });
    if (res.count !== 1) throw new InvoicingRefusal("That payment has no linked deposit.");
    await appendEvent(tx, { entityId, kind: "deposit_unlinked", actorId: userId, paymentId });
  }, TX_OPTIONS);
}

// ── Phase 2: online-payment settings ──────────────────────────────────────────────
// (ek-consulting-stripe-pay-link; migration 20261023000000_invoicing_stripe). The Phase-2 columns are written ONLY here and read only by
// lib/invoicing/pay-build.ts, so the Phase-1 functions above keep working on a database without that migration.

export async function updatePaySettings(entityId: string, patch: { stripePayEnabled?: boolean; publicTokenTtlDays?: number }): Promise<void> {
  const res = await db.invoicingProfile.updateMany({ where: { entityId }, data: patch });
  if (res.count !== 1) throw new InvoicingRefusal("Invoicing is not set up for this business.");
}

// ── Phase 2: client view links ────────────────────────────────────────────────────
// Only the sha256 hash of a token is ever passed here (never the raw token). Tokens are revoked, never deleted.

export const LINK_SEND_IN_PROGRESS = "This send is already in progress or done. Reload the page.";
export const LINK_CREATE_DUPLICATE = "This link was already created. Reload the page.";
export const LINK_CAP_REACHED = "This invoice already has the most client links allowed. Revoke old links first.";

export async function mintAccessToken(args: {
  entityId: string;
  documentId: string;
  tokenHash: string;
  mintKey: string;
  purpose: "email" | "manual";
  expiresAt: Date;
  createdById: string | null;
  now: Date;
  maxLive: number;
  /** "Replace link": revoke every live link of the invoice first, in the same transaction. */
  revokeExisting?: boolean;
}): Promise<{ tokenId: string; revokedCount: number }> {
  const { entityId, documentId, now } = args;
  const duplicate = args.purpose === "email" ? LINK_SEND_IN_PROGRESS : LINK_CREATE_DUPLICATE;
  try {
    return await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "BillingDocument" WHERE "id" = ${documentId} FOR UPDATE`;
      const doc = await tx.billingDocument.findFirst({ where: { id: documentId, entityId, kind: "invoice", status: "issued", archivedAt: null }, select: { clientId: true } });
      if (!doc) throw new InvoicingRefusal("Only an issued invoice can have a client link.");
      const again = await tx.billingAccessToken.findUnique({ where: { mintKey: args.mintKey }, select: { id: true } });
      if (again) throw new InvoicingRefusal(duplicate);
      let revokedCount = 0;
      if (args.revokeExisting) {
        revokedCount = (await tx.billingAccessToken.updateMany({ where: { documentId, entityId, revokedAt: null }, data: { revokedAt: now } })).count;
        if (revokedCount > 0) await appendEvent(tx, { entityId, kind: "link_revoked", actorId: args.createdById, documentId, data: { count: revokedCount } });
      }
      const live = await tx.billingAccessToken.count({ where: { documentId, entityId, revokedAt: null, expiresAt: { gt: now } } });
      if (live >= args.maxLive) throw new InvoicingRefusal(LINK_CAP_REACHED);
      const row = await tx.billingAccessToken.create({
        data: { entityId, documentId, tokenHash: args.tokenHash, mintKey: args.mintKey, purpose: args.purpose, expiresAt: args.expiresAt, createdById: args.createdById },
        select: { id: true },
      });
      await appendEvent(tx, { entityId, kind: "link_created", actorId: args.createdById, documentId, data: { tokenId: row.id, purpose: args.purpose } });
      return { tokenId: row.id, revokedCount };
    }, TX_OPTIONS);
  } catch (err) {
    if (isUniqueViolation(err)) throw new InvoicingRefusal(duplicate);
    throw err;
  }
}

/** Revokes every live link of an invoice ("Revoke all links"). Returns how many were revoked. */
export async function revokeAccessTokens(args: { entityId: string; documentId: string; userId: string | null; now: Date }): Promise<number> {
  const { entityId, documentId, now } = args;
  return db.$transaction(async (tx) => {
    const res = await tx.billingAccessToken.updateMany({ where: { documentId, entityId, revokedAt: null }, data: { revokedAt: now } });
    if (res.count > 0) await appendEvent(tx, { entityId, kind: "link_revoked", actorId: args.userId, documentId, data: { count: res.count } });
    return res.count;
  }, TX_OPTIONS);
}

/** Revokes ONE link (e.g. the link minted for an e-mail the provider did not deliver). */
export async function revokeAccessTokenById(args: { entityId: string; tokenId: string; userId: string | null; now: Date }): Promise<void> {
  const { entityId, tokenId, now } = args;
  await db.$transaction(async (tx) => {
    const row = await tx.billingAccessToken.findFirst({ where: { id: tokenId, entityId }, select: { documentId: true } });
    if (!row) return;
    const res = await tx.billingAccessToken.updateMany({ where: { id: tokenId, entityId, revokedAt: null }, data: { revokedAt: now } });
    if (res.count > 0) await appendEvent(tx, { entityId, kind: "link_revoked", actorId: args.userId, documentId: row.documentId, data: { count: res.count } });
  }, TX_OPTIONS);
}

/** Counts a client's view of a link (called from the client's page after mount). The timeline gets a row on the FIRST view only. */
export async function markTokenViewed(args: { tokenId: string; now: Date }): Promise<void> {
  const { tokenId, now } = args;
  try {
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "BillingAccessToken" WHERE "id" = ${tokenId} FOR UPDATE`;
      const row = await tx.billingAccessToken.findFirst({ where: { id: tokenId }, select: { entityId: true, documentId: true, firstViewedAt: true } });
      if (!row) return;
      await tx.billingAccessToken.updateMany({ where: { id: tokenId }, data: { firstViewedAt: row.firstViewedAt ?? now, lastViewedAt: now, viewCount: { increment: 1 } } });
      if (row.firstViewedAt === null) {
        await appendEvent(tx, { entityId: row.entityId, kind: "link_viewed", actorId: null, documentId: row.documentId, eventKey: `link-viewed:${tokenId}`, data: { tokenId } });
      }
    }, TX_OPTIONS);
  } catch (err) {
    if (isUniqueViolation(err)) return; // a racing first view already wrote the timeline row
    throw err;
  }
}

/** One "Online payment started" row per invoice, balance and 10-minute bucket (a duplicate key is swallowed). */
export async function recordCheckoutStarted(args: { entityId: string; documentId: string; eventKey: string; amountCents: number }): Promise<void> {
  try {
    await appendEvent(db, { entityId: args.entityId, kind: "checkout_started", actorId: null, documentId: args.documentId, eventKey: args.eventKey, data: { amountCents: args.amountCents } });
  } catch (err) {
    if (isUniqueViolation(err)) return;
    throw err;
  }
}

// ── Phase 2: the Stripe webhook ───────────────────────────────────────────────────
// Every decided event is ONE StripeEvent row (its primary key is the Stripe event id: a replay hits the unique key and changes nothing),
// written in the same transaction as the payment it records. StripeEvent is insert-only. A Stripe payment is an ordinary BillingPayment
// (source "stripe") with ordinary allocations, so the derived ledger, A/R and the cash view need no change.

export interface StripeEventMeta {
  eventId: string;
  type: string;
  livemode: boolean;
}

export type StripeApplyResult = { status: "applied"; outcome: string; paymentId: string | null } | { status: "already_processed" };

async function stripeEventExists(eventId: string): Promise<boolean> {
  return (await db.stripeEvent.findUnique({ where: { id: eventId }, select: { id: true } })) !== null;
}

/** Stores a decided event that writes nothing else (awaiting ACH, unmatched, unsupported format). */
export async function recordStripeEventOnly(meta: StripeEventMeta, outcome: string, refs: { entityId?: string | null; documentId?: string | null; paymentId?: string | null } = {}): Promise<StripeApplyResult> {
  try {
    await db.stripeEvent.create({
      data: { id: meta.eventId, type: meta.type, livemode: meta.livemode, outcome, entityId: refs.entityId ?? null, documentId: refs.documentId ?? null, paymentId: refs.paymentId ?? null },
    });
    return { status: "applied", outcome, paymentId: null };
  } catch (err) {
    if (isUniqueViolation(err)) return { status: "already_processed" };
    throw err;
  }
}

/**
 * A bank (ACH) Checkout Session completed "unpaid" (awaiting the async result): stores the StripeEvent row AND a "bank_payment_pending"
 * timeline row in ONE transaction (stripe-ach-pending-hide-pay). While that row is open, "Pay online" is hidden for the invoice
 * (lib/invoicing/stripe/bank-pending.ts). A replay hits the StripeEvent primary key (or the event key) and changes nothing. A
 * PaymentIntent id that the timeline cannot store is omitted (the row can then only be closed by the owner's release).
 */
export async function recordStripeAchPending(meta: StripeEventMeta, p: { entityId: string; documentId: string; amountCents: number; paymentIntentId: string }): Promise<StripeApplyResult> {
  const paymentIntentId = safeStripeIdOrNull(p.paymentIntentId);
  try {
    await db.$transaction(async (tx) => {
      await tx.stripeEvent.create({ data: { id: meta.eventId, type: meta.type, livemode: meta.livemode, outcome: "awaiting_async", entityId: p.entityId, documentId: p.documentId, paymentId: null } });
      await appendEvent(tx, {
        entityId: p.entityId,
        kind: "bank_payment_pending",
        actorId: null,
        documentId: p.documentId,
        eventKey: `stripe:${meta.eventId}:bank_pending`,
        data: { amountCents: p.amountCents, ...(paymentIntentId ? { paymentIntentId } : {}), livemode: meta.livemode },
      });
    }, TX_OPTIONS);
    return { status: "applied", outcome: "awaiting_async", paymentId: null };
  } catch (err) {
    if (isUniqueViolation(err)) return { status: "already_processed" };
    throw err;
  }
}

export interface StripePaymentWrite {
  entityId: string;
  invoiceId: string;
  amountCents: number;
  paymentIntentId: string;
  sessionId: string;
  receivedOn: Date;
  method: "card" | "ach";
  /** The Stripe fee in cents, or null when it could not be read (stored as stripeFeeStatus "unknown", fee 0 until fetched). */
  feeCents: number | null;
  chargeId: string | null;
}

/**
 * Records a paid Checkout Session as ONE payment, exactly once per PaymentIntent, in one transaction: lock the invoice row, check that
 * no payment carries this PaymentIntent (else "duplicate_payment"), read the CURRENT balance, insert the StripeEvent row, then the
 * payment, then the application of min(amount, balance). Any remainder stays unapplied (a deposit on account) with a flag; a void /
 * not-issued invoice keeps the whole amount unapplied with a flag. Nothing is adjusted silently.
 */
export async function applyStripePayment(meta: StripeEventMeta, p: StripePaymentWrite): Promise<StripeApplyResult> {
  const run = () =>
    db.$transaction(async (tx): Promise<StripeApplyResult> => {
      await tx.$queryRaw`SELECT "id" FROM "BillingDocument" WHERE "id" = ${p.invoiceId} FOR UPDATE`;
      const existing = await tx.billingPayment.findUnique({ where: { stripePaymentIntentId: p.paymentIntentId }, select: { id: true } });
      if (existing) {
        await tx.stripeEvent.create({ data: { id: meta.eventId, type: meta.type, livemode: meta.livemode, outcome: "duplicate_payment", entityId: p.entityId, documentId: p.invoiceId, paymentId: existing.id } });
        return { status: "applied", outcome: "duplicate_payment", paymentId: existing.id };
      }
      const inv = await tx.billingDocument.findFirst({
        where: { id: p.invoiceId, entityId: p.entityId, kind: "invoice" },
        select: { status: true, issueDate: true, totalCents: true, clientId: true, allocations: { where: { voidedAt: null }, select: { amountCents: true } } },
      });
      if (!inv) {
        await tx.stripeEvent.create({ data: { id: meta.eventId, type: meta.type, livemode: meta.livemode, outcome: "unmatched_invoice", entityId: null, documentId: null, paymentId: null } });
        return { status: "applied", outcome: "unmatched_invoice", paymentId: null };
      }
      const balance = inv.status === "issued" ? inv.totalCents - inv.allocations.reduce((s, a) => s + a.amountCents, 0) : 0;
      const split = splitStripeAmount(p.amountCents, inv.status, balance);
      const outcome = split.flag ? "recorded_with_flag" : "recorded";
      const feeKnown = p.feeCents !== null && Number.isSafeInteger(p.feeCents) && p.feeCents >= 0 && p.feeCents <= p.amountCents;
      const feeCents = feeKnown ? (p.feeCents as number) : 0;
      const paymentId = randomUUID();
      // The event row first: a replay of the same Stripe event fails here on the primary key and the whole transaction is rolled back.
      await tx.stripeEvent.create({ data: { id: meta.eventId, type: meta.type, livemode: meta.livemode, outcome, entityId: p.entityId, documentId: p.invoiceId, paymentId } });
      await tx.billingPayment.create({
        data: {
          id: paymentId,
          entityId: p.entityId,
          clientId: inv.clientId,
          method: p.method,
          receivedOn: p.receivedOn,
          amountCents: p.amountCents,
          feeCents,
          reference: null,
          notes: null,
          depositTransactionId: null,
          source: "stripe",
          requestKey: null,
          createdById: null,
          stripePaymentIntentId: p.paymentIntentId,
          stripeChargeId: p.chargeId,
          stripeCheckoutSessionId: p.sessionId,
          stripeFeeStatus: feeKnown ? "known" : "unknown",
        },
        select: { id: true },
      });
      if (split.allocateCents > 0) {
        await tx.billingAllocation.create({
          data: { entityId: p.entityId, invoiceId: p.invoiceId, paymentId, amountCents: split.allocateCents, appliedOn: maxDate(p.receivedOn, inv.issueDate ?? p.receivedOn), createdById: null },
        });
        await appendEvent(tx, { entityId: p.entityId, kind: "allocated", actorId: null, documentId: p.invoiceId, paymentId, data: { amountCents: split.allocateCents } });
      }
      await appendEvent(tx, {
        entityId: p.entityId,
        kind: "payment_recorded",
        actorId: null,
        paymentId,
        clientId: inv.clientId,
        data: { amountCents: p.amountCents, feeCents, allocationCount: split.allocateCents > 0 ? 1 : 0, hasDeposit: false, source: "stripe", feeKnown },
      });
      if (split.flag) {
        await appendEvent(tx, {
          entityId: p.entityId,
          kind: "stripe_flag",
          actorId: null,
          documentId: p.invoiceId,
          paymentId,
          eventKey: `stripe:${meta.eventId}:${split.flag}`,
          data: { reason: split.flag, amountCents: split.remainderCents },
        });
      }
      return { status: "applied", outcome, paymentId };
    }, TX_OPTIONS);
  try {
    return await run();
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    if (await stripeEventExists(meta.eventId)) return { status: "already_processed" };
    // The PaymentIntent's unique index is the backstop for a race the pre-check did not see: run once more, which then finds the
    // other event's payment and stores this event as "duplicate_payment".
    try {
      return await run();
    } catch (again) {
      if (isUniqueViolation(again) && (await stripeEventExists(meta.eventId))) return { status: "already_processed" };
      throw again;
    }
  }
}

/** Stores a flagged event (ACH failure, refund, dispute) and one `stripe_flag` timeline row per invoice it concerns. Reverses nothing. */
export async function applyStripeFlag(
  meta: StripeEventMeta,
  f: { entityId: string; reason: StripeFlagReason; documentIds: string[]; paymentId: string | null; amountCents: number | null; paymentIntentId?: string | null }
): Promise<StripeApplyResult> {
  // A failed bank payment carries its PaymentIntent (it closes that payment's "processing" row); refunds and disputes keep exactly
  // { reason, amountCents }. An id the timeline cannot store is omitted rather than losing the flag.
  const paymentIntentId = f.paymentIntentId ? safeStripeIdOrNull(f.paymentIntentId) : null;
  try {
    await db.$transaction(async (tx) => {
      await tx.stripeEvent.create({ data: { id: meta.eventId, type: meta.type, livemode: meta.livemode, outcome: "flagged", entityId: f.entityId, documentId: f.documentIds[0] ?? null, paymentId: f.paymentId } });
      const targets: (string | null)[] = f.documentIds.length > 0 ? f.documentIds : [null];
      for (const documentId of targets) {
        await appendEvent(tx, {
          entityId: f.entityId,
          kind: "stripe_flag",
          actorId: null,
          documentId,
          paymentId: f.paymentId,
          eventKey: `stripe:${meta.eventId}:${f.reason}:${documentId ?? "none"}`,
          data: { reason: f.reason, amountCents: f.amountCents, ...(paymentIntentId ? { paymentIntentId } : {}) },
        });
      }
    }, TX_OPTIONS);
    return { status: "applied", outcome: "flagged", paymentId: f.paymentId };
  } catch (err) {
    if (isUniqueViolation(err)) return { status: "already_processed" };
    throw err;
  }
}

/** The owner marks a flag reviewed (idempotent: a second review of the same flag changes nothing). */
export async function markStripeFlagReviewed(args: { entityId: string; userId: string; flagEventId: string }): Promise<void> {
  const { entityId, userId, flagEventId } = args;
  try {
    await db.$transaction(async (tx) => {
      const flag = await tx.billingEvent.findFirst({ where: { id: flagEventId, entityId, kind: "stripe_flag" }, select: { documentId: true, paymentId: true } });
      if (!flag) throw new InvoicingRefusal("That flag was not found.");
      await appendEvent(tx, { entityId, kind: "stripe_flag_reviewed", actorId: userId, documentId: flag.documentId, paymentId: flag.paymentId, eventKey: `flag-reviewed:${flagEventId}`, data: { flagEventId } });
    }, TX_OPTIONS);
  } catch (err) {
    if (isUniqueViolation(err)) return;
    throw err;
  }
}

/**
 * The owner's "Stop waiting for this payment" on a processing bank payment (idempotent: a second release changes nothing). It reverses
 * nothing and writes no money row: it only closes the "bank_payment_pending" row, so "Pay online" can be offered again. If the payment
 * still succeeds later it is recorded as usual by the webhook.
 */
export async function releaseBankPending(args: { entityId: string; userId: string; pendingEventId: string }): Promise<void> {
  const { entityId, userId, pendingEventId } = args;
  try {
    await db.$transaction(async (tx) => {
      const row = await tx.billingEvent.findFirst({ where: { id: pendingEventId, entityId, kind: "bank_payment_pending" }, select: { documentId: true } });
      if (!row) throw new InvoicingRefusal("That bank payment was not found.");
      await appendEvent(tx, { entityId, kind: "bank_payment_released", actorId: userId, documentId: row.documentId, eventKey: `bank-released:${pendingEventId}`, data: { pendingEventId } });
    }, TX_OPTIONS);
  } catch (err) {
    if (isUniqueViolation(err)) return;
    throw err;
  }
}

/**
 * Sets the Stripe fee of a Stripe payment whose fee was not known. The ONLY update ever made to an amount-like column of a recorded
 * payment: it goes from "unknown" to "known" once, and is refused once a bank deposit is linked (the deposit sum rule was checked with
 * the old net).
 */
export async function refreshStripeFee(args: { entityId: string; userId: string; paymentId: string; feeCents: number }): Promise<void> {
  const { entityId, userId, paymentId, feeCents } = args;
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "BillingPayment" WHERE "id" = ${paymentId} FOR UPDATE`;
    const pay = await tx.billingPayment.findFirst({ where: { id: paymentId, entityId, source: "stripe" }, select: { amountCents: true, clientId: true } });
    if (!pay) throw new InvoicingRefusal("That online payment was not found.");
    if (!Number.isSafeInteger(feeCents) || feeCents < 0 || feeCents > pay.amountCents) throw new InvoicingRefusal("Stripe returned a fee that cannot be right for this payment. Nothing was changed.");
    const res = await tx.billingPayment.updateMany({
      where: { id: paymentId, entityId, source: "stripe", stripeFeeStatus: "unknown", depositTransactionId: null, status: "recorded" },
      data: { feeCents, stripeFeeStatus: "known" },
    });
    if (res.count !== 1) throw new InvoicingRefusal("The fee of this payment is already known, or a bank deposit is already linked to it.");
    await appendEvent(tx, { entityId, kind: "fee_recorded", actorId: userId, paymentId, clientId: pay.clientId, data: { feeCents } });
  }, TX_OPTIONS);
}

/** Refuses a Stripe payment whose fee is not known yet (linking it would overstate the net against the deposit). */
async function assertStripeFeeKnown(tx: Tx, paymentId: string): Promise<void> {
  const row = await tx.billingPayment.findFirst({ where: { id: paymentId }, select: { stripeFeeStatus: true } });
  if (!row || row.stripeFeeStatus !== "known") throw new InvoicingRefusal(STRIPE_FEE_UNKNOWN);
}

export const STRIPE_FEE_UNKNOWN = "Fetch the Stripe fee first: until it is known, the amount that reached the bank is not known.";

/**
 * Links ONE bank deposit (a Stripe payout, paid out net of fees) to SEVERAL payments in one transaction (task 2.6): every payment must be
 * this entity's, recorded, not linked yet, and (for a Stripe payment) have a known fee; the sum of their nets plus whatever is already
 * linked to the deposit may not exceed the deposit. One "deposit_linked" row per payment. The deposit itself is never changed.
 */
export async function linkDepositToPayments(args: { entityId: string; userId: string; depositTransactionId: string; paymentIds: string[] }): Promise<void> {
  const { entityId, userId, depositTransactionId } = args;
  const ids = [...new Set(args.paymentIds)].sort();
  if (ids.length === 0) throw new InvoicingRefusal("Choose at least one payment.");
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "BillingPayment" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
    const pays = await tx.billingPayment.findMany({ where: { id: { in: ids }, entityId }, select: { id: true, status: true, depositTransactionId: true, amountCents: true, feeCents: true, source: true } });
    if (pays.length !== ids.length) throw new InvoicingRefusal("One of the payments was not found.");
    for (const p of pays) {
      if (p.status !== "recorded") throw new InvoicingRefusal("A voided payment cannot be linked to a deposit.");
      if (p.depositTransactionId) throw new InvoicingRefusal("One of the payments already has a bank deposit linked. Unlink it first.");
      if (p.source === "stripe") await assertStripeFeeKnown(tx, p.id);
    }
    const net = pays.reduce((s, p) => s + p.amountCents - p.feeCents, 0);
    await checkDeposit(tx, entityId, depositTransactionId, net, null);
    const res = await tx.billingPayment.updateMany({ where: { id: { in: ids }, entityId, status: "recorded", depositTransactionId: null }, data: { depositTransactionId } });
    if (res.count !== ids.length) throw new InvoicingRefusal(CHANGED_IN_OTHER_TAB);
    for (const p of pays) await appendEvent(tx, { entityId, kind: "deposit_linked", actorId: userId, paymentId: p.id, data: { batchSize: ids.length } });
  }, TX_OPTIONS);
}

// ── Benchtop time import ─────────────────────────────────────────────────────────

/** Stores (or with null, removes) the owner's Benchtop connection key, already encrypted by tin-store.ts. */
export async function setBenchtopKeyEncrypted(entityId: string, encrypted: string | null, last4: string | null): Promise<void> {
  const res = await db.invoicingProfile.updateMany({ where: { entityId }, data: { benchtopKeyEncrypted: encrypted, benchtopKeyLast4: last4 } });
  if (res.count !== 1) throw new InvoicingRefusal("Invoicing is not set up for this business.");
}

/** Links a client to its Benchtop client (null unlinks) and sets its default hourly rate for imported time (null clears it). */
export async function setClientBenchtop(entityId: string, clientId: string, data: { benchtopClientId: string | null; hourlyRateCents: number | null }): Promise<void> {
  const res = await db.client.updateMany({ where: { id: clientId, entityId, archivedAt: null }, data });
  if (res.count !== 1) throw new InvoicingRefusal("That client was not found.");
}

/** Records on the invoice's timeline whether its Benchtop time was marked billed / unbilled (counts only). */
export async function recordTimeSync(args: {
  entityId: string;
  userId: string;
  documentId: string;
  kind: "time_billed" | "time_bill_failed" | "time_unbilled" | "time_unbill_failed";
  data: Record<string, number>;
}): Promise<void> {
  await appendEvent(db, { entityId: args.entityId, kind: args.kind, actorId: args.userId, documentId: args.documentId, data: args.data });
}
