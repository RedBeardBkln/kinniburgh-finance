import { describe, expect, it } from "vitest";
import { canReissue, canReopenInvoice, canTransition, canVoidInvoice, deriveInvoiceState, DISPLAY_STATE_LABELS, isOnBooks, statusesOf } from "@/lib/invoicing/state";
import { deriveLedger, isBalanced, type LedgerDoc } from "@/lib/invoicing/ledger";
import { invoiceLiveAsOf } from "@/lib/invoicing/ar";
import {
  benchtopSyncPlan,
  buildRevisionSnapshot,
  openCheckoutWindow,
  parseRevisionSnapshot,
  removedTimeEntryIds,
  revisedSinceLastSend,
  revisionTimeEntryIds,
  type RevisionSnapshotInput,
} from "@/lib/invoicing/revision";
import { pendingRemovedUnbill, pendingTimeSync } from "@/lib/invoicing/benchtop/time-lines";
import { assertSafeEventData, EVENT_KINDS } from "@/lib/invoicing/events";

// invoice-reopen-edit: the pure rules (status model, re-issue checks, the frozen snapshot, Benchtop removals, warnings).

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const C = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";

describe("status model", () => {
  it("invoice transitions: issued -> reopened -> issued | void (owner answer Q10); void stays terminal; a draft cannot be reopened", () => {
    expect(statusesOf("invoice").sort()).toEqual(["draft", "issued", "reopened", "void"]);
    expect(canTransition("invoice", "issued", "reopened")).toBe(true);
    expect(canTransition("invoice", "reopened", "issued")).toBe(true);
    expect(canTransition("invoice", "reopened", "void")).toBe(true);
    expect(canTransition("invoice", "draft", "reopened")).toBe(false);
    expect(canTransition("invoice", "void", "reopened")).toBe(false);
    expect(canTransition("invoice", "void", "issued")).toBe(false);
  });

  it("a reopened invoice shows its balance, is never overdue and has its own label", () => {
    const d = deriveInvoiceState({ status: "reopened", sentAt: new Date(), totalCents: 50_000, allocatedCents: 20_000, dueDate: day("2026-01-01"), today: day("2026-12-07") });
    expect(d).toEqual({ state: "reopened", balanceCents: 30_000, overdue: false, daysPastDue: 0 });
    expect(DISPLAY_STATE_LABELS.reopened).toBe("Reopened for editing");
    // edited below what was applied before re-issue: the balance never goes negative
    expect(deriveInvoiceState({ status: "reopened", sentAt: null, totalCents: 100, allocatedCents: 200, dueDate: null, today: day("2026-12-07") }).balanceCents).toBe(0);
  });

  it("isOnBooks: issued and reopened only", () => {
    expect(["draft", "issued", "reopened", "void"].map(isOnBooks)).toEqual([false, true, true, false]);
  });

  it("canReopenInvoice: only issued; each other status has its own reason", () => {
    expect(canReopenInvoice("issued")).toEqual({ ok: true });
    expect(canReopenInvoice("draft")).toEqual({ ok: false, error: "A draft can be edited directly." });
    expect(canReopenInvoice("void")).toEqual({ ok: false, error: "A void invoice cannot be reopened." });
    expect(canReopenInvoice("reopened")).toEqual({ ok: false, error: "This invoice is already reopened." });
  });

  it("a reopened invoice can be voided directly (owner answer Q10), still only without applied payments", () => {
    expect(canVoidInvoice("reopened", 0)).toEqual({ ok: true });
    expect(canVoidInvoice("reopened", 1).ok).toBe(false);
    expect(canVoidInvoice("draft", 0)).toEqual({ ok: false, error: "Only an issued invoice (or a reopened one) can be voided; a draft is archived, not voided." });
    expect(canVoidInvoice("void", 0)).toEqual({ ok: false, error: "Only an issued invoice (or a reopened one) can be voided; this one is already void." });
  });

  it("the two new timeline kinds exist and their payloads pass the safe-data guard", () => {
    expect(EVENT_KINDS).toContain("reopened");
    expect(EVENT_KINDS).toContain("reissued");
    expect(() => assertSafeEventData({ revisionId: A, revision: 2, totalCents: 50_000, allocatedCents: 0, linksRevoked: 3 })).not.toThrow();
    expect(() => assertSafeEventData({ revisionId: A, revision: 1, oldTotalCents: 50_000, newTotalCents: 40_000, allocatedCents: 0, lineCount: 2 })).not.toThrow();
    // a reason (free text with spaces) can never be in a timeline payload
    expect(() => assertSafeEventData({ reason: "client disputed line 2" })).toThrow();
  });
});

describe("canReissue", () => {
  const base = { issueDate: day("2026-11-01"), earliestActiveAppliedOn: null };
  it("refuses a total below what is applied, allows equal (paid in full) and above", () => {
    const below = canReissue({ ...base, newTotalCents: 39_999, allocatedCents: 40_000 });
    expect(below.ok).toBe(false);
    if (!below.ok) expect(below.error).toMatch(/\$399\.99.*\$400\.00 already applied/);
    expect(canReissue({ ...base, newTotalCents: 40_000, allocatedCents: 40_000 })).toEqual({ ok: true });
    expect(canReissue({ ...base, newTotalCents: 40_001, allocatedCents: 40_000 })).toEqual({ ok: true });
    expect(canReissue({ ...base, newTotalCents: 1, allocatedCents: 0 })).toEqual({ ok: true });
  });
  it("refuses an issue date after the earliest applied payment; the same day is allowed", () => {
    const after = canReissue({ newTotalCents: 100, allocatedCents: 50, issueDate: day("2026-11-10"), earliestActiveAppliedOn: day("2026-11-05") });
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.error).toMatch(/2026-11-05/);
    expect(canReissue({ newTotalCents: 100, allocatedCents: 50, issueDate: day("2026-11-05"), earliestActiveAppliedOn: day("2026-11-05") })).toEqual({ ok: true });
    expect(canReissue({ newTotalCents: 100, allocatedCents: 50, issueDate: day("2026-11-01"), earliestActiveAppliedOn: day("2026-11-05") })).toEqual({ ok: true });
  });
});

describe("the books while reopened", () => {
  const doc = (status: string): LedgerDoc => ({
    id: A,
    kind: "invoice",
    status,
    issueDate: day("2026-11-01"),
    voidedAt: null,
    lines: [{ glCodeId: "rev", lineTotalCents: 50_000 }],
    discountCents: 0,
    totalCents: 50_000,
  });
  it("a reopened invoice is live in A/R and the derived ledger balances exactly like the issued one", () => {
    const issued = deriveLedger([doc("issued")], []);
    const reopened = deriveLedger([doc("reopened")], []);
    expect(reopened.length).toBeGreaterThan(0);
    expect(isBalanced(reopened)).toBe(true);
    expect(JSON.stringify(reopened)).toBe(JSON.stringify(issued));
    const inv = { id: A, clientId: C, displayNumber: "3105", status: "reopened", issueDate: day("2026-11-01"), dueDate: null, totalCents: 50_000, voidedAt: null };
    expect(invoiceLiveAsOf(inv, day("2026-12-01"))).toBe(true);
  });
});

const input = (): RevisionSnapshotInput => ({
  header: {
    clientId: C,
    clientName: "Acme Robotics",
    billingModel: "hourly",
    title: "October work",
    poNumber: "PO-7",
    issueDate: day("2026-11-01"),
    dueDate: day("2026-12-01"),
    netDays: 30,
    termsLabel: "Net 30",
    notes: "Thank you",
    internalNotes: "client asked for a split",
    subtotalCents: 50_000,
    discountKind: "percent",
    discountValue: 1000,
    discountCents: 5_000,
    totalCents: 45_000,
    includeRemitTo: true,
    showEin: false,
    number: 3105,
    displayNumber: "3105",
    issuedAt: new Date("2026-11-01T15:00:00.000Z"),
    sentAt: new Date("2026-11-01T16:00:00.000Z"),
    lastSentAt: new Date("2026-11-02T16:00:00.000Z"),
    sendCount: 2,
  },
  lines: [
    { sortOrder: 1, description: "Second", quantity: "2", unit: "hr", unitPriceCents: 10_000, discountKind: null, discountValue: null, lineTotalCents: 20_000, glCodeId: "g", taxable: false, workDate: day("2026-10-21"), itemId: null, unitCostCents: null, markupBps: null, costTransactionId: null, receiptId: null, timeEntryIds: [B] },
    { sortOrder: 0, description: "First", quantity: "3", unit: "hr", unitPriceCents: 10_000, discountKind: null, discountValue: null, lineTotalCents: 30_000, glCodeId: "g", taxable: false, workDate: null, itemId: null, unitCostCents: null, markupBps: null, costTransactionId: null, receiptId: null, timeEntryIds: null },
  ],
  allocatedCents: 10_000,
});

describe("the revision snapshot", () => {
  it("builds a plain JSON copy (sorted lines, ISO dates) that round-trips through the reader", () => {
    const s = buildRevisionSnapshot(input());
    expect(s.v).toBe(1);
    expect(s.lines.map((l) => l.description)).toEqual(["First", "Second"]);
    expect(s.header.issueDate).toBe("2026-11-01");
    expect(s.header.issuedAt).toBe("2026-11-01T15:00:00.000Z");
    expect(s.lines[1]!.workDate).toBe("2026-10-21");
    expect(s.lines[0]!.timeEntryIds).toEqual([]);
    const parsed = parseRevisionSnapshot(JSON.parse(JSON.stringify(s)));
    expect(parsed).toEqual(s);
  });
  it("never carries an EIN, bank / remit text or an e-mail address", () => {
    const text = JSON.stringify(buildRevisionSnapshot(input()));
    expect(text).not.toMatch(/ein(Encrypted|Last4|Text)|remitTo(Encrypted|Mailing)|bankText|email|@/i);
  });
  it("a wrong version, garbage or float cents read as null", () => {
    const s = JSON.parse(JSON.stringify(buildRevisionSnapshot(input())));
    expect(parseRevisionSnapshot({ ...s, v: 2 })).toBeNull();
    expect(parseRevisionSnapshot(null)).toBeNull();
    expect(parseRevisionSnapshot("x")).toBeNull();
    expect(parseRevisionSnapshot({ ...s, allocatedCents: 1.5 })).toBeNull();
    expect(parseRevisionSnapshot({ ...s, header: { ...s.header, totalCents: 10.25 } })).toBeNull();
    expect(parseRevisionSnapshot({ ...s, lines: [{ ...s.lines[0], quantity: "abc" }] })).toBeNull();
  });
  it("time entry ids: the union over every version, and the ones removed since", () => {
    const one = buildRevisionSnapshot(input());
    const two = buildRevisionSnapshot({ ...input(), lines: [{ ...input().lines[0]!, timeEntryIds: [A, B] }] });
    expect(revisionTimeEntryIds([one, null, two]).sort()).toEqual([A, B].sort());
    expect(removedTimeEntryIds([one, two], [B])).toEqual([A]);
    expect(removedTimeEntryIds([one, two], [A, B])).toEqual([]);
  });
});

describe("Benchtop after a revision", () => {
  const ev = (kind: string, t: string) => ({ kind, createdAt: `2026-11-0${t}T12:00:00.000Z` });
  it("pendingRemovedUnbill: nothing removed or no re-issue -> null; never attempted -> pending; failed / done since the newest re-issue", () => {
    expect(pendingRemovedUnbill("issued", 0, [ev("reissued", "2")])).toBeNull();
    expect(pendingRemovedUnbill("issued", 2, [])).toBeNull();
    expect(pendingRemovedUnbill("reopened", 2, [ev("reissued", "2")])).toBeNull();
    expect(pendingRemovedUnbill("issued", 2, [ev("reissued", "2")])).toEqual({ direction: "unbill", failed: false });
    expect(pendingRemovedUnbill("issued", 2, [ev("reissued", "2"), ev("time_unbill_failed", "3")])).toEqual({ direction: "unbill", failed: true });
    expect(pendingRemovedUnbill("issued", 2, [ev("reissued", "2"), ev("time_unbill_failed", "3"), ev("time_unbilled", "4")])).toBeNull();
    // an unbill BEFORE a later re-issue that removed more time does not count
    expect(pendingRemovedUnbill("issued", 2, [ev("reissued", "2"), ev("time_unbilled", "3"), ev("reissued", "5")])).toEqual({ direction: "unbill", failed: false });
  });
  it("pendingTimeSync after a re-issue only counts the bill attempts since then", () => {
    expect(pendingTimeSync("issued", 1, [ev("time_billed", "1")])).toBeNull();
    expect(pendingTimeSync("issued", 1, [ev("time_billed", "1"), ev("reissued", "3")])).toEqual({ direction: "bill", failed: false });
    expect(pendingTimeSync("issued", 1, [ev("time_billed", "1"), ev("reissued", "3"), ev("time_billed", "4")])).toBeNull();
  });
  it("benchtopSyncPlan: removed entries are unbilled first, then the current ones billed; void unbills every entry ever on it", () => {
    const old = buildRevisionSnapshot({ ...input(), lines: [{ ...input().lines[0]!, timeEntryIds: [A, B] }] });
    const events = [ev("time_billed", "1"), ev("reissued", "3")];
    expect(benchtopSyncPlan("issued", [B, C], [old], events)).toEqual([
      { direction: "unbill", failed: false, entryIds: [A] },
      { direction: "bill", failed: false, entryIds: [B, C] },
    ]);
    expect(benchtopSyncPlan("reopened", [B], [old], events)).toEqual([]);
    expect(benchtopSyncPlan("void", [B], [old], [ev("voided", "5")]).map((s) => [s.direction, [...s.entryIds].sort()])).toEqual([["unbill", [A, B].sort()]]);
    expect(benchtopSyncPlan("void", [B], [old], [ev("voided", "5"), ev("time_unbilled", "6")])).toEqual([]);
  });
});

describe("dialog and page hints", () => {
  it("openCheckoutWindow: the newest started payment page that may still be open", () => {
    const started = "2026-12-07T15:00:00.000Z";
    const events = [{ kind: "checkout_started", createdAt: "2026-12-07T10:00:00.000Z" }, { kind: "checkout_started", createdAt: started }, { kind: "emailed", createdAt: "2026-12-07T16:00:00.000Z" }];
    const w = openCheckoutWindow(events, new Date("2026-12-07T16:00:00.000Z"));
    expect(w?.startedAt).toBe(started);
    expect(w?.latestExpiry).toBe("2026-12-07T17:10:00.000Z"); // 2 h + one 10-minute bucket of margin
    expect(openCheckoutWindow(events, new Date("2026-12-07T17:10:00.000Z"))).toBeNull();
    expect(openCheckoutWindow([], new Date())).toBeNull();
  });
  it("revisedSinceLastSend: true when the newest re-issue is after the last send", () => {
    const ev = [{ kind: "reissued", createdAt: "2026-12-05T12:00:00.000Z" }];
    expect(revisedSinceLastSend("2026-12-01T12:00:00.000Z", ev)).toBe(true);
    expect(revisedSinceLastSend("2026-12-06T12:00:00.000Z", ev)).toBe(false);
    expect(revisedSinceLastSend(null, ev)).toBe(true);
    expect(revisedSinceLastSend("2026-12-01T12:00:00.000Z", [])).toBe(false);
  });
});

describe("Addendum A: restore and ended-month rule (pure)", () => {
  it("snapshotToRestore gives back the issued lines exactly (quantity, discounts, time ids, work dates) and the header; never the number or client", async () => {
    const { snapshotToRestore } = await import("@/lib/invoicing/revision");
    const s = buildRevisionSnapshot({
      ...input(),
      lines: [{ ...input().lines[0]!, quantity: "7.25", discountKind: "fixed", discountValue: 500, timeEntryIds: [A] }],
    });
    const r = snapshotToRestore(parseRevisionSnapshot(JSON.parse(JSON.stringify(s)))!)!;
    expect(r.clientId).toBe(C);
    expect(r.lines).toEqual([
      expect.objectContaining({ quantityMilli: 7250, discount: { kind: "fixed", value: 500 }, timeEntryIds: [A], workDate: day("2026-10-21"), lineTotalCents: 20_000 }),
    ]);
    expect(r.header).toMatchObject({ issueDate: day("2026-11-01"), dueDate: day("2026-12-01"), totalCents: 45_000, discountKind: "percent", discountValue: 1000, notes: "Thank you" });
    for (const k of ["number", "displayNumber", "issuedAt", "sentAt", "lastSentAt", "sendCount", "clientId"]) expect(k in r.header, k).toBe(false);
    expect(snapshotToRestore({ ...s, lines: [{ ...s.lines[0]!, discountKind: "weird" }] })).toBeNull();
  });

  it("pastMonthChanges: only months before the current month, for a total / discount / account / date change", async () => {
    const { pastMonthChanges } = await import("@/lib/invoicing/revision");
    const d = (issue: string, total: number, gl = "rev", discount = 0): LedgerDoc => ({ id: A, kind: "invoice", status: "issued", issueDate: day(issue), voidedAt: null, totalCents: total, discountCents: discount, lines: [{ glCodeId: gl, lineTotalCents: total + discount }] });
    expect(pastMonthChanges(d("2026-10-05", 1000), d("2026-10-05", 1000), "2026-12")).toEqual([]);
    expect(pastMonthChanges(d("2026-10-05", 1000), d("2026-10-05", 600), "2026-12")).toEqual(["2026-10"]);
    expect(pastMonthChanges(d("2026-09-20", 1000), d("2026-10-05", 1000), "2026-12")).toEqual(["2026-09", "2026-10"]);
    expect(pastMonthChanges(d("2026-12-02", 1000), d("2026-12-02", 600), "2026-12")).toEqual([]);
    expect(pastMonthChanges(d("2026-10-05", 1000, "rev"), d("2026-10-05", 1000, "other"), "2026-12")).toEqual(["2026-10"]);
    expect(pastMonthChanges(d("2026-10-05", 900, "rev", 100), d("2026-10-05", 800, "rev", 200), "2026-12")).toEqual(["2026-10"]);
  });

  it("the ended-month notice names only the invoice number and months (no amount, no client)", async () => {
    const { pastMonthNotice, monthLabel } = await import("@/lib/invoicing/revision");
    expect(monthLabel("2026-10")).toBe("October 2026");
    const one = pastMonthNotice("3105", ["2026-10"]);
    expect(one.title).toBe("Invoice 3105 changed an ended month");
    expect(one.body).toBe("Re-issuing invoice 3105 changed the figures for October 2026, a month that has already ended. Nothing was blocked; reports for that month now include the revised invoice.");
    const two = pastMonthNotice("3105", ["2026-09", "2026-10"]);
    expect(two.body).toContain("September 2026 and October 2026, months that have already ended.");
    expect(`${one.title}${one.body}${two.body}`).not.toContain("$");
  });
});
