// invoice-reopen-edit: the Reopen button / dialog, the "Previous versions" card and the page wiring (static render + source checks).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/actions/invoices", () => ({ reopenInvoice: vi.fn(), duplicateInvoice: vi.fn(), voidInvoice: vi.fn() }));

import { InvoiceActions } from "@/components/invoicing/invoice-actions";
import { ReopenDialog, type ReopenInfo } from "@/components/invoicing/reopen-invoice";
import { InvoiceRevisions } from "@/components/invoicing/invoice-revisions";
import { buildRevisionSnapshot } from "@/lib/invoicing/revision";
import type { RevisionView } from "@/lib/invoicing/revisions-build";

(globalThis as unknown as { React: typeof React }).React = React;
const read = (f: string) => readFileSync(join(process.cwd(), f), "utf8");
const DOC = "33333333-3333-4333-8333-333333333333";
const info = (over: Partial<ReopenInfo> = {}): ReopenInfo => ({ displayNumber: "3105", updatedAt: "2026-12-07T12:00:00.000Z", liveLinkCount: 2, appliedCents: 40_000, blockedReason: null, checkoutWarning: null, ...over });

describe("Reopen for editing", () => {
  it("the owner sees the button on an issued invoice; the dialog states the link count, the applied floor and the number kept", () => {
    expect(renderToStaticMarkup(<InvoiceActions slug="ek-consulting" documentId={DOC} status="issued" canEdit voidBlockedReason={null} reopen={info()} />)).toContain("Reopen for editing");
    const h = renderToStaticMarkup(<ReopenDialog slug="ek-consulting" documentId={DOC} info={info()} onCancel={() => undefined} />);
    expect(h).toContain("Reopen invoice 3105 for editing?");
    expect(h).toContain("2 client links will stop working immediately.");
    expect(h).toContain("$400.00 is already applied to this invoice; the new total cannot be lower than that.");
    expect(h).toContain("It keeps number 3105.");
    expect(h).toContain("not shown to the client");
    expect(renderToStaticMarkup(<ReopenDialog slug="ek-consulting" documentId={DOC} info={info({ liveLinkCount: 0, appliedCents: 0 })} onCancel={() => undefined} />)).toContain("No client link is active.");
  });
  it("is disabled with the reason while a bank payment is processing", () => {
    const h = renderToStaticMarkup(<InvoiceActions slug="ek-consulting" documentId={DOC} status="issued" canEdit voidBlockedReason={null} reopen={info({ blockedReason: "A bank (ACH) payment for this invoice is still processing." })} />);
    expect(h).toMatch(/<button[^>]*disabled=""[^>]*title="A bank \(ACH\) payment for this invoice is still processing\."[^>]*>Reopen for editing/);
    expect(h).toContain("Reopen: A bank (ACH) payment");
  });
  it("Eva (not the owner) gets no Reopen, Duplicate or Void button", () => {
    const h = renderToStaticMarkup(<InvoiceActions slug="ek-consulting" documentId={DOC} status="issued" canEdit={false} voidBlockedReason={null} reopen={null} />);
    expect(h).not.toContain("Reopen");
    expect(h).not.toContain("<button");
    expect(h).toContain("Download PDF");
  });
  it("a reopened invoice offers Void to the owner (owner answer Q10) but never Reopen", () => {
    const h = renderToStaticMarkup(<InvoiceActions slug="ek-consulting" documentId={DOC} status="reopened" canEdit voidBlockedReason={null} reopen={info()} />);
    expect(h).toContain("Void invoice");
    expect(h).not.toContain("Reopen for editing");
  });
});

describe("Previous versions", () => {
  const snap = buildRevisionSnapshot({
    header: {
      clientId: "c", clientName: "Acme", billingModel: "general", title: "October", poNumber: null, issueDate: new Date("2026-11-01T00:00:00Z"), dueDate: null, netDays: 0,
      termsLabel: "Due upon receipt", notes: "Thanks", internalNotes: "owner-only note", subtotalCents: 55_000, discountKind: null, discountValue: null, discountCents: 0, totalCents: 55_000,
      includeRemitTo: false, showEin: false, number: 3105, displayNumber: "3105", issuedAt: null, sentAt: null, lastSentAt: null, sendCount: 1,
    },
    lines: [{ sortOrder: 0, description: "Travel", quantity: "1", unit: null, unitPriceCents: 5_000, discountKind: null, discountValue: null, lineTotalCents: 5_000, glCodeId: null, taxable: false, workDate: null, itemId: null, unitCostCents: null, markupBps: null, costTransactionId: null, receiptId: null, timeEntryIds: [] }],
    allocatedCents: 0,
  });
  const rev: RevisionView = { id: "r1", revision: 1, reason: "Client disputed travel", displayNumber: "3105", totalCents: 55_000, allocatedCents: 0, linksRevoked: 2, createdAt: "2026-12-07T15:00:00.000Z", snapshot: snap };
  it("shows each saved version with its lines, totals and reason; internal notes only for the owner", () => {
    const owner = renderToStaticMarkup(<InvoiceRevisions revisions={[rev]} showInternal />);
    expect(owner).toContain("Previous versions");
    expect(owner).toContain("Version issued 2026-11-01");
    expect(owner).toContain("Reason: Client disputed travel");
    expect(owner).toContain("Travel");
    expect(owner).toContain("$550.00");
    expect(owner).toContain("owner-only note");
    const eva = renderToStaticMarkup(<InvoiceRevisions revisions={[rev]} showInternal={false} />);
    expect(eva).toContain("Travel");
    expect(eva).not.toContain("owner-only note");
    expect(renderToStaticMarkup(<InvoiceRevisions revisions={[{ ...rev, snapshot: null }]} showInternal />)).toContain("This version could not be read.");
    expect(renderToStaticMarkup(<InvoiceRevisions revisions={[]} showInternal />)).toBe("");
  });
});

describe("page wiring", () => {
  const page = read("app/business/[slug]/invoices/[id]/page.tsx");
  it("the owner edits a reopened invoice in the editor in reopened mode; Previous versions and the reason-joined timeline are on the page", () => {
    expect(page).toMatch(/detail\.status === "reopened" && ctx\.owner\.allowed/);
    expect(page).toMatch(/mode=\{reopened \? "reopened" : "draft"\}/);
    expect(page).toContain("<InvoiceRevisions revisions={revisions} showInternal={ctx.owner.allowed} />");
    expect(page).toContain("eventLabel(e.kind, e.data, reasons, issuedDates)");
    expect(page).toContain("<DiscardChangesButton");
  });
});
