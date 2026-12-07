// invoice-reopen-edit (Tester round 1): coverage the Coder's files did not pin. Real actions + store + loaders over the in-memory fake
// db; Benchtop's HTTP client and the notifier are mocked. Dates are pinned (Date only) so the "earlier month" cases never drift.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
import { markBenchtopBilled } from "@/lib/invoicing/benchtop/client";
import { issueInvoice, reissueInvoice, reopenInvoice, restoreIssuedVersion, saveDraft, voidInvoice } from "@/actions/invoices";
import { applyPaymentToInvoice, recordPayment, removeApplication } from "@/actions/billing-payments";
import { createClient } from "@/actions/clients";
import { startCheckout } from "@/actions/public-invoice";
import * as store from "@/lib/invoicing/store";
import { mintInvoiceToken } from "@/lib/invoicing/access-token";
import { resolvePublicAccess } from "@/lib/invoicing/pay-build";
import { loadInvoicePdfSource } from "@/lib/invoicing/pdf-build";
import { buildPdfModel } from "@/lib/invoicing/pdf/model";
import { deriveLedger, isBalanced, netInRange, ACCOUNT_AR, type LedgerDoc, type LedgerPayment } from "@/lib/invoicing/ledger";
import { NOT_INVOICING_OWNER_MESSAGE } from "@/lib/invoicing/owner";
import { notifyInvoicePastMonthChange } from "@/lib/notifications";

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
const REASON = "Zebra-quokka negotiated discount";
let n = 0;
const key = () => `55555555-5555-4555-8555-${String(++n).padStart(12, "0")}`;
const asUser = (id: string) => authMock.mockResolvedValue({ user: { id, name: id === ERIC ? "Eric Kinniburgh" : "Eva" } });

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-07T17:00:00Z"));
});
afterAll(() => vi.useRealTimers());

beforeEach(() => {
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
  vi.mocked(notifyInvoicePastMonthChange).mockReset();
  vi.mocked(notifyInvoicePastMonthChange).mockImplementation(async () => true);
  asUser(ERIC);
});

const line = (description: string, qty: string, price: string, timeEntryIds: string[] = []) => ({ description, quantity: qty, unitPrice: price, glCodeId: GL, timeEntryIds });
const doc = (id: string) => fake.billingDocument.rows.find((r) => r.id === id)!;
const stampOf = (id: string) => (doc(id).updatedAt as Date).toISOString();
const issueDay = (id: string) => (doc(id).issueDate as Date).toISOString().slice(0, 10);
const linesOf = (id: string) =>
  fake.billingLine.rows
    .filter((l) => l.documentId === id)
    .sort((a, b) => (a.sortOrder as number) - (b.sortOrder as number))
    .map((row) => {
      const copy = JSON.parse(JSON.stringify(row)) as Record<string, unknown>;
      for (const k of ["id", "createdAt", "updatedAt"]) delete copy[k];
      return copy;
    });

async function issued(lines = [line("Consulting", "1", "1000.00")], issueDate: string | null = "2026-11-10"): Promise<{ id: string; clientId: string }> {
  const c = await createClient({ slug: SLUG, name: `Acme ${n++}` });
  if (!("id" in c)) throw new Error("client");
  const d = await saveDraft({ slug: SLUG, documentId: null, expectedUpdatedAt: null, draft: { clientId: c.id, lines, issueDate, title: "Nov work", notes: "Thanks" } });
  if (!("id" in d)) throw new Error(`draft ${(d as { error: string }).error}`);
  const i = await issueInvoice({ slug: SLUG, documentId: d.id, expectedUpdatedAt: d.updatedAt });
  if (!("success" in i)) throw new Error(`issue: ${(i as { error: string }).error}`);
  return { id: d.id, clientId: c.id };
}
const reopenAction = (id: string, reason = REASON) => reopenInvoice({ slug: SLUG, documentId: id, expectedUpdatedAt: stampOf(id), reason });
async function edit(id: string, clientId: string, lines: ReturnType<typeof line>[]) {
  const r = await saveDraft({ slug: SLUG, documentId: id, expectedUpdatedAt: stampOf(id), draft: { clientId, issueDate: issueDay(id), lines } });
  if (!("id" in r)) throw new Error(`edit: ${(r as { error: string }).error}`);
}
const reissue = (id: string) => reissueInvoice({ slug: SLUG, documentId: id, expectedUpdatedAt: stampOf(id) });

function ledgerDoc(id: string): LedgerDoc {
  const d = doc(id);
  return {
    id,
    kind: "invoice",
    status: d.status as string,
    issueDate: d.issueDate as Date,
    voidedAt: (d.voidedAt as Date | null) ?? null,
    totalCents: d.totalCents as number,
    discountCents: d.discountCents as number,
    lines: fake.billingLine.rows.filter((l) => l.documentId === id).map((l) => ({ glCodeId: l.glCodeId as string | null, lineTotalCents: l.lineTotalCents as number })),
  };
}
function ledgerPayments(): LedgerPayment[] {
  return fake.billingPayment.rows.map((p) => ({
    id: p.id as string,
    receivedOn: p.receivedOn as Date,
    amountCents: p.amountCents as number,
    feeCents: (p.feeCents as number | null) ?? 0,
    status: p.status as string,
    voidedAt: (p.voidedAt as Date | null) ?? null,
    allocations: fake.billingAllocation.rows.filter((a) => a.paymentId === p.id).map((a) => ({ appliedOn: a.appliedOn as Date, amountCents: a.amountCents as number, voidedAt: (a.voidedAt as Date | null) ?? null })),
  }));
}
const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe("plan A.1.2 ledger example: issued 1,000 in an earlier month, reopened, edited to 600, voided", () => {
  it("the issue month still shows 1,000 and the reversal of 1,000 is dated at voidedAt (the edit never reaches the books)", async () => {
    const inv = await issued();
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "600.00")]);
    // while reopened, the derived books follow the saved edit (Q8: current figures)
    expect(netInRange(deriveLedger([ledgerDoc(inv.id)], []), ACCOUNT_AR, day("2026-11-01"), day("2026-11-30"))).toBe(60_000);
    expect(await voidInvoice({ slug: SLUG, documentId: inv.id, reason: "client cancelled" })).toEqual({ success: true });
    const entries = deriveLedger([ledgerDoc(inv.id)], []);
    expect(isBalanced(entries)).toBe(true);
    expect(netInRange(entries, ACCOUNT_AR, day("2026-11-01"), day("2026-11-30"))).toBe(100_000);
    const voidedAt = doc(inv.id).voidedAt as Date;
    expect(voidedAt.toISOString().slice(0, 10)).toBe("2026-12-07");
    const reversal = entries.filter((e) => e.kind === "invoice_void");
    expect(reversal.every((e) => e.date.getTime() === voidedAt.getTime())).toBe(true);
    expect(reversal.find((e) => e.account === ACCOUNT_AR)).toMatchObject({ creditCents: 100_000, debitCents: 0 });
    // net over all time: zero on every account
    expect(netInRange(entries, ACCOUNT_AR, day("2026-01-01"), day("2027-12-31"))).toBe(0);
  });
});

describe("re-issue at 600 with 600 applied; 599.99 refused", () => {
  it("issued 1,000 with 600 applied, edited to 599.99 is refused, edited to 600 re-issues as Paid with the books balanced", async () => {
    const inv = await issued();
    const p = await recordPayment({ slug: SLUG, clientId: inv.clientId, method: "check", receivedOn: "2026-11-20", amount: "600.00", requestKey: key(), allocations: [{ invoiceId: inv.id, amount: "600.00" }] });
    expect(p).toMatchObject({ success: true });
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "599.99")]);
    expect(await reissue(inv.id)).toEqual({ error: expect.stringMatching(/\$599\.99.*\$600\.00 already applied/) });
    expect(doc(inv.id).status).toBe("reopened");
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "600.00")]);
    expect(await reissue(inv.id)).toMatchObject({ success: true, displayNumber: "3105" });
    expect(doc(inv.id)).toMatchObject({ status: "issued", number: 3105, totalCents: 60_000 });
    expect(fake.invoicingProfile.rows[0]!.nextInvoiceNumber).toBe(3106);
    const entries = deriveLedger([ledgerDoc(inv.id)], ledgerPayments());
    expect(isBalanced(entries)).toBe(true);
    expect(netInRange(entries, ACCOUNT_AR, day("2026-01-01"), day("2027-12-31"))).toBe(0); // paid in full
    // the change is in November (ended) -> one notification
    expect(vi.mocked(notifyInvoicePastMonthChange)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifyInvoicePastMonthChange).mock.calls[0]![0]).toMatchObject({ months: ["2026-11"] });
  });

  it("an issue date moved after the applied payment's date is refused on re-issue", async () => {
    const inv = await issued();
    await recordPayment({ slug: SLUG, clientId: inv.clientId, method: "check", receivedOn: "2026-11-20", amount: "100.00", requestKey: key(), allocations: [{ invoiceId: inv.id, amount: "100.00" }] });
    await reopenAction(inv.id);
    const r = await saveDraft({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id), draft: { clientId: inv.clientId, issueDate: "2026-11-25", lines: [line("Consulting", "1", "1000.00")] } });
    expect(r).toMatchObject({ id: inv.id });
    expect(await reissue(inv.id)).toEqual({ error: expect.stringMatching(/issue date cannot be after a payment already applied/) });
  });
});

describe("pre-existing bug fix: saveDraft keeps Benchtop time entry ids", () => {
  it("the action stores timeEntryIds on the line and issue bills them", async () => {
    const inv = await issued([line("Consulting", "2", "100.00", [T1, T2])], null);
    const l = fake.billingLine.rows.find((x) => x.documentId === inv.id)!;
    expect(l.timeEntryIds).toEqual([T1, T2]);
    expect(billedMock).toHaveBeenCalledWith("btk_test", [T1, T2], true, "3105");
  });

  it("non-uuid ids are still refused by validateDraft (the zod key only lets them through to the validator)", async () => {
    const c = await createClient({ slug: SLUG, name: "Bad ids" });
    if (!("id" in c)) throw new Error("client");
    const d = await saveDraft({ slug: SLUG, documentId: null, expectedUpdatedAt: null, draft: { clientId: c.id, lines: [line("Consulting", "1", "10.00", ["not-a-uuid"])] } });
    expect(d).toEqual({ error: expect.any(String) });
    expect(fake.billingDocument.rows).toHaveLength(0);
  });
});

describe("restore (Discard changes)", () => {
  it("puts lines back field-for-field, keeps send history and the number, adds no revision row", async () => {
    const inv = await issued([line("Consulting", "7.25", "100.00", [T1]), line("Travel", "1", "50.00")], null);
    const before = linesOf(inv.id);
    const head = (({ number, displayNumber, issuedAt, sentAt, lastSentAt, sendCount, totalCents, subtotalCents, discountCents, issueDate, dueDate, netDays, title, notes }) => ({ number, displayNumber, issuedAt, sentAt, lastSentAt, sendCount, totalCents, subtotalCents, discountCents, issueDate, dueDate, netDays, title, notes }))(doc(inv.id));
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Cut", "1", "1.00", [T2])]);
    expect(await restoreIssuedVersion({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) })).toEqual({ success: true, revision: 1 });
    expect(linesOf(inv.id)).toEqual(before);
    expect(JSON.parse(JSON.stringify({ ...doc(inv.id) }))).toMatchObject(JSON.parse(JSON.stringify({ ...head, status: "issued" })));
    expect(fake.billingDocumentRevision.rows).toHaveLength(1);
    expect(fake.billingEvent.rows.filter((e) => e.kind === "restored")).toHaveLength(1);
  });

  it("A.4-5: an application removed during the edit stays removed after restore", async () => {
    const inv = await issued();
    await recordPayment({ slug: SLUG, clientId: inv.clientId, method: "check", receivedOn: "2026-11-20", amount: "400.00", requestKey: key(), allocations: [{ invoiceId: inv.id, amount: "400.00" }] });
    await reopenAction(inv.id);
    const alloc = fake.billingAllocation.rows.find((a) => a.invoiceId === inv.id)!;
    expect(await removeApplication({ slug: SLUG, allocationId: alloc.id as string })).toEqual({ success: true });
    expect(await restoreIssuedVersion({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) })).toMatchObject({ success: true });
    expect(doc(inv.id)).toMatchObject({ status: "issued", totalCents: 100_000 });
    expect(fake.billingAllocation.rows.filter((a) => a.invoiceId === inv.id && a.voidedAt === null)).toHaveLength(0);
  });
});

describe("a reopened invoice is not payable or linkable", () => {
  it("apply-payment is refused, a token minted before reopen cannot start a checkout, a new token cannot be minted", async () => {
    const inv = await issued();
    const { token, tokenHash } = mintInvoiceToken();
    await store.mintAccessToken({ entityId: E, documentId: inv.id, tokenHash, mintKey: "m1", purpose: "manual", expiresAt: new Date(Date.now() + 86_400_000), createdById: ERIC, now: new Date(), maxLive: 20 });
    const pay = await recordPayment({ slug: SLUG, clientId: inv.clientId, method: "check", receivedOn: "2026-11-20", amount: "10.00", requestKey: key(), allocations: [] });
    if (!("id" in pay)) throw new Error("payment");
    await reopenAction(inv.id);
    expect(await applyPaymentToInvoice({ slug: SLUG, paymentId: pay.id, invoiceId: inv.id, amount: "10.00" })).toEqual({ error: expect.stringMatching(/re-issued/) });
    await expect(startCheckout(token)).rejects.toThrow(); // the token gate refuses a reopened invoice before anything else
    let refused = "";
    try {
      await store.mintAccessToken({ entityId: E, documentId: inv.id, tokenHash: mintInvoiceToken().tokenHash, mintKey: "m2", purpose: "manual", expiresAt: new Date(Date.now() + 86_400_000), createdById: ERIC, now: new Date(), maxLive: 20 });
    } catch (e) {
      refused = (e as Error).message;
    }
    expect(refused).not.toBe("");
    expect(fake.billingAccessToken.rows.filter((t) => t.revokedAt === null)).toHaveLength(0);
    expect(fake.billingAllocation.rows).toHaveLength(0);
  });
});

describe("Eva: the three new actions change nothing at all", () => {
  it("reopen / re-issue / restore as Eva leave every table byte-identical", async () => {
    const issuedInv = await issued();
    const reopenedInv = await issued([line("Other", "1", "20.00")]);
    await reopenAction(reopenedInv.id);
    const snap = () => JSON.stringify((fake as unknown as { tables(): { rows: unknown[] }[] }).tables().map((t) => t.rows));
    const before = snap();
    asUser(EVA);
    expect(await reopenAction(issuedInv.id)).toEqual({ error: NOT_INVOICING_OWNER_MESSAGE });
    expect(await reissue(reopenedInv.id)).toEqual({ error: NOT_INVOICING_OWNER_MESSAGE });
    expect(await restoreIssuedVersion({ slug: SLUG, documentId: reopenedInv.id, expectedUpdatedAt: stampOf(reopenedInv.id) })).toEqual({ error: NOT_INVOICING_OWNER_MESSAGE });
    expect(snap()).toBe(before);
  });
});

describe("the reason never leaves the revision row", () => {
  it("across reopen, edit, re-issue, reopen, restore, reopen, void: no AuditLog or BillingEvent row carries any part of it", async () => {
    const inv = await issued();
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "900.00")]);
    await reissue(inv.id);
    await reopenAction(inv.id, "Second Zebra-quokka round");
    await restoreIssuedVersion({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id) });
    await reopenAction(inv.id, "Third Zebra-quokka round");
    expect(await voidInvoice({ slug: SLUG, documentId: inv.id, reason: "done" })).toEqual({ success: true });
    expect(fake.billingDocumentRevision.rows.map((r) => r.revision).sort()).toEqual([1, 2, 3]);
    const outside = JSON.stringify([fake.auditLog.rows, fake.billingEvent.rows]);
    expect(outside).not.toMatch(/Zebra|quokka|negotiated|round/i);
    // restore after the second reopen went back to the 900 version (revision 2), void after the third reopen voided 900 too
    expect(doc(inv.id)).toMatchObject({ status: "void", totalCents: 90_000 });
  });
});

describe("A-1: the owner's PDF source of a reopened invoice", () => {
  it("file 3105-draft.pdf, status reopened (number kept + DRAFT watermark), paid / balance at current figures, no pay line; after re-issue it is a plain issued 3105.pdf", async () => {
    const inv = await issued([line("Consulting", "1", "1000.00")]);
    await recordPayment({ slug: SLUG, clientId: inv.clientId, method: "check", receivedOn: "2026-11-20", amount: "250.00", requestKey: key(), allocations: [{ invoiceId: inv.id, amount: "250.00" }] });
    await reopenAction(inv.id);
    await edit(inv.id, inv.clientId, [line("Consulting", "1", "800.00")]);
    const src = await loadInvoicePdfSource(inv.id, { noLogo: true });
    if (src.status !== "ok") throw new Error(`pdf source ${src.status}`);
    expect(src.filename).toBe("3105-draft.pdf");
    expect(src.input).toMatchObject({ status: "reopened", displayNumber: "3105", totalCents: 80_000, paidCents: 25_000, balanceCents: 55_000, payOnline: null });
    const model = buildPdfModel(src.input, (t: string) => t.length * 5);
    expect(model.watermark).toBe("DRAFT");
    expect(JSON.stringify(model.headerRight)).toContain("3105");
    await reissue(inv.id);
    const after = await loadInvoicePdfSource(inv.id, { noLogo: true });
    if (after.status !== "ok") throw new Error("pdf source after");
    expect(after.filename).toBe("3105.pdf");
    expect(after.input.status).toBe("issued");
    expect(buildPdfModel(after.input, (t: string) => t.length * 5).watermark).toBeNull();
  });
});

describe("PDF business name (owner decision 2026-12-07: the dba only, never the legal LLC name)", () => {
  it("with a dba set, the header and PDF metadata carry only the dba; without one it falls back to the legal name", async () => {
    const inv = await issued([line("Consulting", "1", "1000.00")]);
    fake.entity.rows[0]!.dbaName = "LaunchTime Solutions";
    const src = await loadInvoicePdfSource(inv.id, { noLogo: true });
    if (src.status !== "ok") throw new Error(`pdf source ${src.status}`);
    expect(src.input.business).toMatchObject({ name: "LaunchTime Solutions", dbaName: null });
    const model = buildPdfModel(src.input, (t: string) => t.length * 5);
    expect(JSON.stringify(model)).not.toContain("Eric Kinniburgh Consulting");
    expect(JSON.stringify(model)).not.toContain("dba ");
    fake.entity.rows[0]!.dbaName = "   ";
    const legal = await loadInvoicePdfSource(inv.id, { noLogo: true });
    if (legal.status !== "ok") throw new Error("pdf source legal");
    expect(legal.input.business.name).toBe("Eric Kinniburgh Consulting, LLC");
    fake.entity.rows[0]!.dbaName = null;
  });
});

describe("gaps found by mutation (Tester round 1)", () => {
  it("reopen revokes EVERY unrevoked token, an already-expired one included (plan 4.4 step 5)", async () => {
    const inv = await issued();
    await store.mintAccessToken({ entityId: E, documentId: inv.id, tokenHash: mintInvoiceToken().tokenHash, mintKey: "e1", purpose: "manual", expiresAt: new Date(Date.now() + 86_400_000), createdById: ERIC, now: new Date(), maxLive: 20 });
    const t = fake.billingAccessToken.rows[0]!;
    t.expiresAt = new Date(Date.now() - 1000); // expired, never revoked
    await reopenAction(inv.id);
    expect(t.revokedAt).toBeInstanceOf(Date);
  });

  it("defence in depth: resolvePublicAccess refuses a reopened invoice even if a live token row exists", async () => {
    const inv = await issued();
    const { token, tokenHash } = mintInvoiceToken();
    await store.mintAccessToken({ entityId: E, documentId: inv.id, tokenHash, mintKey: "d1", purpose: "manual", expiresAt: new Date(Date.now() + 86_400_000), createdById: ERIC, now: new Date(), maxLive: 20 });
    await reopenAction(inv.id);
    fake.billingAccessToken.rows[0]!.revokedAt = null; // simulate a token that escaped revocation
    expect(await resolvePublicAccess(token, new Date())).toEqual({ ok: false });
  });

  it("re-issue never silently re-dates: a reopened invoice saved without an issue date is refused", async () => {
    const inv = await issued();
    await reopenAction(inv.id);
    const r = await saveDraft({ slug: SLUG, documentId: inv.id, expectedUpdatedAt: stampOf(inv.id), draft: { clientId: inv.clientId, issueDate: null, lines: [line("Consulting", "1", "900.00")] } });
    expect(r).toMatchObject({ id: inv.id });
    expect(doc(inv.id).issueDate).toBeNull();
    expect(await reissue(inv.id)).toEqual({ error: "Choose an issue date." });
    expect(doc(inv.id).status).toBe("reopened");
  });

  it("source pin: reopen revokes links through the transaction client (tx), never the root db", () => {
    const src = readFileSync(resolve(process.cwd(), "lib/invoicing/store.ts"), "utf8");
    const i = src.indexOf("export async function reopenInvoice");
    const body = src.slice(i, src.indexOf("\n}\n", i));
    expect(body).toMatch(/tx\.billingAccessToken\.updateMany\(/);
    expect(body).not.toMatch(/\bdb\.(billingAccessToken|billingDocumentRevision|billingDocument|billingEvent)\./);
  });
});
