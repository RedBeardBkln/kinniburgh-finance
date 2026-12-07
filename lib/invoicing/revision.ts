// Reopen and re-issue an issued invoice (invoice-reopen-edit; owner request 2026-12-07). PURE: no DB, no clock, safe in a client
// component. When the owner reopens an issued invoice, the version the client had is saved as ONE BillingDocumentRevision row
// (append-only; the store writes it in the reopen transaction). This module builds and reads that frozen copy.
//
// The snapshot holds what the client was given (lines, totals, discount, dates, terms label, notes) plus the owner's internal notes.
// It never holds an EIN, bank / remit text (only the two print booleans exist on the document) or a contact e-mail address.

import { CHECKOUT_BUCKET_MS, CHECKOUT_SESSION_LIFETIME_S } from "@/lib/invoicing/constants";
import { pendingRemovedUnbill, pendingTimeSync } from "@/lib/invoicing/benchtop/time-lines";
import { deriveLedger, type LedgerDoc } from "@/lib/invoicing/ledger";

export const REVISION_SNAPSHOT_VERSION = 1;

export interface RevisionSnapshotHeader {
  clientId: string;
  clientName: string;
  billingModel: string;
  title: string | null;
  poNumber: string | null;
  /** YYYY-MM-DD or null. */
  issueDate: string | null;
  dueDate: string | null;
  netDays: number | null;
  /** The profile's terms label at reopen time (printed when net days is 0). */
  termsLabel: string;
  notes: string | null;
  internalNotes: string | null;
  subtotalCents: number;
  discountKind: string | null;
  discountValue: number | null;
  discountCents: number;
  totalCents: number;
  includeRemitTo: boolean;
  showEin: boolean;
  number: number | null;
  displayNumber: string | null;
  /** ISO timestamps or null. */
  issuedAt: string | null;
  sentAt: string | null;
  lastSentAt: string | null;
  sendCount: number;
}

export interface RevisionSnapshotLine {
  sortOrder: number;
  description: string;
  /** Exact decimal text, e.g. "7.25". */
  quantity: string;
  unit: string | null;
  unitPriceCents: number;
  discountKind: string | null;
  discountValue: number | null;
  lineTotalCents: number;
  glCodeId: string | null;
  taxable: boolean;
  /** YYYY-MM-DD or null. */
  workDate: string | null;
  itemId: string | null;
  unitCostCents: number | null;
  markupBps: number | null;
  costTransactionId: string | null;
  receiptId: string | null;
  timeEntryIds: string[];
}

export interface RevisionSnapshot {
  v: 1;
  header: RevisionSnapshotHeader;
  lines: RevisionSnapshotLine[];
  /** Applied to the invoice at the moment it was reopened. */
  allocatedCents: number;
}

const isoDay = (d: Date | null): string | null => (d ? d.toISOString().slice(0, 10) : null);
const isoTime = (d: Date | null): string | null => (d ? d.toISOString() : null);

export interface RevisionSnapshotInput {
  header: Omit<RevisionSnapshotHeader, "issueDate" | "dueDate" | "issuedAt" | "sentAt" | "lastSentAt"> & {
    issueDate: Date | null;
    dueDate: Date | null;
    issuedAt: Date | null;
    sentAt: Date | null;
    lastSentAt: Date | null;
  };
  lines: (Omit<RevisionSnapshotLine, "workDate" | "timeEntryIds"> & { workDate: Date | null; timeEntryIds: string[] | null })[];
  allocatedCents: number;
}

/** Builds the frozen copy of the issued version (plain JSON; only the listed fields, so nothing else can slip in). */
export function buildRevisionSnapshot(input: RevisionSnapshotInput): RevisionSnapshot {
  const h = input.header;
  return {
    v: REVISION_SNAPSHOT_VERSION,
    header: {
      clientId: h.clientId,
      clientName: h.clientName,
      billingModel: h.billingModel,
      title: h.title,
      poNumber: h.poNumber,
      issueDate: isoDay(h.issueDate),
      dueDate: isoDay(h.dueDate),
      netDays: h.netDays,
      termsLabel: h.termsLabel,
      notes: h.notes,
      internalNotes: h.internalNotes,
      subtotalCents: h.subtotalCents,
      discountKind: h.discountKind,
      discountValue: h.discountValue,
      discountCents: h.discountCents,
      totalCents: h.totalCents,
      includeRemitTo: h.includeRemitTo,
      showEin: h.showEin,
      number: h.number,
      displayNumber: h.displayNumber,
      issuedAt: isoTime(h.issuedAt),
      sentAt: isoTime(h.sentAt),
      lastSentAt: isoTime(h.lastSentAt),
      sendCount: h.sendCount,
    },
    lines: [...input.lines]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((l) => ({
        sortOrder: l.sortOrder,
        description: l.description,
        quantity: l.quantity,
        unit: l.unit,
        unitPriceCents: l.unitPriceCents,
        discountKind: l.discountKind,
        discountValue: l.discountValue,
        lineTotalCents: l.lineTotalCents,
        glCodeId: l.glCodeId,
        taxable: l.taxable,
        workDate: isoDay(l.workDate),
        itemId: l.itemId,
        unitCostCents: l.unitCostCents,
        markupBps: l.markupBps,
        costTransactionId: l.costTransactionId,
        receiptId: l.receiptId,
        timeEntryIds: [...(l.timeEntryIds ?? [])],
      })),
    allocatedCents: input.allocatedCents,
  };
}

// ── Reading a stored snapshot (tolerant: anything unexpected is null, and the viewer says it could not be read) ──

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isCents = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const isCentsOrNull = (v: unknown): v is number | null => v === null || isCents(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";

function parseHeader(h: unknown): RevisionSnapshotHeader | null {
  if (!isObj(h)) return null;
  const ok =
    isStr(h.clientId) &&
    isStr(h.clientName) &&
    isStr(h.billingModel) &&
    isStrOrNull(h.title) &&
    isStrOrNull(h.poNumber) &&
    isStrOrNull(h.issueDate) &&
    isStrOrNull(h.dueDate) &&
    isCentsOrNull(h.netDays) &&
    isStr(h.termsLabel) &&
    isStrOrNull(h.notes) &&
    isStrOrNull(h.internalNotes) &&
    isCents(h.subtotalCents) &&
    isStrOrNull(h.discountKind) &&
    isCentsOrNull(h.discountValue) &&
    isCents(h.discountCents) &&
    isCents(h.totalCents) &&
    isBool(h.includeRemitTo) &&
    isBool(h.showEin) &&
    isCentsOrNull(h.number) &&
    isStrOrNull(h.displayNumber) &&
    isStrOrNull(h.issuedAt) &&
    isStrOrNull(h.sentAt) &&
    isStrOrNull(h.lastSentAt) &&
    isCents(h.sendCount);
  if (!ok) return null;
  return {
    clientId: h.clientId as string,
    clientName: h.clientName as string,
    billingModel: h.billingModel as string,
    title: h.title as string | null,
    poNumber: h.poNumber as string | null,
    issueDate: h.issueDate as string | null,
    dueDate: h.dueDate as string | null,
    netDays: h.netDays as number | null,
    termsLabel: h.termsLabel as string,
    notes: h.notes as string | null,
    internalNotes: h.internalNotes as string | null,
    subtotalCents: h.subtotalCents as number,
    discountKind: h.discountKind as string | null,
    discountValue: h.discountValue as number | null,
    discountCents: h.discountCents as number,
    totalCents: h.totalCents as number,
    includeRemitTo: h.includeRemitTo as boolean,
    showEin: h.showEin as boolean,
    number: h.number as number | null,
    displayNumber: h.displayNumber as string | null,
    issuedAt: h.issuedAt as string | null,
    sentAt: h.sentAt as string | null,
    lastSentAt: h.lastSentAt as string | null,
    sendCount: h.sendCount as number,
  };
}

function parseLine(l: unknown): RevisionSnapshotLine | null {
  if (!isObj(l)) return null;
  const ok =
    isCents(l.sortOrder) &&
    isStr(l.description) &&
    isStr(l.quantity) &&
    /^\d{1,12}(\.\d{1,3})?$/.test(l.quantity) &&
    isStrOrNull(l.unit) &&
    isCents(l.unitPriceCents) &&
    isStrOrNull(l.discountKind) &&
    isCentsOrNull(l.discountValue) &&
    isCents(l.lineTotalCents) &&
    isStrOrNull(l.glCodeId) &&
    isBool(l.taxable) &&
    isStrOrNull(l.workDate) &&
    isStrOrNull(l.itemId) &&
    isCentsOrNull(l.unitCostCents) &&
    isCentsOrNull(l.markupBps) &&
    isStrOrNull(l.costTransactionId) &&
    isStrOrNull(l.receiptId) &&
    Array.isArray(l.timeEntryIds) &&
    l.timeEntryIds.every(isStr);
  if (!ok) return null;
  return {
    sortOrder: l.sortOrder as number,
    description: l.description as string,
    quantity: l.quantity as string,
    unit: l.unit as string | null,
    unitPriceCents: l.unitPriceCents as number,
    discountKind: l.discountKind as string | null,
    discountValue: l.discountValue as number | null,
    lineTotalCents: l.lineTotalCents as number,
    glCodeId: l.glCodeId as string | null,
    taxable: l.taxable as boolean,
    workDate: l.workDate as string | null,
    itemId: l.itemId as string | null,
    unitCostCents: l.unitCostCents as number | null,
    markupBps: l.markupBps as number | null,
    costTransactionId: l.costTransactionId as string | null,
    receiptId: l.receiptId as string | null,
    timeEntryIds: [...(l.timeEntryIds as string[])],
  };
}

/** Reads a stored snapshot; a wrong version or shape (or a non-integer cent amount) is null. */
export function parseRevisionSnapshot(json: unknown): RevisionSnapshot | null {
  if (!isObj(json) || json.v !== REVISION_SNAPSHOT_VERSION) return null;
  const header = parseHeader(json.header);
  if (!header || !Array.isArray(json.lines) || !isCents(json.allocatedCents)) return null;
  const lines: RevisionSnapshotLine[] = [];
  for (const raw of json.lines) {
    const l = parseLine(raw);
    if (!l) return null;
    lines.push(l);
  }
  return { v: REVISION_SNAPSHOT_VERSION, header, lines, allocatedCents: json.allocatedCents };
}

/** Every Benchtop time entry id that was on any saved version, once each. */
export function revisionTimeEntryIds(snapshots: (RevisionSnapshot | null)[]): string[] {
  const out = new Set<string>();
  for (const s of snapshots) if (s) for (const l of s.lines) for (const id of l.timeEntryIds) out.add(id);
  return [...out];
}

/** Entries that were on a saved version but are no longer on the invoice (they must be unbilled in Benchtop after a re-issue). */
export function removedTimeEntryIds(snapshots: (RevisionSnapshot | null)[], currentIds: readonly string[]): string[] {
  const current = new Set(currentIds);
  return revisionTimeEntryIds(snapshots).filter((id) => !current.has(id));
}

/**
 * A client's Stripe payment page that could still be open: the newest "Online payment started" row whose session may not have expired
 * yet (a session expires 2 hours after the start of its 10-minute bucket; a bucket of margin is added). Used only for a warning in the
 * Reopen dialog: such a payment would be kept as a deposit on account (flagged), never applied to a reopened invoice.
 */
export function openCheckoutWindow(events: readonly { kind: string; createdAt: string }[], now: Date): { startedAt: string; latestExpiry: string } | null {
  const latest = events
    .filter((e) => e.kind === "checkout_started")
    .map((e) => ({ e, t: new Date(e.createdAt).getTime() }))
    .filter((x) => Number.isFinite(x.t))
    .sort((a, b) => b.t - a.t)[0];
  if (!latest) return null;
  const expiry = latest.t + CHECKOUT_SESSION_LIFETIME_S * 1000 + CHECKOUT_BUCKET_MS;
  if (expiry <= now.getTime()) return null;
  return { startedAt: new Date(latest.t).toISOString(), latestExpiry: new Date(expiry).toISOString() };
}

/**
 * True when the invoice was re-issued after it was last e-mailed (or never e-mailed since a re-issue): the client has not received this
 * version. Display only.
 */
export function revisedSinceLastSend(lastSentAt: string | null, events: readonly { kind: string; createdAt: string }[]): boolean {
  const reissues = events.filter((e) => e.kind === "reissued").map((e) => e.createdAt).sort();
  const newest = reissues[reissues.length - 1];
  if (!newest) return false;
  if (!lastSentAt) return true;
  return new Date(newest).getTime() > new Date(lastSentAt).getTime();
}

export interface BenchtopSyncStep {
  direction: "bill" | "unbill";
  /** The newest attempt since the invoice last became issued / void failed. */
  failed: boolean;
  entryIds: string[];
}

/**
 * What Benchtop still needs to hear about an issued or void invoice, in order: (1) for an issued invoice that was revised, the entries
 * removed in the revision are marked unbilled; (2) the invoice's own entries are marked billed (issued) or every entry that was ever on
 * it is marked unbilled (void; Benchtop only unbills entries still billed on that number). Empty = nothing to do.
 */
export function benchtopSyncPlan(
  status: string,
  currentIds: readonly string[],
  snapshots: (RevisionSnapshot | null)[],
  events: { kind: string; createdAt: string }[]
): BenchtopSyncStep[] {
  const steps: BenchtopSyncStep[] = [];
  if (status === "issued") {
    const removed = removedTimeEntryIds(snapshots, currentIds);
    const r = pendingRemovedUnbill(status, removed.length, events);
    if (r) steps.push({ direction: "unbill", failed: r.failed, entryIds: removed });
    const b = pendingTimeSync(status, currentIds.length, events);
    if (b) steps.push({ direction: b.direction, failed: b.failed, entryIds: [...currentIds] });
  } else if (status === "void") {
    const all = [...new Set([...currentIds, ...revisionTimeEntryIds(snapshots)])];
    const u = pendingTimeSync(status, all.length, events);
    if (u) steps.push({ direction: u.direction, failed: u.failed, entryIds: all });
  }
  return steps;
}

// ── Restoring the issued version ("Discard changes", owner answer Q6; and the void of a reopened invoice, Q10) ──

export interface RestoreHeader {
  billingModel: string;
  title: string | null;
  poNumber: string | null;
  issueDate: Date | null;
  netDays: number | null;
  dueDate: Date | null;
  notes: string | null;
  internalNotes: string | null;
  subtotalCents: number;
  discountKind: string | null;
  discountValue: number | null;
  discountCents: number;
  totalCents: number;
  includeRemitTo: boolean;
  showEin: boolean;
}

export interface RestoreLine {
  sortOrder: number;
  description: string;
  quantityMilli: number;
  unit: string | null;
  unitPriceCents: number;
  discount: { kind: "percent" | "fixed"; value: number } | null;
  lineTotalCents: number;
  glCodeId: string | null;
  taxable: boolean;
  workDate: Date | null;
  itemId: string | null;
  unitCostCents: number | null;
  markupBps: number | null;
  costTransactionId: string | null;
  receiptId: string | null;
  timeEntryIds: string[];
}

const dayOrNull = (iso: string | null): Date | null => {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** "7.25" -> 7250 thousandths (the snapshot stores exact decimal text), or null. */
function quantityToMilli(text: string): number | null {
  const m = /^(\d{1,12})(?:\.(\d{1,3}))?$/.exec(text);
  if (!m) return null;
  const milli = Number(m[1]) * 1000 + Number((m[2] ?? "").padEnd(3, "0"));
  return Number.isSafeInteger(milli) && milli > 0 ? milli : null;
}

/**
 * The header and line rows to write back so the invoice is EXACTLY its issued version again (the client id, number, displayNumber,
 * issuedAt and send fields are never part of it). null when a line cannot be restored (the caller refuses; nothing is changed).
 */
export function snapshotToRestore(s: RevisionSnapshot): { clientId: string; header: RestoreHeader; lines: RestoreLine[] } | null {
  const lines: RestoreLine[] = [];
  for (const l of s.lines) {
    const quantityMilli = quantityToMilli(l.quantity);
    if (quantityMilli === null) return null;
    let discount: RestoreLine["discount"] = null;
    if (l.discountKind !== null) {
      if ((l.discountKind !== "percent" && l.discountKind !== "fixed") || l.discountValue === null) return null;
      discount = { kind: l.discountKind, value: l.discountValue };
    }
    lines.push({
      sortOrder: l.sortOrder,
      description: l.description,
      quantityMilli,
      unit: l.unit,
      unitPriceCents: l.unitPriceCents,
      discount,
      lineTotalCents: l.lineTotalCents,
      glCodeId: l.glCodeId,
      taxable: l.taxable,
      workDate: dayOrNull(l.workDate),
      itemId: l.itemId,
      unitCostCents: l.unitCostCents,
      markupBps: l.markupBps,
      costTransactionId: l.costTransactionId,
      receiptId: l.receiptId,
      timeEntryIds: [...l.timeEntryIds],
    });
  }
  const h = s.header;
  return {
    clientId: h.clientId,
    header: {
      billingModel: h.billingModel,
      title: h.title,
      poNumber: h.poNumber,
      issueDate: dayOrNull(h.issueDate),
      netDays: h.netDays,
      dueDate: dayOrNull(h.dueDate),
      notes: h.notes,
      internalNotes: h.internalNotes,
      subtotalCents: h.subtotalCents,
      discountKind: h.discountKind,
      discountValue: h.discountValue,
      discountCents: h.discountCents,
      totalCents: h.totalCents,
      includeRemitTo: h.includeRemitTo,
      showEin: h.showEin,
    },
    lines,
  };
}

// ── Q7: a re-issue that changes a month that has ended (plan Addendum A.3) ──

/** The ledger shape of one invoice for `pastMonthChanges`. */
export function snapshotLedgerDoc(id: string, s: RevisionSnapshot): LedgerDoc {
  return {
    id,
    kind: "invoice",
    status: "issued",
    issueDate: dayOrNull(s.header.issueDate),
    voidedAt: null,
    totalCents: s.header.totalCents,
    discountCents: s.header.discountCents,
    lines: s.lines.map((l) => ({ glCodeId: l.glCodeId, lineTotalCents: l.lineTotalCents })),
  };
}

function monthTotals(doc: LedgerDoc): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of deriveLedger([doc], [])) {
    const k = `${e.date.toISOString().slice(0, 7)}|${e.account}`;
    out.set(k, (out.get(k) ?? 0) + e.debitCents - e.creditCents);
  }
  return out;
}

/**
 * The calendar months BEFORE `currentMonth` ("YYYY-MM", the America/New_York month; nothing in this codebase closes or locks a month, so
 * "ended" is the honest rule) whose derived figures differ between the issued version `before` and the re-issued `after`: a changed
 * total or discount, a revenue line moved to another account, or an issue date moved between months (both months). Sorted.
 */
export function pastMonthChanges(before: LedgerDoc, after: LedgerDoc, currentMonth: string): string[] {
  const a = monthTotals(before);
  const b = monthTotals(after);
  const months = new Set<string>();
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    if ((a.get(k) ?? 0) !== (b.get(k) ?? 0)) months.add(k.slice(0, 7));
  }
  return [...months].filter((m) => m < currentMonth).sort();
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "2026-10" -> "October 2026" (a calendar month, read from the text; no time zone involved). */
export function monthLabel(ym: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  const i = m ? Number(m[2]) - 1 : -1;
  return m && i >= 0 && i < 12 ? `${MONTH_NAMES[i]} ${m[1]}` : ym;
}

/**
 * The in-app / push text when a re-issue changed a month that has ended (plan Addendum A.3.3). Only the invoice number and the month
 * names: no client name, no amount, no reason (a push can show on a lock screen).
 */
export function pastMonthNotice(displayNumber: string, months: readonly string[]): { title: string; body: string } {
  const names = months.map(monthLabel);
  const list = names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  const tail = names.length <= 1 ? "a month that has already ended" : "months that have already ended";
  return {
    title: `Invoice ${displayNumber} changed an ended month`,
    body: `Re-issuing invoice ${displayNumber} changed the figures for ${list}, ${tail}. Nothing was blocked; reports for that month now include the revised invoice.`,
  };
}
