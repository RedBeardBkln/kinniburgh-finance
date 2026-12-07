// invoice-reopen-edit: the store (lib/invoicing/store.ts) over the in-memory fake db. Invoices are built through the real actions, then
// reopen / edit / re-issue and every refusal of a reopened invoice are exercised against the store itself.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeDb } from "./invoicing-fake-db";

vi.mock("@/lib/db", async () => {
  const { createFakeDb } = await import("./invoicing-fake-db");
  return { db: createFakeDb() };
});
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/supabase-storage", () => ({ uploadLogoFile: vi.fn(), downloadLogoFile: vi.fn() }));

import { db } from "@/lib/db";
import { auth } from "@/lib/auth";
import * as store from "@/lib/invoicing/store";
import { issueInvoice, saveDraft } from "@/actions/invoices";
import { createClient } from "@/actions/clients";
import { recordPayment } from "@/actions/billing-payments";
import { CHANGED_IN_OTHER_TAB, InvoicingRefusal } from "@/lib/invoicing/errors";
import { assertSafeEventData } from "@/lib/invoicing/events";
import { REOPEN_NEEDS_DB_UPDATE } from "@/lib/invoicing/constants";
import { parseRevisionSnapshot } from "@/lib/invoicing/revision";
import { validateDraft, type DraftInput } from "@/lib/invoicing/validate";
import { nyToday } from "@/lib/invoicing/state";

const fake = db as unknown as FakeDb;
const authMock = vi.mocked(auth) as unknown as { mockResolvedValue: (v: unknown) => void };
const E = "11111111-1111-4111-8111-111111111111";
const ERIC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const GL = "33333333-3333-4333-8333-333333333333";
const SLUG = "ek-consulting";
let keyN = 0;
const key = () => `55555555-5555-4555-8555-${String(++keyN).padStart(12, "0")}`;

function seed() {
  process.env.ENCRYPTION_KEY = "0123456789abcdef".repeat(4); // a throwaway test key, not a secret
  authMock.mockResolvedValue({ user: { id: ERIC, name: "Eric Kinniburgh" } });
  fake.entity.rows = [{ id: E, name: "Eric Kinniburgh Consulting, LLC", slug: SLUG, dbaName: null, archivedAt: null }];
  fake.user.rows = [{ id: ERIC, name: "Eric Kinniburgh" }];
  fake.invoicingProfile.rows = [
    {
      id: "p1", entityId: E, enabled: true, goLiveOn: new Date("2026-10-01T00:00:00Z"), invoicePrefix: "", nextInvoiceNumber: 3105, numberPad: 0, defaultNetDays: 30,
      termsLabel: "Net 30", quotePrefix: "Q-", nextQuoteNumber: 2001, businessAddress: "1 Test Road", showEinOnInvoice: false, includeRemitToByDefault: false, remitToUpdatedAt: null,
      glMap: { ar: "a", unearned: "b", discounts: "c", billableIncome: "d", processingFees: "e" },
    },
  ];
  fake.glCode.rows = [{ id: GL, entityId: E, archivedAt: null, type: "revenue" }];
  for (const t of [fake.client, fake.clientContact, fake.billingDocument, fake.billingLine, fake.billingPayment, fake.billingAllocation, fake.billingEvent, fake.auditLog, fake.transaction, fake.document, fake.billingAccessToken, fake.stripeEvent, fake.billingDocumentRevision]) t.rows = [];
}
beforeEach(seed);

const line = (description: string, qty: string, price: string, timeEntryIds: string[] = []) => ({ description, quantity: qty, unitPrice: price, glCodeId: GL, timeEntryIds });
type LineIn = ReturnType<typeof line>;

async function issued(lines: LineIn[] = [line("Consulting", "5", "100.00"), line("Travel", "1", "50.00")]): Promise<{ id: string; clientId: string }> {
  const c = await createClient({ slug: SLUG, name: `Acme ${keyN++}` });
  if (!("id" in c)) throw new Error("client");
  const d = await saveDraft({ slug: SLUG, documentId: null, expectedUpdatedAt: null, draft: { clientId: c.id, title: "October", notes: "Thanks", internalNotes: "internal", lines } });
  if (!("id" in d)) throw new Error(`draft ${(d as { error: string }).error}`);
  const i = await issueInvoice({ slug: SLUG, documentId: d.id, expectedUpdatedAt: d.updatedAt });
  if (!("success" in i)) throw new Error(`issue ${(i as { error: string }).error}`);
  return { id: d.id, clientId: c.id };
}

const doc = (id: string) => fake.billingDocument.rows.find((r) => r.id === id)!;
const stamp = (id: string) => doc(id).updatedAt as Date;
const events = (id: string, kind: string) => fake.billingEvent.rows.filter((r) => r.documentId === id && r.kind === kind);
const now = () => new Date();
const mintToken = (documentId: string, n: number) =>
  store.mintAccessToken({ entityId: E, documentId, tokenHash: `h${n}`.padEnd(43, "x"), mintKey: `m${n}`, purpose: "manual", expiresAt: new Date(Date.now() + 86_400_000), createdById: ERIC, now: now(), maxLive: 20 });
const reopen = (id: string, over: Partial<Parameters<typeof store.reopenInvoice>[0]> = {}) =>
  store.reopenInvoice({ entityId: E, userId: ERIC, documentId: id, expectedUpdatedAt: stamp(id), reason: "Client disputed travel", termsLabel: "Net 30", now: now(), ...over });
const msg = async (p: Promise<unknown>) => {
  try {
    await p;
    return "resolved";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
};
/** A validated edit of an invoice, keeping its stored issue date. */
function validated(docId: string, clientId: string, lines: LineIn[], over: Partial<DraftInput> = {}) {
  const issueDate = (doc(docId).issueDate as Date).toISOString().slice(0, 10);
  const r = validateDraft({ clientId, lines, issueDate, netDays: 30, ...over } as DraftInput, { today: nyToday(new Date()), goLiveOn: new Date("2026-10-01T00:00:00Z"), forIssue: false });
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

describe("reopenInvoice", () => {
  it("saves the issued version, revokes every client link and flips to reopened, in one transaction; the number and send fields stay", async () => {
    const inv = await issued();
    await mintToken(inv.id, 1);
    await mintToken(inv.id, 2);
    const before = { ...doc(inv.id) };
    const r = await reopen(inv.id);
    expect(r).toMatchObject({ revision: 1, linksRevoked: 2 });
    const d = doc(inv.id);
    expect(d.status).toBe("reopened");
    for (const k of ["number", "displayNumber", "issuedAt", "sentAt", "sendCount", "totalCents", "issueDate"]) expect(d[k], k).toEqual(before[k]);
    expect(fake.billingAccessToken.rows.every((t) => t.revokedAt instanceof Date)).toBe(true);
    const rev = fake.billingDocumentRevision.rows;
    expect(rev).toHaveLength(1);
    expect(rev[0]).toMatchObject({ documentId: inv.id, revision: 1, reason: "Client disputed travel", displayNumber: "3105", totalCents: 55_000, allocatedCents: 0, reopenedById: ERIC });
    const snap = parseRevisionSnapshot(JSON.parse(JSON.stringify(rev[0]!.snapshot)));
    expect(snap).not.toBeNull();
    expect(snap!.header).toMatchObject({ displayNumber: "3105", number: 3105, title: "October", notes: "Thanks", internalNotes: "internal", termsLabel: "Net 30", totalCents: 55_000, netDays: 30 });
    expect(snap!.lines.map((l) => [l.description, l.quantity, l.lineTotalCents])).toEqual([
      ["Consulting", "5", 50_000],
      ["Travel", "1", 5_000],
    ]);
    const revoked = events(inv.id, "link_revoked");
    expect(revoked.map((e) => e.data)).toEqual([{ count: 2 }]);
    const ev = events(inv.id, "reopened");
    expect(ev).toHaveLength(1);
    expect(ev[0]!.data).toEqual({ revisionId: rev[0]!.id, revision: 1, totalCents: 55_000, allocatedCents: 0, linksRevoked: 2 });
    expect(() => assertSafeEventData(ev[0]!.data as Record<string, unknown>)).not.toThrow();
    expect(JSON.stringify(fake.billingEvent.rows)).not.toContain("disputed");
  });

  it("a stale page writes nothing: no revision, links still live, still issued", async () => {
    const inv = await issued();
    await mintToken(inv.id, 3);
    expect(await msg(reopen(inv.id, { expectedUpdatedAt: new Date("2020-01-01T00:00:00Z") }))).toBe(CHANGED_IN_OTHER_TAB);
    expect(doc(inv.id).status).toBe("issued");
    expect(fake.billingDocumentRevision.rows).toHaveLength(0);
    expect(fake.billingAccessToken.rows[0]!.revokedAt).toBeNull();
  });

  it("a failure after the snapshot insert rolls everything back (revision, revocations, status)", async () => {
    const inv = await issued();
    await mintToken(inv.id, 4);
    const orig = fake.billingDocument.updateMany.bind(fake.billingDocument);
    fake.billingDocument.updateMany = (async () => {
      throw new Error("boom");
    }) as never;
    try {
      expect(await msg(reopen(inv.id))).toBe("boom");
    } finally {
      fake.billingDocument.updateMany = orig;
    }
    expect(doc(inv.id).status).toBe("issued");
    expect(fake.billingDocumentRevision.rows).toHaveLength(0);
    expect(fake.billingAccessToken.rows[0]!.revokedAt).toBeNull();
    expect(events(inv.id, "reopened")).toHaveLength(0);
  });

  it("refuses a draft, a void and an already-reopened invoice", async () => {
    const inv = await issued();
    await reopen(inv.id);
    expect(await msg(reopen(inv.id))).toBe("This invoice is already reopened.");
    const c = await createClient({ slug: SLUG, name: "Draft Co" });
    const d = await saveDraft({ slug: SLUG, documentId: null, expectedUpdatedAt: null, draft: { clientId: (c as { id: string }).id, lines: [line("x", "1", "1.00")] } });
    expect(await msg(reopen((d as { id: string }).id))).toBe("A draft can be edited directly.");
    const v = await issued();
    await store.voidInvoice({ entityId: E, userId: ERIC, documentId: v.id, reason: "wrong" });
    expect(await msg(reopen(v.id))).toBe("A void invoice cannot be reopened.");
  });

  it("before the migration is applied it refuses with the database-update message and changes nothing", async () => {
    const inv = await issued();
    const orig = fake.billingDocumentRevision.aggregate.bind(fake.billingDocumentRevision);
    fake.billingDocumentRevision.aggregate = (async () => {
      throw Object.assign(new Error('The table `public.BillingDocumentRevision` does not exist in the current database.'), { code: "P2021" });
    }) as never;
    try {
      expect(await msg(reopen(inv.id))).toBe(REOPEN_NEEDS_DB_UPDATE);
    } finally {
      fake.billingDocumentRevision.aggregate = orig;
    }
    expect(doc(inv.id).status).toBe("issued");
  });

  it("a second reopen after a re-issue is revision 2 and both copies are kept", async () => {
    const inv = await issued();
    await reopen(inv.id);
    await store.reissueInvoice({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), issueDate: doc(inv.id).issueDate as Date, netDays: 30, glCodeIds: [GL] });
    const r = await reopen(inv.id, { reason: "Negotiated" });
    expect(r.revision).toBe(2);
    expect(fake.billingDocumentRevision.rows.map((x) => [x.revision, x.reason])).toEqual([
      [1, "Client disputed travel"],
      [2, "Negotiated"],
    ]);
  });
});

describe("editing and re-issuing", () => {
  it("saveDraft edits a reopened invoice in place (it stays reopened) and refuses a client change", async () => {
    const inv = await issued();
    await reopen(inv.id);
    const edited = validated(inv.id, inv.clientId, [line("Consulting", "4", "100.00")]);
    const saved = await store.saveDraft({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), draft: edited });
    expect(doc(inv.id).status).toBe("reopened");
    expect(doc(inv.id).totalCents).toBe(40_000);
    expect(fake.billingLine.rows.filter((l) => l.documentId === inv.id)).toHaveLength(1);
    expect(events(inv.id, "edited").pop()!.data).toEqual({ lineCount: 1, totalCents: 40_000, reopened: true });
    const other = await createClient({ slug: SLUG, name: "Other Co" });
    const moved = validated(inv.id, (other as { id: string }).id, [line("Consulting", "4", "100.00")]);
    expect(await msg(store.saveDraft({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: saved.updatedAt, draft: moved }))).toBe("The client of a reopened invoice cannot be changed.");
  });

  it("re-issue keeps the number and the counter, recomputes the due date and records old -> new totals", async () => {
    const inv = await issued();
    await reopen(inv.id);
    const issueDate = doc(inv.id).issueDate as Date;
    await store.saveDraft({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), draft: validated(inv.id, inv.clientId, [line("Consulting", "4", "100.00")]) });
    const counter = fake.invoicingProfile.rows[0]!.nextInvoiceNumber;
    const r = await store.reissueInvoice({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), issueDate, netDays: 15, glCodeIds: [GL] });
    expect(r).toEqual({ displayNumber: "3105", revision: 1, oldTotalCents: 55_000, newTotalCents: 40_000, allocatedCents: 0 });
    const d = doc(inv.id);
    expect(d).toMatchObject({ status: "issued", number: 3105, displayNumber: "3105", netDays: 15 });
    expect((d.dueDate as Date).getTime()).toBe(issueDate.getTime() + 15 * 86_400_000);
    expect(fake.invoicingProfile.rows[0]!.nextInvoiceNumber).toBe(counter);
    const ev = events(inv.id, "reissued");
    expect(ev[0]!.data).toMatchObject({ revision: 1, oldTotalCents: 55_000, newTotalCents: 40_000, allocatedCents: 0, lineCount: 1 });
  });

  it("re-issue is refused below what is applied (equal is fine) and for an issued / draft / void invoice", async () => {
    const inv = await issued();
    const p = await recordPayment({ slug: SLUG, clientId: inv.clientId, method: "check", receivedOn: "2026-12-01", amount: "400.00", requestKey: key(), allocations: [{ invoiceId: inv.id, amount: "400.00" }] });
    expect("success" in p).toBe(true);
    await reopen(inv.id);
    expect(fake.billingDocumentRevision.rows[0]!.allocatedCents).toBe(40_000);
    const issueDate = doc(inv.id).issueDate as Date;
    await store.saveDraft({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), draft: validated(inv.id, inv.clientId, [line("Consulting", "1", "399.99")]) });
    expect(await msg(store.reissueInvoice({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), issueDate, netDays: 30, glCodeIds: [GL] }))).toMatch(/\$399\.99.*\$400\.00 already applied/);
    expect(doc(inv.id).status).toBe("reopened");
    await store.saveDraft({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), draft: validated(inv.id, inv.clientId, [line("Consulting", "1", "400.00")]) });
    await store.reissueInvoice({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), issueDate, netDays: 30, glCodeIds: [GL] });
    expect(doc(inv.id).status).toBe("issued");
    // already issued now: refused
    expect(await msg(store.reissueInvoice({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), issueDate, netDays: 30, glCodeIds: [GL] }))).toBe(CHANGED_IN_OTHER_TAB);
  });

  it("re-issue refuses an issue date after a payment already applied", async () => {
    const inv = await issued();
    await recordPayment({ slug: SLUG, clientId: inv.clientId, method: "check", receivedOn: "2026-12-01", amount: "10.00", requestKey: key(), allocations: [{ invoiceId: inv.id, amount: "10.00" }] });
    await reopen(inv.id);
    const later = new Date((doc(inv.id).issueDate as Date).getTime() + 86_400_000);
    expect(await msg(store.reissueInvoice({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), issueDate: later, netDays: 30, glCodeIds: [GL] }))).toMatch(/cannot be after a payment already applied/);
  });
});

describe("a reopened invoice refuses everything else and writes nothing", () => {
  it("archive, issue (new number), void with a payment applied, mark sent, new link, record / apply a payment; removing an application still works", async () => {
    const inv = await issued();
    const p = await recordPayment({ slug: SLUG, clientId: inv.clientId, method: "check", receivedOn: "2026-12-01", amount: "100.00", requestKey: key(), allocations: [{ invoiceId: inv.id, amount: "60.00" }] });
    const paymentId = (p as { id: string }).id;
    await reopen(inv.id);
    const counter = fake.invoicingProfile.rows[0]!.nextInvoiceNumber;
    const before = JSON.stringify([fake.billingDocument.rows, fake.billingAllocation.rows, fake.billingAccessToken.rows, fake.billingPayment.rows]);
    expect(await msg(store.archiveDraft({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id) }))).toBe(CHANGED_IN_OTHER_TAB);
    expect(await msg(store.issueInvoice({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), issueDate: doc(inv.id).issueDate as Date, netDays: 30, glCodeIds: [GL] }))).toBe(CHANGED_IN_OTHER_TAB);
    expect(fake.invoicingProfile.rows[0]!.nextInvoiceNumber).toBe(counter);
    // void is refused here only because a payment is applied (a reopened invoice can be voided directly: see below)
    expect(await msg(store.voidInvoice({ entityId: E, userId: ERIC, documentId: inv.id, reason: "x" }))).toMatch(/has payments applied/);
    expect(await msg(store.markInvoiceSent({ entityId: E, userId: ERIC, documentId: inv.id, recipientCount: 1, at: now() }))).toBe("Only an issued invoice can be marked as sent.");
    expect(await msg(mintToken(inv.id, 9))).toBe("Only an issued invoice can have a client link.");
    expect(
      await msg(
        store.recordPayment({
          entityId: E,
          userId: ERIC,
          payment: { clientId: inv.clientId, method: "check", receivedOn: new Date("2026-12-02T00:00:00Z"), amountCents: 100, feeCents: 0, reference: null, notes: null, depositTransactionId: null, requestKey: key(), allocations: [{ invoiceId: inv.id, amountCents: 100 }] },
        })
      )
    ).toMatch(/reopened invoice takes payments again once it is re-issued/);
    expect(await msg(store.allocateExisting({ entityId: E, userId: ERIC, paymentId, invoiceId: inv.id, amountCents: 10, today: nyToday(new Date()) }))).toMatch(/not issued \(a reopened invoice/);
    expect(JSON.stringify([fake.billingDocument.rows, fake.billingAllocation.rows, fake.billingAccessToken.rows, fake.billingPayment.rows])).toBe(before);
    const alloc = fake.billingAllocation.rows.find((a) => a.invoiceId === inv.id)!;
    await store.deallocate({ entityId: E, userId: ERIC, allocationId: alloc.id as string });
    expect(fake.billingAllocation.rows.find((a) => a.id === alloc.id)!.voidedAt).toBeInstanceOf(Date);
  });

  it("a late Stripe payment on a reopened invoice is kept unapplied with an invoice_not_open flag (existing rule)", async () => {
    const inv = await issued();
    await reopen(inv.id);
    const r = await store.applyStripePayment(
      { eventId: "evt_1", type: "checkout.session.completed", livemode: false },
      { entityId: E, invoiceId: inv.id, amountCents: 5_000, paymentIntentId: "pi_1", sessionId: "cs_1", receivedOn: new Date("2026-12-07T00:00:00Z"), method: "card", feeCents: 175, chargeId: null }
    );
    expect(r).toMatchObject({ status: "applied", outcome: "recorded_with_flag" });
    expect(fake.billingAllocation.rows.filter((a) => a.invoiceId === inv.id)).toHaveLength(0);
    expect(events(inv.id, "stripe_flag")[0]!.data).toMatchObject({ reason: "invoice_not_open", amountCents: 5_000 });
  });

  it("archiveClient is refused while one of its invoices is reopened", async () => {
    const inv = await issued();
    await recordPayment({ slug: SLUG, clientId: inv.clientId, method: "check", receivedOn: "2026-12-01", amount: "550.00", requestKey: key(), allocations: [{ invoiceId: inv.id, amount: "550.00" }] });
    await reopen(inv.id);
    const m = await msg(store.archiveClient(E, inv.clientId));
    expect(m).toMatch(/Invoice 3105 of this client is reopened for editing/);
    expect(fake.client.rows.find((c) => c.id === inv.clientId)!.archivedAt).toBeNull();
  });

  it("a reopened invoice can be voided directly (owner answer Q10); its saved version is kept and no link comes back", async () => {
    const inv = await issued();
    await mintToken(inv.id, 7);
    await reopen(inv.id);
    await store.voidInvoice({ entityId: E, userId: ERIC, documentId: inv.id, reason: "cancelled" });
    expect(doc(inv.id).status).toBe("void");
    expect(fake.billingDocumentRevision.rows).toHaveLength(1);
    expect(fake.billingAccessToken.rows.every((t) => t.revokedAt instanceof Date)).toBe(true);
    expect(await msg(reopen(inv.id))).toBe("A void invoice cannot be reopened.");
  });

  it("refusals are InvoicingRefusal (static sentences safe to show)", async () => {
    const inv = await issued();
    await reopen(inv.id);
    await expect(reopen(inv.id)).rejects.toBeInstanceOf(InvoicingRefusal);
  });
});

describe("Addendum A: discard changes (restoreIssuedVersion) and void of a reopened invoice", () => {
  const linesOf = (id: string) =>
    fake.billingLine.rows
      .filter((l) => l.documentId === id)
      .sort((a, b) => (a.sortOrder as number) - (b.sortOrder as number))
      .map((l) => ({ ...l, id: undefined, createdAt: undefined, updatedAt: undefined, quantity: String(l.quantity) }));
  const header = (id: string) => {
    const d = doc(id);
    return JSON.stringify([d.issueDate, d.dueDate, d.netDays, d.title, d.notes, d.internalNotes, d.subtotalCents, d.discountKind, d.discountValue, d.discountCents, d.totalCents, d.number, d.displayNumber, d.issuedAt, d.sentAt, d.sendCount, d.clientId]);
  };
  const restore = (id: string, at?: Date) => store.restoreIssuedVersion({ entityId: E, userId: ERIC, documentId: id, expectedUpdatedAt: at ?? stamp(id) });

  it("puts lines and header back exactly as issued, returns to issued with the same number, adds no revision, links stay revoked", async () => {
    const inv = await issued();
    await mintToken(inv.id, 11);
    const beforeLines = JSON.stringify(linesOf(inv.id));
    const beforeHeader = header(inv.id);
    await reopen(inv.id);
    await store.saveDraft({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), draft: validated(inv.id, inv.clientId, [line("Cut", "1", "10.00")], { title: "changed", notes: "edited" }) });
    expect(doc(inv.id).totalCents).toBe(1_000);
    const r = await restore(inv.id);
    expect(r).toEqual({ revision: 1, totalCents: 55_000 });
    expect(doc(inv.id).status).toBe("issued");
    expect(JSON.stringify(linesOf(inv.id))).toBe(beforeLines);
    expect(header(inv.id)).toBe(beforeHeader);
    expect(fake.billingDocumentRevision.rows).toHaveLength(1);
    expect(fake.billingAccessToken.rows.every((t) => t.revokedAt instanceof Date)).toBe(true);
    expect(events(inv.id, "restored")[0]!.data).toEqual({ revisionId: fake.billingDocumentRevision.rows[0]!.id, revision: 1, totalCents: 55_000, discardedTotalCents: 1_000 });
  });

  it("refused from a stale page and for an issued, draft or void invoice; nothing changes", async () => {
    const inv = await issued();
    expect(await msg(restore(inv.id))).toBe(CHANGED_IN_OTHER_TAB); // issued
    await reopen(inv.id);
    expect(await msg(restore(inv.id, new Date("2020-01-01T00:00:00Z")))).toBe(CHANGED_IN_OTHER_TAB);
    expect(doc(inv.id).status).toBe("reopened");
    const v = await issued();
    await store.voidInvoice({ entityId: E, userId: ERIC, documentId: v.id, reason: "x" });
    expect(await msg(restore(v.id))).toBe(CHANGED_IN_OTHER_TAB);
  });

  it("refused when the saved version cannot be read", async () => {
    const inv = await issued();
    await reopen(inv.id);
    fake.billingDocumentRevision.rows[0]!.snapshot = { v: 99 };
    expect(await msg(restore(inv.id))).toBe(store.ISSUED_VERSION_UNREADABLE);
    expect(await msg(store.voidInvoice({ entityId: E, userId: ERIC, documentId: inv.id, reason: "x" }))).toBe(store.ISSUED_VERSION_UNREADABLE);
    expect(doc(inv.id).status).toBe("reopened");
  });

  it("void of a reopened invoice voids the ISSUED version (edits discarded) in one transaction; a failure leaves it reopened with the edits", async () => {
    const inv = await issued();
    await reopen(inv.id);
    await store.saveDraft({ entityId: E, userId: ERIC, documentId: inv.id, expectedUpdatedAt: stamp(inv.id), draft: validated(inv.id, inv.clientId, [line("Cut", "1", "10.00")]) });
    const orig = fake.billingEvent.create.bind(fake.billingEvent);
    fake.billingEvent.create = (async () => {
      throw new Error("boom");
    }) as never;
    try {
      expect(await msg(store.voidInvoice({ entityId: E, userId: ERIC, documentId: inv.id, reason: "x" }))).toBe("boom");
    } finally {
      fake.billingEvent.create = orig;
    }
    expect(doc(inv.id)).toMatchObject({ status: "reopened", totalCents: 1_000 });
    const r = await store.voidInvoice({ entityId: E, userId: ERIC, documentId: inv.id, reason: "cancelled" });
    expect(r).toEqual({ fromReopened: true });
    expect(doc(inv.id)).toMatchObject({ status: "void", totalCents: 55_000, displayNumber: "3105" });
    expect(fake.billingLine.rows.filter((l) => l.documentId === inv.id).map((l) => l.description)).toEqual(["Consulting", "Travel"]);
    expect(events(inv.id, "voided")[0]!.data).toEqual({ fromReopened: true, revision: 1 });
    // an issued invoice's void is unchanged (no data)
    const other = await issued();
    expect(await store.voidInvoice({ entityId: E, userId: ERIC, documentId: other.id, reason: "x" })).toEqual({ fromReopened: false });
    expect(events(other.id, "voided")[0]!.data).toEqual({});
  });
});
