// invoice-reopen-edit: the owner actions (actions/invoices.ts reopenInvoice / reissueInvoice, the Benchtop retry and void, the send and
// archive refusals) over the in-memory fake db with the real store, gate and loaders. Benchtop's HTTP client is mocked.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeDb } from "./invoicing-fake-db";

vi.mock("@/lib/db", async () => {
  const { createFakeDb } = await import("./invoicing-fake-db");
  return { db: createFakeDb() };
});
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/supabase-storage", () => ({ uploadLogoFile: vi.fn(), downloadLogoFile: vi.fn() }));
vi.mock("@/lib/resend", () => ({ sendEmail: vi.fn(async () => undefined) }));
vi.mock("@/lib/invoicing/benchtop/client", async (orig) => ({ ...(await orig<typeof import("@/lib/invoicing/benchtop/client")>()), markBenchtopBilled: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ notifyInvoicePastMonthChange: vi.fn(async () => true) }));
vi.mock("@/lib/invoicing/tin-store", async (orig) => ({ ...(await orig<typeof import("@/lib/invoicing/tin-store")>()), readBenchtopKey: vi.fn(async () => "btk_test") }));

import { db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { sendEmail } from "@/lib/resend";
import { BenchtopError, markBenchtopBilled } from "@/lib/invoicing/benchtop/client";
import { archiveDraft, issueInvoice, reissueInvoice, reopenInvoice, restoreIssuedVersion, saveDraft, sendInvoice, voidInvoice } from "@/actions/invoices";
import { notifyInvoicePastMonthChange } from "@/lib/notifications";
import { syncBenchtopTime } from "@/actions/benchtop-time";
import { createClient } from "@/actions/clients";
import { recordPayment } from "@/actions/billing-payments";
import * as store from "@/lib/invoicing/store";
import { mintInvoiceToken } from "@/lib/invoicing/access-token";
import { resolvePublicAccess } from "@/lib/invoicing/pay-build";
import { CHANGED_IN_OTHER_TAB } from "@/lib/invoicing/errors";
import { NOT_INVOICING_OWNER_MESSAGE } from "@/lib/invoicing/owner";

const fake = db as unknown as FakeDb;
const authMock = vi.mocked(auth) as unknown as { mockResolvedValue: (v: unknown) => void };
const billedMock = vi.mocked(markBenchtopBilled);
const E = "11111111-1111-4111-8111-111111111111";
const ERIC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const EVA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const GL = "33333333-3333-4333-8333-333333333333";
const SLUG = "ek-consulting";
const T1 = "77777777-7777-4777-8777-777777777771";
const T2 = "77777777-7777-4777-8777-777777777772";
const T3 = "77777777-7777-4777-8777-777777777773";
let n = 0;
const key = () => `55555555-5555-4555-8555-${String(++n).padStart(12, "0")}`;
const asUser = (id: string) => authMock.mockResolvedValue({ user: { id, name: id === ERIC ? "Eric Kinniburgh" : "Eva" } });

function seed() {
  process.env.ENCRYPTION_KEY = "0123456789abcdef".repeat(4); // a throwaway test key, not a secret
  delete process.env.STRIPE_MODE;
  fake.entity.rows = [{ id: E, name: "Eric Kinniburgh Consulting, LLC", slug: SLUG, dbaName: null, archivedAt: null }];
  fake.user.rows = [{ id: ERIC, name: "Eric Kinniburgh" }, { id: EVA, name: "Eva-Laura Ramirez-Wisiackas" }];
  fake.invoicingProfile.rows = [
    {
      id: "p1", entityId: E, enabled: true, goLiveOn: new Date("2026-10-01T00:00:00Z"), invoicePrefix: "", nextInvoiceNumber: 3105, numberPad: 0, defaultNetDays: 0,
      termsLabel: "Due upon receipt", quotePrefix: "Q-", nextQuoteNumber: 2001, businessAddress: "1 Test Road", showEinOnInvoice: false, includeRemitToByDefault: false, remitToUpdatedAt: null,
      glMap: { ar: "a", unearned: "b", discounts: "c", billableIncome: "d", processingFees: "e" },
    },
  ];
  fake.glCode.rows = [{ id: GL, entityId: E, archivedAt: null, type: "revenue" }];
  for (const t of [fake.client, fake.clientContact, fake.billingDocument, fake.billingLine, fake.billingPayment, fake.billingAllocation, fake.billingEvent, fake.auditLog, fake.transaction, fake.document, fake.billingAccessToken, fake.stripeEvent, fake.billingDocumentRevision]) t.rows = [];
  billedMock.mockReset();
  billedMock.mockImplementation(async (_k: string, ids: string[]) => ({ change: ids, unchanged: [], conflicts: [], missing: [] }));
  vi.mocked(sendEmail).mockClear();
  vi.mocked(notifyInvoicePastMonthChange).mockReset();
  vi.mocked(notifyInvoicePastMonthChange).mockImplementation(async () => true);
  asUser(ERIC);
}
beforeEach(seed);

const line = (description: string, qty: string, price: string, timeEntryIds: string[] = []) => ({ description, quantity: qty, unitPrice: price, glCodeId: GL, timeEntryIds });

async function issued(lines = [line("Consulting", "2", "100.00", [T1, T2]), line("Review", "1", "50.00")], issueDate: string | null = null): Promise<{ id: string; clientId: string }> {
  const c = await createClient({ slug: SLUG, name: `Acme ${n++}` });
  if (!("id" in c)) throw new Error("client");
  const d = await saveDraft({ slug: SLUG, documentId: null, expectedUpdatedAt: null, draft: { clientId: c.id, lines, issueDate } });
  if (!("id" in d)) throw new Error("draft");
  const i = await issueInvoice({ slug: SLUG, documentId: d.id, expectedUpdatedAt: d.updatedAt });
  if (!("success" in i)) throw new Error(`issue: ${(i as { error: string }).error}`);
  return { id: d.id, clientId: c.id };
}
const doc = (id: string) => fake.billingDocument.rows.find((r) => r.id === id)!;
const stampOf = (id: string) => (doc(id).updatedAt as Date).toISOString();
const issueDay = (id: string) => (doc(id).issueDate as Date).toISOString().slice(0, 10);
const events = (id: string, kind: string) => fake.billingEvent.rows.filter((r) => r.documentId === id && r.kind === kind);
const reopenAction = (id: string, reason = "Client disputed the review line") => reopenInvoice({ slug: SLUG, documentId: id, expectedUpdatedAt: stampOf(id), reason });
async function edit(id: string, clientId: string, lines: ReturnType<typeof line>[]) {
  const r = await saveDraft({ slug: SLUG, documentId: id, expectedUpdatedAt: stampOf(id), draft: { clientId, issueDate: issueDay(id), lines } });
  if (!("id" in r)) throw new Error(`edit: ${(r as { error: string }).error}`);
  return r;
}

describe("reopenInvoice (action)", () => {
  it("refuses an empty, a too-long, an SSN-like or an account-number-like reason, before anything changes", async () => {
    const inv = await issued();
    for (const [reason, re] of [
      ["", /Reason is required/],
      ["   ", /Reason is required/],
      ["x".repeat(201), /at most 200/],
      ["SSN 123-45-6789 on file", /Social Security Number/],
      ["acct 12345678901", /account number/],
    ] as const) {
      const r = await reopenAction(inv.id, reason);
      expect(r, reason).toEqual({ error: expect.stringMatching(re) });
    }
    expect(doc(inv.id).status).toBe("issued");
    expect(fake.billingDocumentRevision.rows).toHaveLength(0);
  });

  it("success: one revision, an AuditLog row with ids and counts only (never the reason), links revoked", async () => {
    const inv = await issued();
    const { tokenHash } = mintInvoiceToken();
    await store.mintAccessToken({ entityId: E, documentId: inv.id, tokenHash, mintKey: "m1", purpose: "manual", expiresAt: new Date(Date.now() + 86_400_000), createdById: ERIC, now: new Date(), maxLive: 20 });
    const r = await reopenAction(inv.id);
    expect(r).toEqual({ success: true, revision: 1, linksRevoked: 1 });
    const row = fake.auditLog.rows.find((a) => a.changeType === "invoicing_invoice_reopen")!;
    expect(Object.keys(row.after as object).sort()).toEqual(["documentId", "entityId", "linksRevoked", "revision", "revisionId"]);
    expect(JSON.stringify(fake.auditLog.rows)).not.toContain("disputed");
    expect(JSON.stringify(fake.billingEvent.rows)).not.toContain("disputed");
    expect(fake.billingDocumentRevision.rows[0]!.reason).toBe("Client disputed the review line");
  });

  it("refused while a bank (ACH) payment is processing, and (fail closed) when that cannot be read", async () => {
    const inv = await issued();
    fake.billingEvent.rows.push({ id: key(), entityId: E, kind: "bank_payment_pending", documentId: inv.id, createdAt: new Date(), data: { amountCents: 5_000, paymentIntentId: "pi_123", livemode: false }, eventKey: "x" });
    expect(await reopenAction(inv.id)).toEqual({ error: expect.stringMatching(/bank \(ACH\) payment for this invoice is still processing/) });
    fake.billingEvent.rows.pop();
    const orig = fake.billingEvent.findMany.bind(fake.billingEvent);
    fake.billingEvent.findMany = (async () => {
      throw new Error("db down");
    }) as never;
    try {
      expect(await reopenAction(inv.id)).toEqual({ error: "The bank payment status could not be read, so the invoice was not reopened. Try again." });
    } finally {
      fake.billingEvent.findMany = orig;
    }
    expect(doc(inv.id).status).toBe("issued");
  });

  it("Eva gets the owner refusal on both actions and nothing changes", async () => {
    const inv = await issued();
    asUser(EVA);
    expect(await reopenAction(inv.id)).toEqual({ error: NOT_INVOICING_OWNER_MESSAGE });
    expect(await reissueInvoice({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) })).toEqual({ error: NOT_INVOICING_OWNER_MESSAGE });
    expect(doc(inv.id).status).toBe("issued");
  });

  it("a token of a reopened invoice no longer opens the client's page", async () => {
    const inv = await issued();
    const { token, tokenHash } = mintInvoiceToken();
    await store.mintAccessToken({ entityId: E, documentId: inv.id, tokenHash, mintKey: "m2", purpose: "manual", expiresAt: new Date(Date.now() + 86_400_000), createdById: ERIC, now: new Date(), maxLive: 20 });
    expect((await resolvePublicAccess(token, new Date())).ok).toBe(true);
    await reopenAction(inv.id);
    expect(await resolvePublicAccess(token, new Date())).toEqual({ ok: false });
  });

  it("send and archive refuse a reopened invoice with their own sentences", async () => {
    const inv = await issued();
    await reopenAction(inv.id);
    expect(await sendInvoice({ slug: SLUG, documentId: inv.id, requestKey: key() })).toEqual({ error: "This invoice is reopened for editing. Re-issue it before e-mailing." });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(await archiveDraft({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) })).toEqual({ error: "A reopened invoice cannot be archived. Re-issue it (it keeps its number)." });
  });

  it("a reopened, edited invoice can be voided directly (owner answer Q10): the issued version is voided and only ever-ISSUED time is unbilled (not time imported during the edit)", async () => {
    const inv = await issued();
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "100.00", [T3])]);
    billedMock.mockClear();
    expect(await voidInvoice({ slug: SLUG, documentId: inv.id, reason: "client cancelled" })).toEqual({ success: true });
    expect(doc(inv.id)).toMatchObject({ status: "void", totalCents: 25_000 }); // the issued version, not the edit
    expect(fake.billingDocumentRevision.rows).toHaveLength(1);
    const [, ids, billed, ref] = billedMock.mock.calls[0]!;
    expect([[...ids].sort(), billed, ref]).toEqual([[T1, T2].sort(), false, "3105"]);
    expect(fake.auditLog.rows.find((a) => a.changeType === "invoicing_invoice_void")!.after).toMatchObject({ fromReopened: true });
  });
});

describe("reissueInvoice (action) and Benchtop", () => {
  it("full path: reopen, edit to a lower total, re-issue under the same number; removed time unbilled, current time billed", async () => {
    const inv = await issued();
    expect(billedMock).toHaveBeenLastCalledWith("btk_test", [T1, T2], true, "3105");
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "100.00", [T2, T3])]);
    expect(doc(inv.id).status).toBe("reopened");
    billedMock.mockClear();
    const r = await reissueInvoice({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) });
    expect(r).toEqual({ success: true, displayNumber: "3105", timeNote: null });
    expect(doc(inv.id)).toMatchObject({ status: "issued", number: 3105, displayNumber: "3105", totalCents: 10_000 });
    expect(fake.invoicingProfile.rows[0]!.nextInvoiceNumber).toBe(3106);
    expect(billedMock.mock.calls).toEqual([
      ["btk_test", [T1], false, "3105"],
      ["btk_test", [T2, T3], true, "3105"],
    ]);
    expect(events(inv.id, "reissued")[0]!.data).toMatchObject({ oldTotalCents: 25_000, newTotalCents: 10_000 });
    const audit = fake.auditLog.rows.find((a) => a.changeType === "invoicing_invoice_reissue")!;
    expect(Object.keys(audit.after as object).sort()).toEqual(["documentId", "entityId", "lineCount", "pastMonths", "revision"]);
  });

  it("re-issue is refused below what is applied ($399.99 against $400), and succeeds at exactly $400 (paid)", async () => {
    const inv = await issued([line("Consulting", "1", "500.00")]);
    const p = await recordPayment({ slug: SLUG, clientId: inv.clientId, method: "check", receivedOn: "2026-12-01", amount: "400.00", requestKey: key(), allocations: [{ invoiceId: inv.id, amount: "400.00" }] });
    expect("success" in p).toBe(true);
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "399.99")]);
    const refused = await reissueInvoice({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) });
    expect(refused).toEqual({ error: expect.stringMatching(/\$399\.99.*\$400\.00 already applied/) });
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "400.00")]);
    expect(await reissueInvoice({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) })).toMatchObject({ success: true });
    expect(doc(inv.id).status).toBe("issued");
  });

  it("a stale page is refused (CHANGED_IN_OTHER_TAB) and an issued invoice cannot be re-issued", async () => {
    const inv = await issued();
    expect(await reissueInvoice({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) })).toEqual({ error: CHANGED_IN_OTHER_TAB });
    await reopenAction(inv.id);
    expect(await reissueInvoice({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: "2020-01-01T00:00:00.000Z" })).toEqual({ error: CHANGED_IN_OTHER_TAB });
  });

  it("a Benchtop failure never undoes the re-issue; it is recorded, and Update Benchtop now completes it", async () => {
    const inv = await issued();
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "100.00", [T2])]);
    billedMock.mockImplementation(async () => {
      throw new BenchtopError("Benchtop is not reachable right now.");
    });
    const r = await reissueInvoice({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) });
    expect(r).toMatchObject({ success: true, displayNumber: "3105" });
    expect((r as { timeNote: string }).timeNote).toMatch(/not reachable/);
    expect(doc(inv.id).status).toBe("issued");
    expect(events(inv.id, "time_unbill_failed")).toHaveLength(1);
    expect(events(inv.id, "time_bill_failed").length).toBeGreaterThan(0);
    billedMock.mockReset();
    billedMock.mockImplementation(async (_k: string, ids: string[]) => ({ change: ids, unchanged: [], conflicts: [], missing: [] }));
    expect(await syncBenchtopTime({ slug: SLUG, documentId: inv.id })).toEqual({ success: true, note: null });
    expect(billedMock.mock.calls).toEqual([
      ["btk_test", [T1], false, "3105"],
      ["btk_test", [T2], true, "3105"],
    ]);
    billedMock.mockClear();
    expect(await syncBenchtopTime({ slug: SLUG, documentId: inv.id })).toEqual({ success: true, note: null });
    expect(billedMock).not.toHaveBeenCalled(); // nothing left to do
  });

  it("voiding after a revision unbills every entry that was ever on the invoice", async () => {
    const inv = await issued();
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "100.00", [T3])]);
    await reissueInvoice({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) });
    billedMock.mockClear();
    expect(await voidInvoice({ slug: SLUG, documentId: inv.id, reason: "cancelled" })).toEqual({ success: true });
    expect(billedMock).toHaveBeenCalledTimes(1);
    const [, ids, billed, ref] = billedMock.mock.calls[0]!;
    expect([[...ids].sort(), billed, ref]).toEqual([[T1, T2, T3].sort(), false, "3105"]);
  });
});

describe("Addendum A (actions): discard changes and the ended-month notification", () => {
  it("restoreIssuedVersion: owner only; ids-only audit; the invoice is issued again and can be e-mailed again", async () => {
    const inv = await issued();
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Cut", "1", "10.00")]);
    asUser(EVA);
    expect(await restoreIssuedVersion({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) })).toEqual({ error: NOT_INVOICING_OWNER_MESSAGE });
    expect(doc(inv.id).status).toBe("reopened");
    asUser(ERIC);
    expect(await restoreIssuedVersion({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) })).toEqual({ success: true, revision: 1 });
    expect(doc(inv.id)).toMatchObject({ status: "issued", totalCents: 25_000, displayNumber: "3105" });
    const a = fake.auditLog.rows.find((r) => r.changeType === "invoicing_invoice_restore")!;
    expect(Object.keys(a.after as object).sort()).toEqual(["documentId", "entityId", "revision"]);
  });

  it("a re-issue that changes an earlier month notifies the owner once (number and months only) and still succeeds if that fails", async () => {
    const inv = await issued([line("Consulting", "10", "100.00")], "2026-11-10");
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Consulting", "6", "100.00")]);
    const r = await reissueInvoice({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) });
    expect(r).toMatchObject({ success: true });
    const notify = vi.mocked(notifyInvoicePastMonthChange);
    expect(notify).toHaveBeenCalledTimes(1);
    const arg = notify.mock.calls[0]![0];
    expect(arg).toMatchObject({ userId: ERIC, documentId: inv.id, months: ["2026-11"], url: `/business/${SLUG}/invoices/${inv.id}`, title: "Invoice 3105 changed an ended month" });
    expect(JSON.stringify(arg)).not.toMatch(/Acme|\$/);
    expect(events(inv.id, "reissued")[0]!.data).toMatchObject({ pastMonths: 1, firstPastMonth: "2026-11" });
    // a second revision whose notifier throws: the re-issue still succeeds
    notify.mockImplementation(async () => {
      throw new Error("push down");
    });
    await reopenAction(inv.id, "Second round");
    await edit(inv.id, inv.clientId, [line("Consulting", "5", "100.00")]);
    expect(await reissueInvoice({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) })).toMatchObject({ success: true });
    expect(doc(inv.id).status).toBe("issued");
  });

  it("no notification for a change inside the current month, or for an unchanged re-issue", async () => {
    const inv = await issued();
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "100.00")]);
    await reissueInvoice({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) });
    const past = await issued([line("Consulting", "1", "100.00")], "2026-11-10");
    await reopenAction(past.id);
    await reissueInvoice({ slug: SLUG, documentId: past.id, expectedUpdatedAt: stampOf(past.id) });
    expect(notifyInvoicePastMonthChange).not.toHaveBeenCalled();
  });
});
