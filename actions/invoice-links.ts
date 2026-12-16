"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { audit, sessionUser, todayNY, type ActionError } from "@/lib/invoicing/action-kit";
import { loadClient } from "@/lib/invoicing/clients-build";
import { loadInvoiceDetail } from "@/lib/invoicing/documents-build";
import { buildInvoiceLinkEmail, emailPreflight, invoiceRecipients, isSendableAddress, SEND_FAILURE_MESSAGES, type SendFailureCategory } from "@/lib/invoicing/email";
import { InvoicingRefusal } from "@/lib/invoicing/errors";
import { formatCents } from "@/lib/invoicing/money";
import { loadInvoicePdfSource } from "@/lib/invoicing/pdf-build";
import { payOnlineEligibility } from "@/lib/invoicing/stripe/eligibility";
import { emailFailureCode } from "@/lib/email-failure";
import { sendEmail } from "@/lib/resend";
import { invoiceLinkUrl, mintInvoiceToken, tokenExpiry } from "@/lib/invoicing/access-token";
import { MAX_LIVE_LINKS_PER_INVOICE, PAY_FEATURE_NOT_SET_UP } from "@/lib/invoicing/constants";
import { userMessageFor } from "@/lib/invoicing/errors";
import { requireInvoicingEntity, requireInvoicingOwner } from "@/lib/invoicing/gate-build";
import { loadBankPendingFor, loadPaySettings } from "@/lib/invoicing/pay-build";
import * as store from "@/lib/invoicing/store";
import { INVOICE_PUBLIC_BASE_URL_INVALID_MESSAGE, payEnvironment } from "@/lib/invoicing/stripe/pay-env";

// The owner's client-link management on an invoice (Phase 2, plan P1 / S4). Every export starts with `await requireAuth();` (a test pins it)
// and is OWNER-ONLY (fail closed): Eva and any other signed-in non-owner see the links card read-only. A new link is shown to the owner
// ONCE (the action returns its URL; only the token's sha256 hash is stored, so it can never be shown again). Links can be made for any
// issued invoice, also while "Online payments" is off (the page then offers the invoice and its PDF only). AuditLog rows carry ids and
// counts only (never a token, a hash or a URL).

async function requireAuth(): Promise<{ id: string; name: string | null }> {
  return sessionUser();
}

const NO_BASE_URL = "The app's public address (NEXTAUTH_URL) is not set in Vercel, so a client link cannot be made.";

const createSchema = z.object({ slug: z.string().min(1).max(60), documentId: z.string().uuid(), requestKey: z.string().uuid() });
const revokeSchema = z.object({ slug: z.string().min(1).max(60), documentId: z.string().uuid() });

function pages(slug: string, documentId: string) {
  revalidatePath(`/business/${slug}/invoices/${documentId}`);
}

type LinkResult = { success: true; url: string } | ActionError;

/**
 * Mints a link for an issued invoice; `replace` revokes every live link of the invoice first, in the same transaction. Called only by
 * the exports below, AFTER their entity gate and owner rule.
 */
async function mintOwnerLink(user: { id: string }, entity: { id: string }, input: z.infer<typeof createSchema>, replace: boolean): Promise<LinkResult> {
  const settings = await loadPaySettings(entity.id);
  if (settings.status !== "ok") return { error: PAY_FEATURE_NOT_SET_UP };
  const env = payEnvironment(process.env);
  if (!env.baseUrl) return { error: env.baseUrlProblem === "invoice_public_base_url_invalid" ? INVOICE_PUBLIC_BASE_URL_INVALID_MESSAGE : NO_BASE_URL };
  const now = new Date();
  const { token, tokenHash } = mintInvoiceToken();
  const r = await store.mintAccessToken({
    entityId: entity.id,
    documentId: input.documentId,
    tokenHash,
    mintKey: `manual:${input.documentId}:${input.requestKey}`,
    purpose: "manual",
    expiresAt: tokenExpiry(now, settings.publicTokenTtlDays),
    createdById: user.id,
    now,
    maxLive: MAX_LIVE_LINKS_PER_INVOICE,
    revokeExisting: replace,
  });
  if (r.revokedCount > 0) await audit(user.id, "invoicing_paylink_revoke", { entityId: entity.id, documentId: input.documentId, count: r.revokedCount });
  await audit(user.id, "invoicing_paylink_create", { entityId: entity.id, documentId: input.documentId, tokenId: r.tokenId });
  pages(input.slug, input.documentId);
  return { success: true, url: invoiceLinkUrl(env.baseUrl, token) };
}

/** Creates a client link (owner only). The URL is returned ONCE for the owner to copy; it is never stored or shown again. */
export async function createPayLink(input: z.input<typeof createSchema>): Promise<LinkResult> {
  const user = await requireAuth();
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  try {
    const { entity } = await requireInvoicingEntity(parsed.data.slug);
    await requireInvoicingOwner(user.id, entity.name);
    return await mintOwnerLink(user, entity, parsed.data, false);
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

/** Revokes every live client link of the invoice (owner only). Links already sent stop working at once. */
export async function revokePayLinks(input: z.input<typeof revokeSchema>): Promise<{ success: true; count: number } | ActionError> {
  const user = await requireAuth();
  const parsed = revokeSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  try {
    const { entity } = await requireInvoicingEntity(parsed.data.slug);
    await requireInvoicingOwner(user.id, entity.name);
    const settings = await loadPaySettings(entity.id);
    if (settings.status !== "ok") return { error: PAY_FEATURE_NOT_SET_UP };
    const count = await store.revokeAccessTokens({ entityId: entity.id, documentId: parsed.data.documentId, userId: user.id, now: new Date() });
    await audit(user.id, "invoicing_paylink_revoke", { entityId: entity.id, documentId: parsed.data.documentId, count });
    pages(parsed.data.slug, parsed.data.documentId);
    return { success: true, count };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

/** Replaces the client links of the invoice: revokes every live one and creates a new one, in one transaction (owner only). */
export async function replacePayLink(input: z.input<typeof createSchema>): Promise<LinkResult> {
  const user = await requireAuth();
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  try {
    const { entity } = await requireInvoicingEntity(parsed.data.slug);
    await requireInvoicingOwner(user.id, entity.name);
    return await mintOwnerLink(user, entity, parsed.data, true);
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}

/**
 * "Email link to client" (owner only; only on an explicit click): mints ONE new client link for this e-mail (purpose "email"; its
 * mintKey is the click's requestKey, so a double-submitted click is refused before the provider is called) and e-mails it to the
 * client's contacts ticked "Receives invoices", from INVOICE_EMAIL_FROM, with NO PDF attached (the link's page offers the PDF). The URL
 * is never returned to the browser, stored or logged. The button says "View and pay online" only when the page would offer Pay online
 * right now (a failed bank-payment check says "View invoice"). On delivery the invoice is marked sent like Send invoice (an "emailed"
 * timeline row with `linkOnly`); a provider failure revokes the minted link and adds an "email_failed" row.
 */
type EmailLinkResult = { success: true; recipientCount: number; payOnline: boolean } | (ActionError & { sendFailure?: SendFailureCategory });

export async function emailPayLink(input: z.input<typeof createSchema>): Promise<EmailLinkResult> {
  const user = await requireAuth();
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) return { error: "Invalid request." };
  const { slug, documentId, requestKey } = parsed.data;
  try {
    const { entity, profile } = await requireInvoicingEntity(slug);
    await requireInvoicingOwner(user.id, entity.name);
    const detail = await loadInvoiceDetail(entity.id, documentId, todayNY());
    if (!detail) throw new InvoicingRefusal("That invoice was not found.");
    if (detail.status !== "issued") return { error: "Only a final (issued) invoice can have its link e-mailed." };
    const client = await loadClient(entity.id, detail.clientId, { includeArchived: true });
    const to = client ? invoiceRecipients(client.contacts) : [];
    if (to.length === 0) return { error: SEND_FAILURE_MESSAGES.no_recipients, sendFailure: "no_recipients" };
    const preflight = emailPreflight(process.env);
    if (!preflight.ok) return { error: SEND_FAILURE_MESSAGES.not_configured, sendFailure: "not_configured" };
    const settings = await loadPaySettings(entity.id);
    if (settings.status !== "ok") return { error: PAY_FEATURE_NOT_SET_UP };
    const env = payEnvironment(process.env);
    if (!env.baseUrl) return { error: env.baseUrlProblem === "invoice_public_base_url_invalid" ? INVOICE_PUBLIC_BASE_URL_INVALID_MESSAGE : NO_BASE_URL };
    const source = await loadInvoicePdfSource(documentId);
    if (source.status !== "ok" || source.entityId !== entity.id) throw new InvoicingRefusal("That invoice was not found.");

    // Whether the link's page offers "Pay online" now (only for the button's wording; the page decides for itself on every visit).
    let payOnline = false;
    if (settings.stripePayEnabled) {
      let bankPending = true; // a failed check: say "View invoice" (fail closed on wording only)
      try {
        bankPending = (await loadBankPendingFor(entity.id, documentId, env.mode, todayNY())) !== null;
      } catch (err) {
        console.error("Bank payment status could not be read", err instanceof Error ? err.name : "UnknownError");
      }
      payOnline = payOnlineEligibility({ enabled: true, configured: env.configured, baseUrl: env.baseUrl, status: detail.status, balanceCents: detail.balanceCents, bankPending }).ok;
    }

    const now = new Date();
    const { token, tokenHash } = mintInvoiceToken();
    const minted = await store.mintAccessToken({
      entityId: entity.id,
      documentId,
      tokenHash,
      mintKey: `linkmail:${documentId}:${requestKey}`,
      purpose: "email",
      expiresAt: tokenExpiry(now, settings.publicTokenTtlDays),
      createdById: user.id,
      now,
      maxLive: MAX_LIVE_LINKS_PER_INVOICE,
    });
    const revokeUnsent = async () => {
      try {
        await store.revokeAccessTokenById({ entityId: entity.id, tokenId: minted.tokenId, userId: user.id, now: new Date() });
      } catch (revErr) {
        console.error("Unsent client link could not be revoked", revErr instanceof Error ? revErr.name : "UnknownError");
      }
    };
    const pdf = source.input;
    const email = buildInvoiceLinkEmail({
      displayNumber: pdf.displayNumber ?? "",
      businessName: pdf.business.dbaName?.trim() || pdf.business.name,
      totalText: formatCents(pdf.totalCents),
      balanceText: formatCents(pdf.balanceCents),
      dueText: pdf.dueText,
      footerText: pdf.footerText,
      linkUrl: invoiceLinkUrl(env.baseUrl, token),
      payOnline,
    });
    if (!email) {
      await revokeUnsent();
      return { error: NO_BASE_URL };
    }
    const replyTo = profile.replyToEmail && isSendableAddress(profile.replyToEmail.trim()) ? profile.replyToEmail.trim() : undefined;
    try {
      await sendEmail({ from: preflight.from, to, subject: email.subject, html: email.html, text: email.text, replyTo, idempotencyKey: `invoice-link-send/${documentId}/${requestKey}` });
    } catch (err) {
      console.error("Invoice link e-mail failed", emailFailureCode(err));
      await revokeUnsent();
      try {
        await store.recordSendFailure({ entityId: entity.id, userId: user.id, documentId, category: "provider_error" });
      } catch (logErr) {
        console.error("Invoice e-mail failure row failed", logErr instanceof Error ? logErr.name : "UnknownError");
      }
      pages(slug, documentId);
      return { error: "The e-mail service refused or failed to send the link, so it was not delivered. Try again.", sendFailure: "provider_error" };
    }
    let sendCount: number;
    try {
      ({ sendCount } = await store.markInvoiceSent({ entityId: entity.id, userId: user.id, documentId, recipientCount: to.length, at: new Date(), payLink: payOnline, linkOnly: true }));
    } catch (err) {
      console.error("Invoice link sent, but recording it failed", err instanceof Error ? err.name : "UnknownError");
      return { error: "The link was e-mailed, but recording the send failed. Reload the page before sending again." };
    }
    await audit(user.id, "invoicing_paylink_email", { entityId: entity.id, documentId, tokenId: minted.tokenId, recipientCount: to.length, sendNumber: sendCount, payLink: payOnline });
    pages(slug, documentId);
    return { success: true, recipientCount: to.length, payOnline };
  } catch (err) {
    return { error: userMessageFor(err) };
  }
}
