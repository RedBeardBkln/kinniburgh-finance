// Document state machine and derived display state (plan section 7). PURE.
//
// STORED status is accounting only (invoice: draft -> issued -> void, and issued <-> reopened; quote: draft -> sent -> accepted |
// declined | converted, or void). There are no credit memos. Delivery (sentAt) is separate. "paid", "partially paid", "overdue" and "issued, not sent" are
// DERIVED here and never stored.
//
// "reopened" (invoice-reopen-edit, owner request 2026-12-07): an issued invoice the owner reopened to edit it (a dispute or a negotiated
// lower amount). It keeps its number and stays on the books at its CURRENT figures, but it is not payable, not sendable, not linkable,
// not archivable until it is re-issued (back to "issued", same number). It CAN be voided directly (owner answer Q10, 2026-12-07). The issued version the client had is saved
// in BillingDocumentRevision when it is reopened.

import type { DocumentKind } from "@/lib/invoicing/constants";
import { formatCents } from "@/lib/invoicing/money";

export type InvoiceStatus = "draft" | "issued" | "reopened" | "void";
export type QuoteStatus = "draft" | "sent" | "accepted" | "declined" | "void" | "converted";

const TRANSITIONS: Record<DocumentKind, Record<string, readonly string[]>> = {
  invoice: { draft: ["issued"], issued: ["void", "reopened"], reopened: ["issued", "void"], void: [] },
  quote: {
    draft: ["sent", "void"],
    sent: ["accepted", "declined", "converted", "void"],
    accepted: ["converted", "void"],
    declined: ["void"],
    converted: [],
    void: [],
  },
};

export function statusesOf(kind: DocumentKind): string[] {
  return Object.keys(TRANSITIONS[kind]);
}

export function canTransition(kind: DocumentKind, from: string, to: string): boolean {
  const allowed = TRANSITIONS[kind][from];
  return allowed !== undefined && allowed.includes(to);
}

/** The America/New_York calendar day of `now`, as a Date at 00:00 UTC (how every calendar day is stored). */
export function nyToday(now: Date): Date {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return new Date(Date.UTC(get("year"), get("month") - 1, get("day")));
}

export type InvoiceDisplayState = "draft" | "issued_unsent" | "sent" | "partially_paid" | "paid" | "reopened" | "void";

export interface InvoiceStateInput {
  status: string;
  sentAt: Date | null;
  totalCents: number;
  /** Sum of the non-void allocations (payments, i.e. deposits applied) to this invoice. */
  allocatedCents: number;
  dueDate: Date | null;
  /** nyToday(now). */
  today: Date;
}

export interface InvoiceDerived {
  state: InvoiceDisplayState;
  balanceCents: number;
  /** Balance > 0 and today is after the due date (due today is NOT overdue). Shown alongside sent / partially_paid. */
  overdue: boolean;
  daysPastDue: number;
}

export function deriveInvoiceState(input: InvoiceStateInput): InvoiceDerived {
  if (input.status === "draft") return { state: "draft", balanceCents: input.totalCents, overdue: false, daysPastDue: 0 };
  if (input.status === "void") return { state: "void", balanceCents: 0, overdue: false, daysPastDue: 0 };
  // Reopened for editing: still on the books at its current figures, never overdue (it cannot be paid until it is re-issued).
  if (input.status === "reopened") return { state: "reopened", balanceCents: Math.max(0, input.totalCents - input.allocatedCents), overdue: false, daysPastDue: 0 };
  const balanceCents = Math.max(0, input.totalCents - input.allocatedCents);
  let state: InvoiceDisplayState;
  if (input.allocatedCents >= input.totalCents) state = "paid";
  else if (input.allocatedCents > 0) state = "partially_paid";
  else state = input.sentAt ? "sent" : "issued_unsent";
  const daysPastDue = input.dueDate && balanceCents > 0 ? Math.max(0, daysBetween(input.dueDate, input.today)) : 0;
  return { state, balanceCents, overdue: balanceCents > 0 && daysPastDue > 0, daysPastDue };
}

/** Whole calendar days from a to b (both dates at 00:00 UTC). */
export function daysBetween(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

export const DISPLAY_STATE_LABELS: Record<InvoiceDisplayState, string> = {
  draft: "Draft",
  issued_unsent: "Issued, not sent",
  sent: "Sent",
  partially_paid: "Partially paid",
  paid: "Paid",
  reopened: "Reopened for editing",
  void: "Void",
};

/**
 * An issued (or reopened, owner answer Q10) invoice can be voided only when it has no active allocations (void or remove them first).
 * A reopened invoice's client links were already revoked at reopen and its saved versions are kept.
 */
export function canVoidInvoice(status: string, activeAllocationCount: number): { ok: true } | { ok: false; error: string } {
  if (status === "draft") return { ok: false, error: "Only an issued invoice (or a reopened one) can be voided; a draft is archived, not voided." };
  if (status === "void") return { ok: false, error: "Only an issued invoice (or a reopened one) can be voided; this one is already void." };
  if (status !== "issued" && status !== "reopened") return { ok: false, error: "Only an issued or reopened invoice can be voided." };
  if (activeAllocationCount > 0) {
    return { ok: false, error: "This invoice has payments applied. Remove those applications first, then void the invoice." };
  }
  return { ok: true };
}

/** A payment can be voided only when none of its allocations is active (remove the applications first). */
export function canVoidPayment(status: string, activeAllocationCount: number): { ok: true } | { ok: false; error: string } {
  if (status !== "recorded") return { ok: false, error: "This payment is already void." };
  if (activeAllocationCount > 0) return { ok: false, error: "Remove this payment's applications to invoices first, then void it." };
  return { ok: true };
}

// ── Reopen and re-issue (invoice-reopen-edit) ─────────────────────────────────────

/** An invoice that is on the books (counts in Outstanding and client balances): issued, or reopened for editing. */
export function isOnBooks(status: string): boolean {
  return status === "issued" || status === "reopened";
}

/** Only an issued invoice can be reopened for editing. */
export function canReopenInvoice(status: string): { ok: true } | { ok: false; error: string } {
  if (status === "issued") return { ok: true };
  if (status === "draft") return { ok: false, error: "A draft can be edited directly." };
  if (status === "void") return { ok: false, error: "A void invoice cannot be reopened." };
  if (status === "reopened") return { ok: false, error: "This invoice is already reopened." };
  return { ok: false, error: "Only an issued invoice can be reopened." };
}

export interface ReissueCheckInput {
  /** The total of the edited (stored) invoice. */
  newTotalCents: number;
  /** Sum of the active applications of payments to this invoice. */
  allocatedCents: number;
  /** The issue date it will be re-issued with (00:00 UTC). */
  issueDate: Date;
  /** The earliest appliedOn of the active applications, or null when nothing is applied. */
  earliestActiveAppliedOn: Date | null;
}

/**
 * A reopened invoice can be re-issued only when its new total is not below what is already applied to it (owner answer 3: there are
 * no credit memos and no refunds; equal is allowed and means paid in full), and its issue date is not after a payment already applied
 * (every application's appliedOn is on or after the issue date, which the derived books rely on).
 */
export function canReissue(input: ReissueCheckInput): { ok: true } | { ok: false; error: string } {
  if (input.newTotalCents < input.allocatedCents) {
    return {
      ok: false,
      error: `The new total (${formatCents(input.newTotalCents)}) is less than the ${formatCents(input.allocatedCents)} already applied to this invoice. Remove an application first, or raise the total (nothing is refunded here).`,
    };
  }
  if (input.earliestActiveAppliedOn && input.issueDate.getTime() > input.earliestActiveAppliedOn.getTime()) {
    return { ok: false, error: `The issue date cannot be after a payment already applied to this invoice (${input.earliestActiveAppliedOn.toISOString().slice(0, 10)}).` };
  }
  return { ok: true };
}

const NY_DATE_TIME = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

/** A stored timestamp (ISO) as New York wall-clock text, e.g. "Oct 22, 2026, 3:41 PM ET" (timeline and "last sent" lines). */
export function formatNyDateTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${NY_DATE_TIME.format(d)} ET`;
}
