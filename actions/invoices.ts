"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { audit, sessionUser, todayNY, type ActionError } from "@/lib/invoicing/action-kit";
import { detailToDraftInput } from "@/lib/invoicing/draft-input";
import { loadClient } from "@/lib/invoicing/clients-build";
import { buildInvoiceEmail, emailPreflight, invoiceRecipients, isSendableAddress, SEND_FAILURE_MESSAGES, type SendFailureCategory } from "@/lib/invoicing/email";
import { formatCents } from "@/lib/invoicing/money";
import { loadInvoicePdfSource } from "@/lib/invoicing/pdf-build";
import { renderInvoicePdf } from "@/lib/invoicing/pdf/render";
import { sendEmail } from "@/lib/resend";
import { emailFailureCode } from "@/lib/email-failure";
import { MAX_LIVE_LINKS_PER_INVOICE, MAX_REOPEN_REASON, MAX_SHORT } from "@/lib/invoicing/constants";
import { loadInvoiceDetail } from "@/lib/invoicing/documents-build";
import { CHANGED_IN_OTHER_TAB, InvoicingRefusal, userMessageFor } from "@/lib/invoicing/errors";
import { requireInvoicingEntity, requireInvoicingOwner } from "@/lib/invoicing/gate-build";
import * as store from "@/lib/invoicing/store";
import { invoiceLinkUrl, mintInvoiceToken, tokenExpiry } from "@/lib/invoicing/access-token";
import { loadBankPendingFor, loadPaySettings, type PaySettings } from "@/lib/invoicing/pay-build";
import { payOnlineEligibility } from "@/lib/invoicing/stripe/eligibility";
import { payEnvironment } from "@/lib/invoicing/stripe/pay-env";
import { cleanText, parseCalendarDate, toIsoDate, validateDraft, type DraftInput } from "@/lib/invoicing/validate";
import { documentTimeEntryIds } from "@/lib/invoicing/benchtop/time-lines";
import { syncInvoiceTime } from "@/lib/invoicing/benchtop/sync";
import { loadInvoiceRevisions } from "@/lib/invoicing/revisions-build";
import { pastMonthChanges, pastMonthNotice, removedTimeEntryIds, revisionTimeEntryIds, snapshotLedgerDoc } from "@/lib/invoicing/revision";
import type { LedgerDoc } from "@/lib/invoicing/ledger";
import { notifyInvoicePastMonthChange } from "@/lib/notifications";
import { canReopenInvoice } from "@/lib/invoicing/state";

// Invoice drafts, issue, void, duplicate (plan task 1.7) and e-mail delivery (task 1.10: an invoice is e-mailed ONLY when the owner
// clicks Send / Resend or "Save as final and send"; nothing sends on issue, on a schedule or from a cron). Every export starts with `await requireAuth();` (a test pins it), then
// resolves the entity through the gate and the owner rule. EVERY export here is owner-only (fail closed; owner decision 2026-10-16:
// Eva, and any other signed-in non-owner, has read-only access to invoicing; a guard test pins the owner gate on every mutating export).
//
// Totals: the browser shows live totals from lib/invoicing/money.ts, but nothing the browser computed is trusted. Every save
// recomputes with the same module; issuing re-validates the stored draft in strict mode and refuses if the recomputed totals differ
// from the stored ones. The number is taken and the status flipped in ONE transaction (lib/invoicing/store.ts#issueInvoice).
// Issued and void documents are not edited in place. An ISSUED invoice can be reopened (`reopenInvoice`, owner request 2026-12-07: a
// dispute or a negotiated lower amount): its issued version is saved to BillingDocumentRevision and every client link is revoked in the
// same transaction, it is then edited through `saveDraft` like a draft (status "reopened": not payable, not sendable, not linkable, not
// archivable; it CAN be voided, owner answer Q10) and re-issued under the SAME number (`reissueInvoice`; never below what is already
// applied). Void is final.

async function requireAuth(): Promise<{ id: string; name: string | null }> {
  return sessionUser();
}

const slugSchema = z.string().min(1).max(60);
const line = z.object({
  description: z.string().max(1000),
  quantity: z.string().max(20),
  unit: z.string().max(40).nullish(),
  unitPrice: z.string().max(20),
  discountKind: z.string().max(10).nullish(),
  discountValue: z.string().max(20).nullish(),
  glCodeId: z.string().max(40).nullish(),
  taxable: z.boolean().optional(),
  workDate: z.string().max(10).nullish(),
  itemId: z.string().max(40).nullish(),
  unitCostCents: z.number().int().nullish(),
  markupBps: z.number().int().nullish(),
  costTransactionId: z.string().max(40).nullish(),
  receiptId: z.string().max(40).nullish(),
  // Benchtop time entry ids the line bills (imported in the editor). Without this key zod strips them and the ids were never saved
  // (found in invoice-reopen-edit); validateDraft checks the shape (uuids) and the per-line / per-invoice caps.
  timeEntryIds: z.array(z.string().max(40)).max(500).nullish(),
});
const draftSchema = z.object({
  clientId: z.string().max(40),
  billingModel: z.string().max(20).optional(),
  title: z.string().max(300).nullish(),
  poNumber: z.string().max(200).nullish(),
  issueDate: z.string().max(10).nullish(),
  netDays: z.union([z.number().int(), z.string().max(4)]).nullish(),
  notes: z.string().max(4000).nullish(),
  internalNotes: z.string().max(4000).nullish(),
  discountKind: z.string().max(10).nullish(),
  discountValue: z.string().max(20).nullish(),
  includeRemitTo: z.boolean().optional(),
  showEin: z.boolean().optional(),
  lines: z.array(line).max(300),
});
const saveSchema = z.object({
  slug: slugSchema,
  documentId: z.string().uuid().nullable(),
  expectedUpdatedAt: z.string().max(40).nullable(),
  draft: draftSchema,
});
export type SaveDraftInput = z.input<typeof saveSchema>;

function pages(slug: string, id?: string) {
  revalidatePath(`/business/${slug}/invoices`);
  if (id) revalidatePath(`/business/${slug}/invoices/${id}`);
  revalidatePath(`/business/${slug}/clients`);
}

function parseStamp(raw: string | null): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Creates or updates an invoice DRAFT (owner only). Incomplete drafts are fine; issuing re-validates strictly. */
export async function saveDraft(input: SaveDraftInput): Promise<{ success: true; id: string; updatedAt: string } | ActionError> {
  const user = await requireAuth();
  const parsed = saveSchema.safeParse(input);
  if (!parsed.success) return { error: "Some of the invoice details are invalid." };
  const { slug, documentId, expectedUpdatedAt, draft } = parsed.data;
  try {
    const { entity, profile } = await requireInvoicingEntity(slug);
    await requireInvoicingOwner(user.id, entity.name);
    const goLive = parseCalendarDate(profile.goLiveOn);
    if (!goLive) return { error: "The invoicing start date is missing. Open settings." };
    const checked = validateDraft(draft as DraftInput, { today: todayNY(), goLiveOn: goLive, forIssue: false });
    if (!checked.ok) return { error: checked.error };
    const stamp = parseStamp(expectedUpdatedAt);
    if (documentId !== null && !stamp) return { error: CHANGED_IN_OTHER_TAB };
    const saved = await store.saveDraft({ entityId: entity.id, userId: user.id, documentId, expectedUpdatedAt: stamp, draft: checked.value });
    await audit(user.id, documentId ? "invoicing_draft_edit" : "invoicing_draft_create", { entityId: entity.id, documentId: saved.id, lineCount: checked.value.lines.length });
    pages(slug, saved.id);
    return { success: true, id: saved.id, updatedAt: saved.updatedAt.toISOString() };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

const issueSchema = z.object({ slug: slugSchema, documentId: z.string().uuid(), expectedUpdatedAt: z.string().max(40) });

/**
 * Issues a draft (owner only): re-validates it strictly from what is STORED, checks the stored totals still equal the recomputed ones,
 * then takes the next number and flips the status in one transaction. Two tabs issuing the same draft: one wins, the other is told
 * it changed. Issuing needs the setup to be complete (account map and business address).
 */
export async function issueInvoice(input: z.input<typeof issueSchema>): Promise<{ success: true; displayNumber: string } | ActionError> {
  const user = await requireAuth();
  const parsed = issueSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  const { slug, documentId, expectedUpdatedAt } = parsed.data;
  try {
    const { entity, profile } = await requireInvoicingEntity(slug);
    await requireInvoicingOwner(user.id, entity.name);
    if (!profile.setupComplete) return { error: `Invoices cannot be issued yet: ${profile.setupMissing.join(" and ")} ${profile.setupMissing.length === 1 ? "is" : "are"} not set. Open settings.` };
    const goLive = parseCalendarDate(profile.goLiveOn);
    const stamp = parseStamp(expectedUpdatedAt);
    if (!goLive || !stamp) return { error: CHANGED_IN_OTHER_TAB };
    const today = todayNY();
    const detail = await loadInvoiceDetail(entity.id, documentId, today);
    if (!detail || detail.status !== "draft") return { error: CHANGED_IN_OTHER_TAB };
    if (detail.updatedAt !== stamp.toISOString()) return { error: CHANGED_IN_OTHER_TAB };
    const checked = validateDraft(detailToDraftInput(detail), { today, goLiveOn: goLive, forIssue: true });
    if (!checked.ok) return { error: checked.error };
    if (checked.value.totals.totalCents !== detail.totalCents || checked.value.totals.subtotalCents !== detail.subtotalCents || checked.value.totals.discountCents !== detail.discountCents) {
      return { error: "The saved totals do not match the recalculated totals. Open the draft, save it again and retry." };
    }
    const issueDate = checked.value.issueDate;
    if (!issueDate) return { error: "Choose an issue date." };
    const glCodeIds = checked.value.lines.map((l) => l.glCodeId).filter((x): x is string => x !== null);
    const issued = await store.issueInvoice({
      entityId: entity.id,
      userId: user.id,
      documentId,
      expectedUpdatedAt: stamp,
      issueDate,
      netDays: checked.value.netDays ?? profile.defaultNetDays,
      glCodeIds,
    });
    await audit(user.id, "invoicing_invoice_issue", { entityId: entity.id, documentId, number: issued.number, totalCents: detail.totalCents });
    // Benchtop time on this invoice is now billed there too (a failure is on the timeline; the invoice page offers a retry)
    await syncInvoiceTime({ entityId: entity.id, userId: user.id, documentId, direction: "bill", invoiceRef: issued.displayNumber, entryIds: documentTimeEntryIds(detail.lines) });
    pages(slug, documentId);
    return { success: true, displayNumber: issued.displayNumber };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

const voidSchema = z.object({ slug: slugSchema, documentId: z.string().uuid(), reason: z.string().max(400) });

/**
 * Voids an issued or reopened invoice (owner only). Allowed only when no payment is applied to it. The row and its number are kept
 * (numbers are never reused); the derived books reverse it on the void date. A REOPENED invoice is voided as the version that was
 * issued: its edits are discarded in the same transaction (owner answer Q10, plan Addendum A.1.2).
 */
export async function voidInvoice(input: z.input<typeof voidSchema>): Promise<{ success: true } | ActionError> {
  const user = await requireAuth();
  const parsed = voidSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  const { slug, documentId } = parsed.data;
  try {
    const { entity } = await requireInvoicingEntity(slug);
    await requireInvoicingOwner(user.id, entity.name);
    const reason = cleanText(parsed.data.reason, { label: "Reason", max: MAX_SHORT, required: true, noAccountNumbers: true });
    if (!reason.ok) return { error: reason.error };
    const voidedFrom = await store.voidInvoice({ entityId: entity.id, userId: user.id, documentId, reason: reason.value ?? "" });
    await audit(user.id, "invoicing_invoice_void", { entityId: entity.id, documentId, fromReopened: voidedFrom.fromReopened });
    // Its Benchtop time is unbilled there again, so it can go on a new invoice: every entry that was ever on it (earlier issued versions
    // included; Benchtop only unbills entries still billed on this number)
    const voided = await loadInvoiceDetail(entity.id, documentId, todayNY());
    if (voided?.displayNumber) {
      const entryIds = [...new Set([...documentTimeEntryIds(voided.lines), ...(await everRevisedTimeIds(entity.id, documentId))])];
      await syncInvoiceTime({ entityId: entity.id, userId: user.id, documentId, direction: "unbill", invoiceRef: voided.displayNumber, entryIds });
    }
    pages(slug, documentId);
    return { success: true };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

const archiveSchema = z.object({ slug: slugSchema, documentId: z.string().uuid(), expectedUpdatedAt: z.string().max(40) });

/** Archives a DRAFT (owner only; it is hidden; it was never numbered). Issued invoices are voided, never archived. */
export async function archiveDraft(input: z.input<typeof archiveSchema>): Promise<{ success: true } | ActionError> {
  const user = await requireAuth();
  const parsed = archiveSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  const { slug, documentId } = parsed.data;
  try {
    const { entity } = await requireInvoicingEntity(slug);
    await requireInvoicingOwner(user.id, entity.name);
    const stamp = parseStamp(parsed.data.expectedUpdatedAt);
    if (!stamp) return { error: CHANGED_IN_OTHER_TAB };
    const current = await loadInvoiceDetail(entity.id, documentId, todayNY());
    if (current?.status === "reopened") return { error: "A reopened invoice cannot be archived. Re-issue it (it keeps its number)." };
    await store.archiveDraft({ entityId: entity.id, userId: user.id, documentId, expectedUpdatedAt: stamp });
    await audit(user.id, "invoicing_draft_archive", { entityId: entity.id, documentId });
    pages(slug);
    return { success: true };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

const duplicateSchema = z.object({ slug: slugSchema, documentId: z.string().uuid() });

/** Copies an invoice's client, lines and notes into a NEW draft (owner only; no number, no dates, no payments). */
export async function duplicateInvoice(input: z.input<typeof duplicateSchema>): Promise<{ success: true; id: string } | ActionError> {
  const user = await requireAuth();
  const parsed = duplicateSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  const { slug, documentId } = parsed.data;
  try {
    const { entity, profile } = await requireInvoicingEntity(slug);
    await requireInvoicingOwner(user.id, entity.name);
    const today = todayNY();
    const goLive = parseCalendarDate(profile.goLiveOn);
    if (!goLive) return { error: "The invoicing start date is missing. Open settings." };
    const detail = await loadInvoiceDetail(entity.id, documentId, today);
    if (!detail) throw new InvoicingRefusal("That invoice was not found.");
    const checked = validateDraft(detailToDraftInput(detail, { forDuplicate: true }), { today, goLiveOn: goLive, forIssue: false });
    if (!checked.ok) return { error: checked.error };
    const saved = await store.saveDraft({ entityId: entity.id, userId: user.id, documentId: null, expectedUpdatedAt: null, draft: checked.value });
    await audit(user.id, "invoicing_invoice_duplicate", { entityId: entity.id, documentId: saved.id, sourceId: documentId });
    pages(slug, saved.id);
    return { success: true, id: saved.id };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

/** Every Benchtop entry id that was on an earlier issued version of the invoice (empty when the revisions cannot be read). */
async function everRevisedTimeIds(entityId: string, documentId: string): Promise<string[]> {
  try {
    const revs = await loadInvoiceRevisions(entityId, documentId);
    return revs.status === "ok" ? revisionTimeEntryIds(revs.revisions.map((r) => r.snapshot)) : [];
  } catch (err) {
    console.error("Invoice revisions could not be read", err instanceof Error ? err.name : "UnknownError");
    return [];
  }
}

const reopenSchema = z.object({ slug: slugSchema, documentId: z.string().uuid(), expectedUpdatedAt: z.string().max(40), reason: z.string().max(400) });

/**
 * Reopens an ISSUED invoice for editing (owner only; owner request 2026-12-07). In ONE transaction (lib/invoicing/store.ts#reopenInvoice):
 * the issued version is saved as a revision, EVERY client link of the invoice is revoked, and the status becomes "reopened" (same
 * number). Refused while a bank (ACH) payment for it is still processing, and (fail closed) when that cannot be checked. The reason is
 * required, kept only with the saved copy, and never written to the audit log or the timeline.
 */
export async function reopenInvoice(input: z.input<typeof reopenSchema>): Promise<{ success: true; revision: number; linksRevoked: number } | ActionError> {
  const user = await requireAuth();
  const parsed = reopenSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  const { slug, documentId } = parsed.data;
  try {
    const { entity, profile } = await requireInvoicingEntity(slug);
    await requireInvoicingOwner(user.id, entity.name);
    const reason = cleanText(parsed.data.reason, { label: "Reason", max: MAX_REOPEN_REASON, required: true, noAccountNumbers: true });
    if (!reason.ok) return { error: reason.error };
    const stamp = parseStamp(parsed.data.expectedUpdatedAt);
    if (!stamp) return { error: CHANGED_IN_OTHER_TAB };
    const today = todayNY();
    const detail = await loadInvoiceDetail(entity.id, documentId, today);
    if (!detail) throw new InvoicingRefusal("That invoice was not found.");
    const ck = canReopenInvoice(detail.status);
    if (!ck.ok) return { error: ck.error };
    // A bank (ACH) payment still processing: reopening would let the owner lower the total under a payment that is about to land.
    // Fail closed when the status cannot be read.
    try {
      if ((await loadBankPendingFor(entity.id, documentId, payEnvironment(process.env).mode, today)) !== null) {
        return { error: "A bank (ACH) payment for this invoice is still processing. Wait for Stripe's result (or use Stop waiting for this payment) before reopening." };
      }
    } catch (err) {
      console.error("Bank payment status could not be read", err instanceof Error ? err.name : "UnknownError");
      return { error: "The bank payment status could not be read, so the invoice was not reopened. Try again." };
    }
    const r = await store.reopenInvoice({
      entityId: entity.id,
      userId: user.id,
      documentId,
      expectedUpdatedAt: stamp,
      reason: reason.value ?? "",
      termsLabel: profile.termsLabel,
      now: new Date(),
    });
    await audit(user.id, "invoicing_invoice_reopen", { entityId: entity.id, documentId, revisionId: r.revisionId, revision: r.revision, linksRevoked: r.linksRevoked });
    pages(slug, documentId);
    return { success: true, revision: r.revision, linksRevoked: r.linksRevoked };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

const reissueSchema = z.object({ slug: slugSchema, documentId: z.string().uuid(), expectedUpdatedAt: z.string().max(40) });

/**
 * Re-issues a REOPENED invoice under the SAME number (owner only): re-validates what is STORED in strict mode (as issuing does), checks
 * the stored totals equal the recomputed ones, then flips it back to issued in one transaction, refusing a total below what is already
 * applied. Nothing is e-mailed (the editor's "Re-issue and send" calls sendInvoice afterwards, on the owner's click). Benchtop: entries
 * removed in the revision are marked unbilled and the current ones billed (a failure is on the timeline, never undoes the re-issue).
 */
export async function reissueInvoice(input: z.input<typeof reissueSchema>): Promise<{ success: true; displayNumber: string; timeNote: string | null } | ActionError> {
  const user = await requireAuth();
  const parsed = reissueSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  const { slug, documentId, expectedUpdatedAt } = parsed.data;
  try {
    const { entity, profile } = await requireInvoicingEntity(slug);
    await requireInvoicingOwner(user.id, entity.name);
    if (!profile.setupComplete) return { error: `Invoices cannot be issued yet: ${profile.setupMissing.join(" and ")} ${profile.setupMissing.length === 1 ? "is" : "are"} not set. Open settings.` };
    const goLive = parseCalendarDate(profile.goLiveOn);
    const stamp = parseStamp(expectedUpdatedAt);
    if (!goLive || !stamp) return { error: CHANGED_IN_OTHER_TAB };
    const today = todayNY();
    const detail = await loadInvoiceDetail(entity.id, documentId, today);
    if (!detail || detail.status !== "reopened") return { error: CHANGED_IN_OTHER_TAB };
    if (detail.updatedAt !== stamp.toISOString()) return { error: CHANGED_IN_OTHER_TAB };
    // A re-issue never silently re-dates the invoice to today.
    if (!detail.issueDate) return { error: "Choose an issue date." };
    const checked = validateDraft(detailToDraftInput(detail), { today, goLiveOn: goLive, forIssue: true });
    if (!checked.ok) return { error: checked.error };
    if (checked.value.totals.totalCents !== detail.totalCents || checked.value.totals.subtotalCents !== detail.subtotalCents || checked.value.totals.discountCents !== detail.discountCents) {
      return { error: "The saved totals do not match the recalculated totals. Open the invoice, save it again and retry." };
    }
    const issueDate = checked.value.issueDate;
    if (!issueDate) return { error: "Choose an issue date." };
    const glCodeIds = checked.value.lines.map((l) => l.glCodeId).filter((x): x is string => x !== null);
    // Q7 (plan Addendum A.3): which months BEFORE the current New York month this re-issue changes, compared with the latest issued
    // version (allowed; the owner is notified after the commit). Unreadable revisions = no comparison, no notification.
    const snapshots = await revisionSnapshotsOrEmpty(entity.id, documentId);
    const latestSnap = snapshots[snapshots.length - 1] ?? null;
    const after: LedgerDoc = {
      id: documentId,
      kind: "invoice",
      status: "issued",
      issueDate,
      voidedAt: null,
      totalCents: detail.totalCents,
      discountCents: detail.discountCents,
      lines: detail.lines.map((l) => ({ glCodeId: l.glCodeId, lineTotalCents: l.lineTotalCents })),
    };
    const pastMonths = latestSnap ? pastMonthChanges(snapshotLedgerDoc(documentId, latestSnap), after, toIsoDate(today).slice(0, 7)) : [];
    const done = await store.reissueInvoice({
      entityId: entity.id,
      userId: user.id,
      documentId,
      expectedUpdatedAt: stamp,
      issueDate,
      netDays: checked.value.netDays ?? profile.defaultNetDays,
      glCodeIds,
      pastMonths,
    });
    await audit(user.id, "invoicing_invoice_reissue", { entityId: entity.id, documentId, revision: done.revision, lineCount: checked.value.lines.length, pastMonths: pastMonths.length });
    if (pastMonths.length > 0) {
      try {
        const notice = pastMonthNotice(done.displayNumber, pastMonths);
        await notifyInvoicePastMonthChange({ entityId: entity.id, userId: user.id, documentId, revision: done.revision, ...notice, months: pastMonths, url: `/business/${slug}/invoices/${documentId}` });
      } catch (err) {
        console.error("Invoice ended-month notification failed", err instanceof Error ? err.name : "UnknownError");
      }
    }
    // Benchtop: time removed in the revision is unbilled (only entries still billed on this number), then the current time is billed
    // (idempotent; picks up added entries). Failures are recorded on the timeline and the invoice page offers "Update Benchtop now".
    const currentIds = documentTimeEntryIds(detail.lines);
    const removed = removedTimeEntryIds(snapshots, currentIds);
    const notes: string[] = [];
    if (removed.length > 0) {
      const u = await syncInvoiceTime({ entityId: entity.id, userId: user.id, documentId, direction: "unbill", invoiceRef: done.displayNumber, entryIds: removed });
      if (!u.ok) notes.push(u.error);
      else if (u.note) notes.push(u.note);
    }
    const b = await syncInvoiceTime({ entityId: entity.id, userId: user.id, documentId, direction: "bill", invoiceRef: done.displayNumber, entryIds: currentIds });
    if (!b.ok) notes.push(b.error);
    else if (b.note) notes.push(b.note);
    pages(slug, documentId);
    return { success: true, displayNumber: done.displayNumber, timeNote: notes.length > 0 ? notes.join(" ") : null };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

const restoreSchema = z.object({ slug: slugSchema, documentId: z.string().uuid(), expectedUpdatedAt: z.string().max(40) });

/**
 * "Discard changes" on a REOPENED invoice (owner only; owner answer Q6, plan Addendum A.2): puts it back exactly as its latest saved
 * issued version and makes it final again under the same number. Client links stay revoked (send it again or make a new link); nothing is
 * e-mailed and Benchtop is not called.
 */
export async function restoreIssuedVersion(input: z.input<typeof restoreSchema>): Promise<{ success: true; revision: number } | ActionError> {
  const user = await requireAuth();
  const parsed = restoreSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  const { slug, documentId } = parsed.data;
  try {
    const { entity } = await requireInvoicingEntity(slug);
    await requireInvoicingOwner(user.id, entity.name);
    const stamp = parseStamp(parsed.data.expectedUpdatedAt);
    if (!stamp) return { error: CHANGED_IN_OTHER_TAB };
    const r = await store.restoreIssuedVersion({ entityId: entity.id, userId: user.id, documentId, expectedUpdatedAt: stamp });
    await audit(user.id, "invoicing_invoice_restore", { entityId: entity.id, documentId, revision: r.revision });
    pages(slug, documentId);
    return { success: true, revision: r.revision };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

/** The saved issued versions' snapshots (empty when they cannot be read; the invoice page then offers the Benchtop retry). */
async function revisionSnapshotsOrEmpty(entityId: string, documentId: string) {
  try {
    const revs = await loadInvoiceRevisions(entityId, documentId);
    return revs.status === "ok" ? revs.revisions.map((r) => r.snapshot) : [];
  } catch (err) {
    console.error("Invoice revisions could not be read", err instanceof Error ? err.name : "UnknownError");
    return [];
  }
}

const sendSchema = z.object({ slug: slugSchema, documentId: z.string().uuid(), requestKey: z.string().uuid() });

/** Whether the e-mail carried the client's view-and-pay link (Phase 2). */
type PayLinkOutcome = "included" | "omitted_not_configured" | "omitted_bank_pending" | "omitted_check_failed" | "not_applicable";

/**
 * E-mails an ISSUED invoice, with its PDF attached, to the client's contacts ticked "Receives invoices" (owner only; only ever on an
 * explicit click), from the invoice sender INVOICE_EMAIL_FROM (never the app's EMAIL_FROM). Fails closed before any provider call when
 * that sender is unset, malformed or on resend.dev, or the
 * client has no recipient. `requestKey` is fresh per click and becomes the provider's idempotency key, so a double-submitted click
 * sends once. On delivery: `sentAt` (first send), `lastSentAt`, `sendCount` and an "emailed" timeline row (count only, never an
 * address). A provider failure leaves the invoice as it was and adds an "email_failed" row. Addresses and provider messages are never
 * logged; errors are logged by name only.
 */
export async function sendInvoice(
  input: z.input<typeof sendSchema>
): Promise<{ success: true; recipientCount: number; sendCount: number; payLink: PayLinkOutcome } | (ActionError & { sendFailure?: SendFailureCategory })> {
  const user = await requireAuth();
  const parsed = sendSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  const { slug, documentId, requestKey } = parsed.data;
  try {
    const { entity, profile } = await requireInvoicingEntity(slug);
    await requireInvoicingOwner(user.id, entity.name);
    const detail = await loadInvoiceDetail(entity.id, documentId, todayNY());
    if (!detail) throw new InvoicingRefusal("That invoice was not found.");
    if (detail.status !== "issued") {
      return {
        error:
          detail.status === "void"
            ? "A voided invoice cannot be e-mailed."
            : detail.status === "reopened"
              ? "This invoice is reopened for editing. Re-issue it before e-mailing."
              : "Only a final (issued) invoice can be e-mailed. Save it as final first.",
      };
    }
    const client = await loadClient(entity.id, detail.clientId, { includeArchived: true });
    const to = client ? invoiceRecipients(client.contacts) : [];
    if (to.length === 0) return { error: SEND_FAILURE_MESSAGES.no_recipients, sendFailure: "no_recipients" };
    const preflight = emailPreflight(process.env);
    if (!preflight.ok) return { error: SEND_FAILURE_MESSAGES.not_configured, sendFailure: "not_configured" };

    const source = await loadInvoicePdfSource(documentId);
    if (source.status !== "ok" || source.entityId !== entity.id) throw new InvoicingRefusal("That invoice was not found.");

    // Phase 2 (plan P1 / P4): the client's view-and-pay link. When online payments apply, ONE new link is minted for THIS send (its
    // mintKey is the send's requestKey, so a double-submitted click is refused here, before the provider is called, and two different
    // links can never go out under one provider idempotency key). A configuration gap omits the link, never the e-mail.
    let payLink: PayLinkOutcome = "not_applicable";
    let payUrl: string | null = null;
    let tokenId: string | null = null;
    let settings: PaySettings;
    try {
      settings = await loadPaySettings(entity.id);
    } catch (err) {
      console.error("Online-payment settings could not be read", err instanceof Error ? err.name : "UnknownError");
      settings = { status: "not_set_up" };
    }
    if (settings.status === "ok" && settings.stripePayEnabled) {
      const env = payEnvironment(process.env);
      // A bank (ACH) payment still processing means no pay link (and no minted token); a failed check also omits it (fail closed),
      // never the e-mail.
      let bankPending = true;
      let pendingCheckFailed = false;
      try {
        bankPending = (await loadBankPendingFor(entity.id, documentId, env.mode, todayNY())) !== null;
      } catch (err) {
        console.error("Bank payment status could not be read", err instanceof Error ? err.name : "UnknownError");
        pendingCheckFailed = true;
      }
      const eligible = payOnlineEligibility({ enabled: true, configured: env.configured, baseUrl: env.baseUrl, status: detail.status, balanceCents: detail.balanceCents, bankPending });
      if (!eligible.ok && eligible.reason === "bank_payment_pending") {
        payLink = pendingCheckFailed ? "omitted_check_failed" : "omitted_bank_pending";
      } else if (eligible.ok && env.baseUrl) {
        const now = new Date();
        const { token, tokenHash } = mintInvoiceToken();
        const minted = await store.mintAccessToken({
          entityId: entity.id,
          documentId,
          tokenHash,
          mintKey: `send:${documentId}:${requestKey}`,
          purpose: "email",
          expiresAt: tokenExpiry(now, settings.publicTokenTtlDays),
          createdById: user.id,
          now,
          maxLive: MAX_LIVE_LINKS_PER_INVOICE,
        });
        tokenId = minted.tokenId;
        payUrl = invoiceLinkUrl(env.baseUrl, token);
        payLink = "included";
      } else if (!eligible.ok && (eligible.reason === "not_configured" || eligible.reason === "no_base_url")) {
        payLink = "omitted_not_configured";
      }
    }
    /** A minted link that did not go out is revoked (best effort, logged by name only). */
    const revokeUnsent = async () => {
      if (!tokenId) return;
      try {
        await store.revokeAccessTokenById({ entityId: entity.id, tokenId, userId: user.id, now: new Date() });
      } catch (revErr) {
        console.error("Unsent client link could not be revoked", revErr instanceof Error ? revErr.name : "UnknownError");
      }
    };

    let rendered: Awaited<ReturnType<typeof renderInvoicePdf>>;
    try {
      rendered = await renderInvoicePdf(payUrl ? { ...source.input, payOnline: { url: payUrl } } : source.input, { logo: source.logo });
    } catch (err) {
      await revokeUnsent();
      throw err;
    }
    const pdf = source.input;
    const email = buildInvoiceEmail({
      displayNumber: pdf.displayNumber ?? "",
      businessName: pdf.business.dbaName?.trim() || pdf.business.name,
      totalText: formatCents(pdf.totalCents),
      balanceText: formatCents(pdf.balanceCents),
      dueText: pdf.dueText,
      footerText: pdf.footerText,
      payUrl,
    });
    const replyTo = profile.replyToEmail && isSendableAddress(profile.replyToEmail.trim()) ? profile.replyToEmail.trim() : undefined;
    try {
      await sendEmail({
        from: preflight.from,
        to,
        subject: email.subject,
        html: email.html,
        text: email.text,
        replyTo,
        attachments: [{ filename: source.filename, content: Buffer.from(rendered.bytes) }],
        idempotencyKey: `invoice-send/${documentId}/${requestKey}`,
      });
    } catch (err) {
      console.error("Invoice e-mail failed", emailFailureCode(err));
      await revokeUnsent();
      try {
        await store.recordSendFailure({ entityId: entity.id, userId: user.id, documentId, category: "provider_error" });
      } catch (logErr) {
        console.error("Invoice e-mail failure row failed", logErr instanceof Error ? logErr.name : "UnknownError");
      }
      pages(slug, documentId);
      return { error: SEND_FAILURE_MESSAGES.provider_error, sendFailure: "provider_error" };
    }
    let sendCount: number;
    try {
      ({ sendCount } = await store.markInvoiceSent({ entityId: entity.id, userId: user.id, documentId, recipientCount: to.length, at: new Date(), payLink: payLink === "included" }));
    } catch (err) {
      console.error("Invoice sent, but recording it failed", err instanceof Error ? err.name : "UnknownError");
      return { error: "The invoice was e-mailed, but recording the send failed. Reload the page before sending again." };
    }
    await audit(user.id, "invoicing_invoice_email", { entityId: entity.id, documentId, recipientCount: to.length, sendNumber: sendCount, payLink: payLink === "included" });
    pages(slug, documentId);
    return { success: true, recipientCount: to.length, sendCount, payLink };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

const releaseSchema = z.object({ slug: slugSchema, pendingEventId: z.string().uuid() });

/**
 * "Stop waiting for this payment" on a bank (ACH) payment that is still processing (owner only). Reverses nothing and records no money:
 * it only lets "Pay online" be offered again. If the payment still succeeds later, the webhook records it as usual (anything above the
 * balance becomes a deposit on account with a flag). Repeating it changes nothing.
 */
export async function releaseBankPending(input: z.input<typeof releaseSchema>): Promise<{ success: true } | ActionError> {
  const user = await requireAuth();
  const parsed = releaseSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  try {
    const { entity } = await requireInvoicingEntity(parsed.data.slug);
    await requireInvoicingOwner(user.id, entity.name);
    await store.releaseBankPending({ entityId: entity.id, userId: user.id, pendingEventId: parsed.data.pendingEventId });
    await audit(user.id, "invoicing_bank_pending_release", { entityId: entity.id, pendingEventId: parsed.data.pendingEventId });
    pages(parsed.data.slug);
    revalidatePath(`/business/${parsed.data.slug}/invoicing/payments-online`);
    return { success: true };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

const flagSchema = z.object({ slug: slugSchema, flagEventId: z.string().uuid() });

/**
 * Marks an online-payment flag (overpayment, a payment on a closed invoice, a failed bank payment, a refund or a dispute) as reviewed
 * (owner only). Nothing is reversed or changed: the flag only stops being listed as open. Repeating it changes nothing.
 */
export async function markStripeFlagReviewed(input: z.input<typeof flagSchema>): Promise<{ success: true } | ActionError> {
  const user = await requireAuth();
  const parsed = flagSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  try {
    const { entity } = await requireInvoicingEntity(parsed.data.slug);
    await requireInvoicingOwner(user.id, entity.name);
    await store.markStripeFlagReviewed({ entityId: entity.id, userId: user.id, flagEventId: parsed.data.flagEventId });
    await audit(user.id, "invoicing_stripe_flag_review", { entityId: entity.id, flagEventId: parsed.data.flagEventId });
    pages(parsed.data.slug);
    revalidatePath(`/business/${parsed.data.slug}/invoicing/payments-online`);
    return { success: true };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}
