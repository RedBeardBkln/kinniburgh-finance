"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { MODAL_OVERLAY, modalPanelClass } from "@/components/ui/modal-frame";
import { cn } from "@/lib/utils";
import { reopenInvoice, restoreIssuedVersion } from "@/actions/invoices";
import { MAX_REOPEN_REASON } from "@/lib/invoicing/constants";
import { formatCents } from "@/lib/invoicing/money";
import { ErrorLine, Field, INPUT } from "@/components/invoicing/shared";

// "Reopen for editing" on an issued invoice (owner only; invoice-reopen-edit). Every value shown here was decided on the server (link
// count, amount applied, the bank-payment and Stripe page warnings, whether the database update exists); the server re-checks all of
// it in the action. Reopening revokes every client link and saves the issued version in one transaction; the invoice keeps its number.

export interface ReopenInfo {
  displayNumber: string;
  /** The invoice's updatedAt (ISO), so a stale page cannot reopen a changed invoice. */
  updatedAt: string;
  /** Live client links that will stop working; null when client links are not set up. */
  liveLinkCount: number | null;
  appliedCents: number;
  /** Why Reopen is not possible right now (a bank payment is processing, its status is unreadable, or the database update is missing). */
  blockedReason: string | null;
  /** A client's Stripe payment page that may still be open (NY time text), or null. */
  checkoutWarning: string | null;
}

export function ReopenInvoiceButton({ slug, documentId, info }: { slug: string; documentId: string; info: ReopenInfo }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="outline" disabled={info.blockedReason !== null} title={info.blockedReason ?? undefined} onClick={() => setOpen(true)}>
        Reopen for editing
      </Button>
      {open ? <ReopenDialog slug={slug} documentId={documentId} info={info} onCancel={() => setOpen(false)} /> : null}
    </>
  );
}

function linkSentence(n: number | null): string {
  if (n === null) return "Client links are not set up.";
  if (n === 0) return "No client link is active.";
  return `${n} client ${n === 1 ? "link" : "links"} will stop working immediately. The client will need a new e-mail (or a new link) after you re-issue.`;
}

export function ReopenDialog({ slug, documentId, info, onCancel }: { slug: string; documentId: string; info: ReopenInfo; onCancel: () => void }) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onReopen() {
    setBusy(true);
    setError(null);
    try {
      const r = await reopenInvoice({ slug, documentId, expectedUpdatedAt: info.updatedAt, reason });
      if ("error" in r) {
        setError(r.error);
        return;
      }
      onCancel();
      router.refresh();
    } catch {
      setError("Something went wrong and nothing was changed. Reload the page and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={MODAL_OVERLAY} role="dialog" aria-modal="true" aria-label="Reopen invoice">
      <div className={cn(modalPanelClass("md"), "space-y-4 bg-background p-5 shadow-lg")}>
        <h2 className="text-base font-semibold">Reopen invoice {info.displayNumber} for editing?</h2>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          <li>{linkSentence(info.liveLinkCount)}</li>
          {info.appliedCents > 0 ? <li>{formatCents(info.appliedCents)} is already applied to this invoice; the new total cannot be lower than that.</li> : null}
          {info.checkoutWarning ? <li>{info.checkoutWarning}</li> : null}
          <li>While reopened, the invoice cannot be paid or e-mailed until you re-issue it (you can still void it). It keeps number {info.displayNumber}.</li>
        </ul>
        <Field label="Reason" hint="Kept with the saved copy of this version; not shown to the client.">
          <textarea className={INPUT} rows={2} maxLength={MAX_REOPEN_REASON} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <ErrorLine message={error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => void onReopen()} disabled={busy || reason.trim() === "" || info.blockedReason !== null}>
            {busy ? "Working…" : "Reopen"}
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * "Discard changes" on a reopened invoice (owner only; owner answer Q6): restores the saved issued version and makes it final again under
 * the same number. The values shown were decided on the server; the action re-checks everything.
 */
export function DiscardChangesButton({ slug, documentId, displayNumber, updatedAt, issuedOn, issuedTotalCents }: { slug: string; documentId: string; displayNumber: string; updatedAt: string; issuedOn: string; issuedTotalCents: number }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onRestore() {
    setBusy(true);
    setError(null);
    try {
      const r = await restoreIssuedVersion({ slug, documentId, expectedUpdatedAt: updatedAt });
      if ("error" in r) {
        setError(r.error);
        return;
      }
      setOpen(false);
      router.refresh();
    } catch {
      setError("Something went wrong and nothing was changed. Reload the page and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Discard changes
      </Button>
      {open ? (
        <div className={MODAL_OVERLAY} role="dialog" aria-modal="true" aria-label="Discard changes">
          <div className={cn(modalPanelClass("md"), "space-y-4 bg-background p-5 shadow-lg")}>
            <h2 className="text-base font-semibold">Discard your changes?</h2>
            <p className="text-sm">
              Discard your changes and restore invoice {displayNumber} exactly as issued on {issuedOn} (total {formatCents(issuedTotalCents)})? It becomes final again under the same number. Client
              links stay revoked: send the invoice again or create a new link if the client needs one.
            </p>
            <ErrorLine message={error} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
                Cancel
              </Button>
              <Button onClick={() => void onRestore()} disabled={busy}>
                {busy ? "Working…" : "Discard changes"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
