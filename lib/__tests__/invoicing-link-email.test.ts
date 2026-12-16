// "Email link to client" (actions/invoice-links.ts#emailPayLink), over the in-memory fake db with the REAL actions, store and PDF source
// (only the e-mail provider is mocked). Env values are fake strings built at run time.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeDb } from "./invoicing-fake-db";

// Renders real PDFs inside the action and reads them back with pdfjs.
vi.setConfig({ testTimeout: 30_000 });

vi.mock("@/lib/db", async () => {
  const { createFakeDb } = await import("./invoicing-fake-db");
  return { db: createFakeDb() };
});
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/supabase-storage", () => ({ uploadLogoFile: vi.fn(), downloadLogoFile: vi.fn() }));
vi.mock("@/lib/resend", () => ({ sendEmail: vi.fn(async () => undefined) }));

import { db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { sendEmail } from "@/lib/resend";
import { issueInvoice, saveDraft } from "@/actions/invoices";
import { emailPayLink } from "@/actions/invoice-links";
import { addContact, createClient } from "@/actions/clients";
import { buildInvoiceLinkEmail, SEND_FAILURE_MESSAGES } from "@/lib/invoicing/email";
import { LINK_SEND_IN_PROGRESS } from "@/lib/invoicing/store";

const fake = db as unknown as FakeDb;
const authMock = vi.mocked(auth) as unknown as { mockResolvedValue: (v: unknown) => void };
const sendMock = vi.mocked(sendEmail);
const E = "11111111-1111-4111-8111-111111111111";
const ERIC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const GL = "33333333-3333-4333-8333-333333333333";
const SLUG = "ek-consulting";
const K = (n: number) => `44444444-4444-4444-8444-${String(n).padStart(12, "0")}`;

const ENV_KEYS = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_MODE", "NEXTAUTH_URL", "VERCEL_ENV", "RESEND_API_KEY", "INVOICE_EMAIL_FROM", "ENCRYPTION_KEY", "INVOICE_PUBLIC_BASE_URL"] as const;
const saved: Record<string, string | undefined> = {};
function stripeEnv(on: boolean) {
  if (on) {
    process.env.STRIPE_SECRET_KEY = "rk_" + "test_" + "x".repeat(24);
    process.env.STRIPE_WEBHOOK_SECRET = "whsec" + "_" + "y".repeat(24);
    process.env.STRIPE_MODE = "test";
  } else {
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_MODE;
  }
}

function seed() {
  process.env.ENCRYPTION_KEY = "0123456789abcdef".repeat(4); // a throwaway test key, not a secret
  process.env.RESEND_API_KEY = "test-placeholder";
  process.env.INVOICE_EMAIL_FROM = "LaunchTime Solutions <invoices@example.test>";
  process.env.NEXTAUTH_URL = "https://finance.example.test";
  delete process.env.VERCEL_ENV;
  delete process.env.INVOICE_PUBLIC_BASE_URL;
  stripeEnv(true);
  fake.entity.rows = [{ id: E, name: "Eric Kinniburgh Consulting, LLC", slug: SLUG, dbaName: "LaunchTime Solutions", archivedAt: null }];
  fake.user.rows = [{ id: ERIC, name: "Eric Kinniburgh" }];
  fake.invoicingProfile.rows = [
    {
      id: "p1", entityId: E, enabled: true, goLiveOn: new Date("2026-10-01T00:00:00Z"), invoicePrefix: "", nextInvoiceNumber: 3100, numberPad: 0, defaultNetDays: 0,
      termsLabel: "Due upon receipt", quotePrefix: "Q-", nextQuoteNumber: 2001, businessAddress: "1 Test Road", showEinOnInvoice: false, includeRemitToByDefault: false, remitToUpdatedAt: null,
      replyToEmail: "owner@example.test", footerText: "Thank you for your business!", glMap: { ar: "a", unearned: "b", discounts: "c", billableIncome: "d", processingFees: "e" },
      termsText: null, checkPayableTo: null, remitToMailingAddress: null, logoKey: null, logoMime: null, einLast4: null, fromName: null,
      stripePayEnabled: true, publicTokenTtlDays: 90,
    },
  ];
  fake.glCode.rows = [{ id: GL, entityId: E, archivedAt: null, type: "revenue" }];
  for (const t of [fake.client, fake.clientContact, fake.billingDocument, fake.billingLine, fake.billingPayment, fake.billingAllocation, fake.billingEvent, fake.auditLog, fake.transaction, fake.document, fake.billingAccessToken, fake.stripeEvent]) t.rows = [];
}

async function issuedInvoice(unitPrice = "100.00"): Promise<string> {
  authMock.mockResolvedValue({ user: { id: ERIC, name: "Eric Kinniburgh" } });
  const c = await createClient({ slug: SLUG, name: "Acme Robotics" });
  if (!("id" in c)) throw new Error("client not created");
  const ct = await addContact({ slug: SLUG, clientId: c.id, name: "Pat", email: "pat@example.test", role: "billing", receivesInvoices: true });
  if ("error" in ct) throw new Error(ct.error);
  const d = await saveDraft({ slug: SLUG, documentId: null, expectedUpdatedAt: null, draft: { clientId: c.id, lines: [{ description: "Consulting", quantity: "1", unitPrice, glCodeId: GL }] } });
  if (!("id" in d)) throw new Error("draft not saved");
  const i = await issueInvoice({ slug: SLUG, documentId: d.id, expectedUpdatedAt: d.updatedAt });
  if (!("success" in i)) throw new Error("not issued");
  return d.id;
}

type SentArgs = { to: string[]; subject: string; text: string; html: string; attachments?: unknown[] };
const lastSent = () => sendMock.mock.calls.at(-1)![0] as unknown as SentArgs;
const LINK = /https:\/\/finance\.example\.test\/i\/([A-Za-z0-9_-]{43})/g;

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  seed();
  sendMock.mockReset();
  sendMock.mockResolvedValue(undefined);
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("Email link to client", () => {
  it("e-mails one new link (no attachment) to the invoice contacts, stores only its hash and marks the invoice sent", async () => {
    const id = await issuedInvoice();
    const r = await emailPayLink({ slug: SLUG, documentId: id, requestKey: K(1) });
    expect(r).toEqual({ success: true, recipientCount: 1, payOnline: true });
    const sent = lastSent();
    expect(sent.to).toEqual(["pat@example.test"]);
    expect(sent.subject).toBe("Invoice 3100 from LaunchTime Solutions");
    expect(sent.attachments).toBeUndefined();
    const inText = [...sent.text.matchAll(LINK)].map((m) => m[0]);
    expect(inText).toHaveLength(1);
    expect(sent.text).toContain(`View and pay online: ${inText[0]}`);
    expect(sent.html.split(`href="${inText[0]}"`)).toHaveLength(2);
    expect(sent.html.replace(/<[^>]*>/g, " ")).not.toMatch(/https?:|\/i\//);
    const token = /\/i\/([A-Za-z0-9_-]{43})$/.exec(inText[0]!)![1]!;
    const rows = fake.billingAccessToken.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).toBe(createHash("sha256").update(token, "utf8").digest("hex"));
    expect(rows[0]!.purpose).toBe("email");
    const logs = JSON.stringify([fake.auditLog.rows, fake.billingEvent.rows, rows]);
    expect(logs).not.toContain(token);
    expect(logs).not.toContain("pat@example.test");
    expect(fake.billingEvent.rows.find((e) => e.kind === "emailed")!.data).toEqual({ recipientCount: 1, sendNumber: 1, payLink: true, linkOnly: true });
    const doc = fake.billingDocument.rows.find((d) => d.id === id)!;
    expect(doc.sendCount).toBe(1);
    expect(doc.sentAt).toBeInstanceOf(Date);
    // The URL is never returned to the browser.
    expect(JSON.stringify(r)).not.toContain("/i/");
  });

  it("with online payments off the link is still e-mailed, worded View invoice", async () => {
    fake.invoicingProfile.rows[0]!.stripePayEnabled = false;
    const id = await issuedInvoice();
    expect(await emailPayLink({ slug: SLUG, documentId: id, requestKey: K(1) })).toEqual({ success: true, recipientCount: 1, payOnline: false });
    expect(lastSent().text).toMatch(/View invoice: https:\/\/finance\.example\.test\/i\//);
    expect(lastSent().text).not.toMatch(/pay online|ACH/i);
  });

  it("a double-submitted click (same request key) is refused before the provider is called", async () => {
    const id = await issuedInvoice();
    await emailPayLink({ slug: SLUG, documentId: id, requestKey: K(1) });
    expect(await emailPayLink({ slug: SLUG, documentId: id, requestKey: K(1) })).toEqual({ error: LINK_SEND_IN_PROGRESS });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(fake.billingAccessToken.rows).toHaveLength(1);
  });

  it("a provider failure revokes the minted link and records the failure; the invoice is not marked sent", async () => {
    const id = await issuedInvoice();
    sendMock.mockRejectedValueOnce(new Error("boom"));
    const r = await emailPayLink({ slug: SLUG, documentId: id, requestKey: K(1) });
    expect(r).toMatchObject({ sendFailure: "provider_error" });
    expect(fake.billingAccessToken.rows[0]!.revokedAt).toBeInstanceOf(Date);
    expect(fake.billingEvent.rows.some((e) => e.kind === "email_failed")).toBe(true);
    expect(fake.billingEvent.rows.some((e) => e.kind === "emailed")).toBe(false);
  });

  it("refuses without recipients or without the invoice sender, before minting anything", async () => {
    const id = await issuedInvoice();
    delete process.env.INVOICE_EMAIL_FROM;
    expect(await emailPayLink({ slug: SLUG, documentId: id, requestKey: K(1) })).toEqual({ error: SEND_FAILURE_MESSAGES.not_configured, sendFailure: "not_configured" });
    process.env.INVOICE_EMAIL_FROM = "LaunchTime Solutions <invoices@example.test>";
    for (const c of fake.clientContact.rows) c.receivesInvoices = false;
    expect(await emailPayLink({ slug: SLUG, documentId: id, requestKey: K(2) })).toEqual({ error: SEND_FAILURE_MESSAGES.no_recipients, sendFailure: "no_recipients" });
    expect(fake.billingAccessToken.rows).toHaveLength(0);
    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe("buildInvoiceLinkEmail", () => {
  const base = { displayNumber: "3100", businessName: "LaunchTime Solutions", totalText: "$100.00", balanceText: "$40.00", dueText: "Due upon receipt", footerText: null };
  it("escapes the HTML, strips header breaks and refuses a non-http link", () => {
    const e = buildInvoiceLinkEmail({ ...base, businessName: "A <b>\r\nB", linkUrl: "https://x.test/i/abc", payOnline: false })!;
    expect(e.subject).toBe("Invoice 3100 from A <b> B");
    expect(e.html).toContain("A &lt;b&gt; B");
    expect(e.text).toContain("The balance due is $40.00.");
    expect(buildInvoiceLinkEmail({ ...base, linkUrl: "javascript:alert(1)", payOnline: false })).toBeNull();
  });
});
