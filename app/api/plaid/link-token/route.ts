import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { getPlaidClient } from "@/lib/plaid";
import { decrypt } from "@/lib/encrypt";
import { NextResponse } from "next/server";
import { Products, CountryCode } from "plaid";

function plaidErrorMessage(err: unknown): { status: number; code: string | null; message: string } {
  const response = (err as { response?: { status?: number; data?: { error_code?: string; error_message?: string; display_message?: string | null } } })?.response;
  const status = response?.status ?? 500;
  const data = response?.data;
  return {
    status,
    code: data?.error_code ?? null,
    message:
      data?.display_message ??
      data?.error_message ??
      (err instanceof Error ? err.message : "Plaid request failed"),
  };
}

/**
 * Resolves the public origin from forwarded headers. Vercel route handlers
 * see req.url on an internal host; x-forwarded-host/host carries the real
 * custom domain (e.g. bananastand.ericandeva.com), which is what OAuth
 * redirect URIs must match in the Plaid dashboard.
 */
function publicOrigin(req: Request): string {
  const forwardedHost = req.headers.get("x-forwarded-host");
  const host = forwardedHost ?? req.headers.get("host");
  const proto =
    req.headers.get("x-forwarded-proto") ??
    (host?.startsWith("localhost") || host?.startsWith("127.") ? "http" : "https");
  if (host) return `${proto}://${host}`;
  return new URL(req.url).origin;
}

export async function GET(req: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const itemId = searchParams.get("itemId");

  let accessToken: string | undefined;
  if (itemId) {
    const plaidItem = await db.plaidItem.findUnique({
      where: { itemId },
      select: { accessTokenEncrypted: true },
    });
    // Reject itemIds that don't exist. Deliberately NOT requiring at least
    // one mapped Account here (unlike app/api/plaid/sync/[itemId]/route.ts) —
    // a zero-account item (e.g. the "Accounts pending mapping" resume flow's
    // re-auth fallback) must still be able to open an update-mode Link
    // session. The route is already fully auth()-gated and itemId must
    // correspond to a real PlaidItem row either way, so this doesn't newly
    // expose anything.
    if (!plaidItem) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    accessToken = decrypt(plaidItem.accessTokenEncrypted);
  }

  const origin = publicOrigin(req);
  const webhookUrl = `${origin}/api/plaid/webhook`;
  const redirectUri = `${origin}/accounts/connect`;

  const baseRequest = {
    user: { client_user_id: session.user.id! },
    client_name: "Banana Stand",
    country_codes: [CountryCode.Us],
    language: "en",
    webhook: webhookUrl,
    redirect_uri: redirectUri,
  };

  try {
    // Update mode (re-link, accessToken present) omits `products`. Consent for a
    // product the Item was not created with (Liabilities, for card statements) has
    // to be asked for explicitly with `additional_consented_products`; without it
    // Plaid answers liabilitiesGet with ADDITIONAL_CONSENT_REQUIRED no matter how
    // often the bank is re-linked. New connections require only Transactions and
    // ask for Liabilities CONSENT: listing Liabilities in `products` makes Plaid
    // refuse any login with no card or loan account ("No liability accounts",
    // e.g. a TD Bank business checking-only login). With consent, the sync's
    // liabilitiesGet still fetches card statement data where cards exist, and a
    // checking-only login answers NO_LIABILITY_ACCOUNTS, which the sync ignores.
    if (accessToken) {
      try {
        const response = await getPlaidClient().linkTokenCreate({
          ...baseRequest,
          access_token: accessToken,
          additional_consented_products: [Products.Liabilities],
        });
        return NextResponse.json({ linkToken: response.data.link_token });
      } catch (consentErr) {
        // An institution that cannot take the extra consent must still be re-linkable
        // for transactions: retry the plain update-mode token below.
        const c = plaidErrorMessage(consentErr);
        console.warn("[plaid/link-token] update mode without Liabilities consent", { status: c.status, code: c.code });
      }
    }

    const response = await getPlaidClient().linkTokenCreate({
      ...baseRequest,
      products: accessToken ? undefined : [Products.Transactions],
      additional_consented_products: accessToken ? undefined : [Products.Liabilities],
      access_token: accessToken,
    });

    return NextResponse.json({ linkToken: response.data.link_token });
  } catch (err) {
    const { status, code, message } = plaidErrorMessage(err);
    console.error("[plaid/link-token] failed", { status, code, message });

    // If the combined product list fails (some production institutions don't
    // support Liabilities in the same flow as Transactions), retry with
    // Transactions only — statement data then arrives on a later re-link
    // for institutions that do support it.
    if (!accessToken) {
      try {
        const fallback = await getPlaidClient().linkTokenCreate({
          user: { client_user_id: session.user.id! },
          client_name: "Banana Stand",
          products: [Products.Transactions],
          country_codes: [CountryCode.Us],
          language: "en",
          webhook: webhookUrl,
          redirect_uri: redirectUri,
        });
        console.warn("[plaid/link-token] fell back to Transactions-only", { originalCode: code });
        return NextResponse.json({ linkToken: fallback.data.link_token, productsGranted: "transactions" });
      } catch (fallbackErr) {
        const fb = plaidErrorMessage(fallbackErr);
        console.error("[plaid/link-token] fallback also failed", { status: fb.status, code: fb.code, message: fb.message });
        return NextResponse.json(
          { error: fb.message, code: fb.code },
          { status: fb.status >= 400 && fb.status < 600 ? fb.status : 500 }
        );
      }
    }

    return NextResponse.json(
      { error: message, code },
      { status: status >= 400 && status < 600 ? status : 500 }
    );
  }
}