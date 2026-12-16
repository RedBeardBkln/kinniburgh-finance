"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { MODAL_OVERLAY, modalPanelClass } from "@/components/ui/modal-frame";
import { cn } from "@/lib/utils";
import { createPayLink, emailPayLink, replacePayLink, revokePayLinks } from "@/actions/invoice-links";
import { ErrorLine, OkLine, useRunner } from "@/components/invoicing/shared";
import { newRequestKey } from "@/lib/invoicing/request-key";
import { formatNyDateTime } from "@/lib/invoicing/state";
import type { LinkView } from "@/lib/invoicing/pay-build";

// "Client link" on an issued invoice (owner actions; everyone signed in sees the list read-only). A new link's URL is shown ONCE, in this
// dialog, from the action's answer: only the token's hash is stored, so the URL is never in the page data and cannot be shown again.
// Revoking stops every link of this invoice at once (e-mailed ones included). "Email link to client" mints a new link on the server and
// e-mails it straight to the client's contacts ticked "Receives invoices" (no PDF attached); its URL never reaches this browser.

const PURPOSE: Record<string, string> = { email: "Sent by e-mail", manual: "Made by you" };

function stateOf(l: LinkView): string {
  if (l.revokedAt) return "Revoked";
  if (!l.live) return "Expired";
  return "Active";
}

export function PayLinksCard({
  slug,
  documentId,
  links,
  canEdit,
  issued,
  recipients = [],
  emailReady = false,
  payOnlineNow = false,
}: {
  slug: string;
  documentId: string;
  links: LinkView[];
  canEdit: boolean;
  issued: boolean;
  /** The client's contacts ticked "Receives invoices" (decided on the server). */
  recipients?: string[];
  /** Whether invoice e-mail is set up (INVOICE_EMAIL_FROM etc.; decided on the server). */
  emailReady?: boolean;
  /** Whether the link's page offers Pay online right now (wording only; the server decides again when it sends). */
  payOnlineNow?: boolean;
}) {
  const { pending, error, ok, run, setError, setOk } = useRunner();
  const [shownUrl, setShownUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [mailOpen, setMailOpen] = useState(false);
  const [mailKey, setMailKey] = useState("");
  const mailBlocked = !emailReady
    ? "E-mail is not set up yet (INVOICE_EMAIL_FROM is not set in Vercel, or is not an address on the verified domain)."
    : recipients.length === 0
      ? "No contact of this client is ticked \"Receives invoices\"."
      : null;
  const live = links.filter((l) => l.live).length;

  const mint = (replace: boolean) =>
    run(() => (replace ? replacePayLink : createPayLink)({ slug, documentId, requestKey: newRequestKey() }), {
      onSuccess: (r) => {
        if ("url" in r && typeof r.url === "string") {
          setCopied(false);
          setShownUrl(r.url);
        }
      },
    });

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        A client link opens this invoice (and its PDF) without signing in, and offers &quot;Pay online&quot; while online payments are on. Each e-mail you send carries
        its own link. {live === 0 ? "No link is active." : `${live} link${live === 1 ? " is" : "s are"} active.`}
      </p>
      {links.length > 0 ? (
        <ul className="space-y-1 text-sm">
          {links.slice(0, 20).map((l) => (
            <li key={l.id} className="flex flex-wrap justify-between gap-x-4 gap-y-0.5 border-b py-1 last:border-0">
              <span>
                {PURPOSE[l.purpose] ?? l.purpose}, {formatNyDateTime(l.createdAt)} <span className="text-xs text-muted-foreground">({stateOf(l)})</span>
              </span>
              <span className="text-xs text-muted-foreground">
                {l.revokedAt ? `revoked ${formatNyDateTime(l.revokedAt)}` : `valid until ${formatNyDateTime(l.expiresAt)}`}
                {l.firstViewedAt ? `; first opened ${formatNyDateTime(l.firstViewedAt)}, ${l.viewCount} view${l.viewCount === 1 ? "" : "s"}` : "; not opened yet"}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {canEdit && issued ? (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={pending}
            onClick={() => {
              setError(null);
              setMailKey(newRequestKey());
              setMailOpen(true);
            }}
          >
            Email link to client
          </Button>
          <Button size="sm" variant="outline" disabled={pending} onClick={() => mint(false)}>
            Create link
          </Button>
          {live > 0 ? (
            <>
              <Button size="sm" variant="outline" disabled={pending} onClick={() => mint(true)}>
                Replace link
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={pending}
                onClick={() => {
                  if (window.confirm("Revoke every client link of this invoice? Links already e-mailed stop working at once.")) run(() => revokePayLinks({ slug, documentId }), { okMessage: "All client links were revoked." });
                }}
              >
                Revoke all links
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
      {mailOpen ? null : <ErrorLine message={error} />}
      <OkLine message={shownUrl || mailOpen ? null : ok} />
      {mailOpen ? (
        <div className={MODAL_OVERLAY} role="dialog" aria-modal="true" aria-label="Email link to client">
          <div className={cn(modalPanelClass("md"), "space-y-4 bg-background p-5 shadow-lg")}>
            <h2 className="text-base font-semibold">Email link to client</h2>
            {mailBlocked ? (
              <p className="text-sm text-yellow-800">{mailBlocked}</p>
            ) : (
              <div className="space-y-2 text-sm">
                <p>A new client link will be e-mailed to:</p>
                <ul className="list-disc space-y-0.5 pl-5">
                  {recipients.map((r) => (
                    <li key={r} className="break-all">
                      {r}
                    </li>
                  ))}
                </ul>
                <p className="text-xs text-muted-foreground">
                  The e-mail carries only the link (no PDF attached); the link opens this invoice and its PDF
                  {payOnlineNow ? " and offers \u201cPay online\u201d" : ""}. Earlier links keep working.
                </p>
                <p className="text-xs text-muted-foreground">Recipients come from the client&apos;s contacts ticked &quot;Receives invoices&quot;.</p>
              </div>
            )}
            <ErrorLine message={error} />
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" onClick={() => setMailOpen(false)} disabled={pending}>
                Cancel
              </Button>
              <Button
                disabled={pending || mailBlocked !== null}
                onClick={() =>
                  run(
                    async () => {
                      const r = await emailPayLink({ slug, documentId, requestKey: mailKey });
                      if ("error" in r) setMailKey(newRequestKey()); // a retry is a new send attempt
                      return r;
                    },
                    {
                      onSuccess: (r) => {
                        setMailOpen(false);
                        const n = "recipientCount" in r ? r.recipientCount : recipients.length;
                        setOk(`The invoice link was e-mailed to ${n} recipient${n === 1 ? "" : "s"}.`);
                      },
                    }
                  )
                }
              >
                {pending ? "Sending\u2026" : "Send link"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {shownUrl ? (
        <div className={MODAL_OVERLAY} role="dialog" aria-modal="true" aria-label="New client link">
          <div className={cn(modalPanelClass("md"), "space-y-4 bg-background p-5 shadow-lg")}>
            <h2 className="text-base font-semibold">New client link</h2>
            <p className="text-sm">Copy it now: for security it is shown only this once. Anyone with the link can view this invoice.</p>
            <input readOnly value={shownUrl} className="w-full rounded-md border border-input bg-muted px-3 py-2 font-mono text-xs" onFocus={(e) => e.currentTarget.select()} aria-label="Client link" />
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  navigator.clipboard
                    .writeText(shownUrl)
                    .then(() => setCopied(true))
                    .catch(() => setCopied(false));
                }}
              >
                {copied ? "Copied" : "Copy"}
              </Button>
              <a href={shownUrl} target="_blank" rel="noopener noreferrer" className="inline-flex h-9 items-center rounded-md border border-input bg-background px-3 text-sm font-medium hover:bg-accent">
                Open
              </a>
              <Button onClick={() => setShownUrl(null)}>Done</Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
