import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { TableScroll } from "@/components/ui/table-scroll";
import { formatBps, formatCents } from "@/lib/invoicing/money";
import { formatNyDateTime } from "@/lib/invoicing/state";
import type { RevisionView } from "@/lib/invoicing/revisions-build";

// "Previous versions" of a reopened / re-issued invoice (invoice-reopen-edit). Server component: every issued version the owner reopened,
// exactly as the client had it (lines, totals, dates, terms, title, PO, notes). Internal notes are shown to the owner only. On-page only:
// an old version is not re-rendered as a PDF (the profile text printed on it is not part of the saved copy).

const discountText = (kind: string | null, value: number | null): string | null => {
  if (!kind || value === null) return null;
  if (kind === "percent") return `${formatBps(value)}% off`;
  return `${formatCents(value)} off`;
};

export function InvoiceRevisions({ revisions, showInternal }: { revisions: RevisionView[]; showInternal: boolean }) {
  if (revisions.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Previous versions</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {revisions.map((r) => {
          const s = r.snapshot;
          const issued = s?.header.issueDate ?? "unknown date";
          return (
            <details key={r.id} className="rounded-md border p-3">
              <summary className="cursor-pointer text-sm">
                Version issued {issued}, reopened {formatNyDateTime(r.createdAt)}: total {formatCents(r.totalCents)}, {formatCents(r.allocatedCents)} applied,{" "}
                {r.linksRevoked} {r.linksRevoked === 1 ? "link" : "links"} revoked. Reason: {r.reason}
              </summary>
              {s === null ? (
                <p className="mt-2 text-sm text-muted-foreground">This version could not be read.</p>
              ) : (
                <div className="mt-3 space-y-3 text-sm">
                  <div className="grid gap-1 sm:grid-cols-3">
                    <div>Issue date: {s.header.issueDate ?? "—"}</div>
                    <div>Due: {s.header.netDays && s.header.netDays > 0 ? `${s.header.dueDate ?? ""} (net ${s.header.netDays})` : s.header.termsLabel}</div>
                    <div>Number: {s.header.displayNumber ?? r.displayNumber}</div>
                    {s.header.title ? <div className="sm:col-span-3">Title: {s.header.title}</div> : null}
                    {s.header.poNumber ? <div>PO: {s.header.poNumber}</div> : null}
                  </div>
                  <TableScroll>
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b text-left text-xs text-muted-foreground">
                          <th className="py-2">Description</th>
                          <th className="text-right">Qty</th>
                          <th className="text-right">Rate</th>
                          <th className="text-right">Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {s.lines.map((l) => (
                          <tr key={l.sortOrder} className="border-b last:border-0 align-top">
                            <td className="py-2">
                              {l.description}
                              {l.workDate ? <span className="block text-xs text-muted-foreground">Work date {l.workDate}</span> : null}
                              {discountText(l.discountKind, l.discountValue) ? <span className="block text-xs text-muted-foreground">{discountText(l.discountKind, l.discountValue)}</span> : null}
                            </td>
                            <td className="text-right">
                              {l.quantity}
                              {l.unit ? ` ${l.unit}` : ""}
                            </td>
                            <td className="text-right">{formatCents(l.unitPriceCents)}</td>
                            <td className="text-right">{formatCents(l.lineTotalCents)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </TableScroll>
                  <dl className="ml-auto max-w-xs space-y-1">
                    <div className="flex justify-between">
                      <dt>Subtotal</dt>
                      <dd>{formatCents(s.header.subtotalCents)}</dd>
                    </div>
                    {s.header.discountCents > 0 ? (
                      <div className="flex justify-between">
                        <dt>Discount</dt>
                        <dd>-{formatCents(s.header.discountCents)}</dd>
                      </div>
                    ) : null}
                    <div className="flex justify-between border-t pt-1 font-semibold">
                      <dt>Total</dt>
                      <dd>{formatCents(s.header.totalCents)}</dd>
                    </div>
                  </dl>
                  {s.header.notes ? <p className="whitespace-pre-line text-muted-foreground">Notes: {s.header.notes}</p> : null}
                  {showInternal && s.header.internalNotes ? <p className="whitespace-pre-line text-muted-foreground">Internal notes: {s.header.internalNotes}</p> : null}
                </div>
              )}
            </details>
          );
        })}
      </CardContent>
    </Card>
  );
}
