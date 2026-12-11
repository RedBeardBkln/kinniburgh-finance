// Render checks for the /budgets line detail dialog body (static markup from a payload, no loading effect).
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));
vi.mock("@/actions/budget-line-detail", () => ({ loadBudgetLineDetail: async () => ({ ok: false, error: "x" }) }));
vi.mock("@/actions/budgets", () => ({ updateBudgetLine: async () => ({ success: true }) }));
vi.mock("@/actions/transactions", () => ({ updateTransactionTags: async () => undefined }));
vi.mock("@/actions/tags", () => ({ createTag: async () => ({}) }));
vi.mock("@/actions/tag-rules", () => ({ createTagRule: async () => ({}) }));
vi.mock("@/components/transactions/inline-tag-cell", () => ({
  InlineTagCell: (p: { transactionId: string }) => `[tag-editor ${p.transactionId}]`,
}));

import { BudgetLineDetailBody, BudgetLineDetailDialog } from "@/components/budgets/budget-line-detail-dialog";
import type { BudgetLineDetail } from "@/lib/budget-line-detail-view";
import type { Suggestion } from "@/lib/budget-suggestion";

(globalThis as unknown as { React: typeof React }).React = React;

const history: Suggestion = {
  kind: "history",
  amountCents: 21_500,
  confidence: "medium",
  headline: "Your history suggests about $215 a month.",
  basis: ["Median of the last 6 complete months: $210.00", "Rounded up to the next $5."],
  comparison: "Current budget: $150.00. The suggestion is $65.00 higher.",
  weeklyNote: null,
};

function detail(over: Partial<BudgetLineDetail> = {}): BudgetLineDetail {
  return {
    line: {
      entityId: "ent-p",
      tagId: "t-groc",
      period: "2026-12",
      periodLabel: "December 2026",
      label: "Food & Drink / Groceries",
      shortName: "Groceries",
      accountName: "Checking",
      entityName: "Personal",
      isAllEntities: false,
      frequency: "monthly",
      resolvedCents: 15_000,
      rawCents: 15_000,
      hasChildren: false,
      recurringLinked: false,
      carriedFromLabel: null,
      carriedNote: null,
    },
    transactions: {
      status: "ok",
      data: {
        groups: [
          {
            lineId: "L1",
            lineLabel: "Food & Drink / Groceries",
            depth: 0,
            subtotalCents: 8_000,
            includesNested: false,
            rows: [
              { id: "tx1", day: "2026-12-04", payee: "Online Xfer Transfer to CK x****", account: "Checking", entity: null, cents: 10_000, refund: false, pending: true, tagIds: ["t-groc"], tagPaths: [] },
              { id: "tx2", day: "2026-12-02", payee: "Market", account: "Checking", entity: null, cents: -2_000, refund: true, pending: false, tagIds: ["t-groc"], tagPaths: [] },
            ],
          },
        ],
        totalCents: 8_000,
        rowsSumCents: 8_000,
        reconciles: true,
        pendingCount: 1,
        notCountedCount: 2,
        otherEntityNote: null,
      },
    },
    average: {
      status: "ok",
      data: { startDay: "2026-09-13", endDay: "2026-12-11", days: 90, shortHistory: false, historyStartDay: "2025-01-01", totalCents: 60_000, perCadenceCents: 20_292, cadence: "month", monthlyCents: 20_292, lumpy: false },
    },
    yearOverYear: { status: "ok", data: { kind: "not_yet", message: "Available once a year of history exists (from March 2027)" } },
    suggestion: { status: "ok", data: history },
    monthsChecked: [
      { label: "June 2026", cents: null },
      { label: "July 2026", cents: 21_000 },
    ],
    ...over,
  };
}

const noop = () => {};
const render = (d: BudgetLineDetail) => renderToStaticMarkup(<BudgetLineDetailBody detail={d} allTags={[]} onTagSaved={noop} onApplied={noop} />);

describe("the line detail body", () => {
  it("renders the rows with calendar-day dates, chips, the tag editor and no account digits", () => {
    const html = render(detail());
    expect(html).toContain("Dec 4");
    expect(html).toContain("Dec 2");
    expect(html).toContain("Pending");
    expect(html).toContain("Refund");
    expect(html).toContain("-$20.00");
    expect(html).toContain("[tag-editor tx1]");
    expect(html).toContain("Rows add up to $80.00 = this line&#x27;s Spent.");
    expect(html).toContain("2 rows in this category are not");
    expect(html).not.toMatch(/x\d{4}/);
  });

  it("shows the YoY not-yet message verbatim and the 90-day average", () => {
    const html = render(detail());
    expect(html).toContain("Available once a year of history exists (from March 2027)");
    expect(html).toContain("$202.92");
    expect(html).toContain("a month over the");
  });

  it("an available YoY shows the figures with a muted 'Tracked since' line; a not-yet YoY shows its note", () => {
    const html = render(
      detail({
        yearOverYear: {
          status: "ok",
          data: {
            kind: "available",
            historyStartDay: "2025-05-08",
            currentLabel: "December 2026 through Dec 11",
            currentCents: 10_000,
            priorLabel: "December 2025 through Dec 11",
            priorCents: 4_000,
            deltaCents: 6_000,
            pct: 150,
            changeText: "Up $60.00 (+150%)",
            last90: null,
          },
        },
      })
    );
    expect(html).toContain("Tracked since May 8, 2025");
    expect(html).toContain("Up $60.00 (+150%)");
    const nyHtml = render(
      detail({
        yearOverYear: {
          status: "ok",
          data: {
            kind: "not_yet",
            message: "Available once a year of history exists (from May 2027)",
            note: "Some of this line's spending is on an account first tracked on Apr 12, 2026.",
          },
        },
      })
    );
    expect(nyHtml).toContain("Available once a year of history exists (from May 2027)");
    expect(nyHtml).toContain("first tracked on Apr 12, 2026.");
    expect(nyHtml).not.toContain("Tracked since");
  });

  it("a net-refund average reads as a refund, not a negative spend", () => {
    const html = render(
      detail({
        average: {
          status: "ok",
          data: { startDay: "2026-09-13", endDay: "2026-12-11", days: 90, shortHistory: false, historyStartDay: "2025-01-01", totalCents: -500, perCadenceCents: -169, cadence: "month", monthlyCents: -169, lumpy: false },
        },
      })
    );
    expect(html).toContain("A net refund of about");
    expect(html).toContain("$1.69");
    expect(html).not.toContain("-$1.69");
  });

  it("unavailable sections say Unavailable and never show $0.00", () => {
    const un = { status: "unavailable" as const, message: "Unavailable: transactions could not be read." };
    const html = render(detail({ transactions: un, average: un, yearOverYear: un, monthsChecked: [], suggestion: { status: "ok", data: { kind: "unavailable", message: "Unavailable: transactions could not be read.", historyNote: null } } }));
    expect((html.match(/>Unavailable</g) ?? []).length).toBe(3);
    expect(html).not.toContain("$0.00");
    expect(html).not.toContain("Use this amount");
  });

  it("a history suggestion that differs from the budget offers Use this amount", () => {
    const html = render(detail());
    expect(html).toContain("Your history suggests about $215 a month.");
    expect(html).toContain("Confidence: medium");
    expect(html).toContain("Use this amount");
    expect(html).toContain("not tracked");
  });

  it("no button for no data, recurring, seasonal or an equal amount", () => {
    const none: Suggestion = { kind: "none", message: "Not enough history yet: a suggestion needs at least 3 complete months or 60 days of tracked transactions (tracked since Mar 4, 2026).", historyNote: null };
    const noneHtml = render(detail({ suggestion: { status: "ok", data: none } }));
    expect(noneHtml).toContain("Not enough history yet");
    expect(noneHtml).not.toContain("Use this amount");

    const rec: Suggestion = { kind: "recurring", message: "This line's budget is the total of its 1 linked recurring expense, $15.00 a month; changing those changes it.", historyNote: "Your history suggests about $20 a month." };
    const recHtml = render(detail({ suggestion: { status: "ok", data: rec }, line: { ...detail().line, recurringLinked: true } }));
    expect(recHtml).toContain("linked recurring expense");
    expect(recHtml).not.toContain("Use this amount");

    const seasonal: Suggestion = { ...history, kind: "seasonal", headline: "The seasonal estimate for December 2026 is about $215." };
    expect(render(detail({ suggestion: { status: "ok", data: seasonal } }))).not.toContain("Use this amount");

    expect(render(detail({ line: { ...detail().line, resolvedCents: 21_500 } }))).not.toContain("Use this amount");
  });

  it("the dialog shell renders the title while loading, with the shared frame", () => {
    const html = renderToStaticMarkup(
      <BudgetLineDetailDialog bucket="personal" locator={{ entityId: "e", tagId: "t", period: "2026-12" }} title="Groceries" allTags={[]} returnFocusTo={null} onClose={noop} />
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("Groceries");
    expect(html).toContain("fixed inset-0");
    expect(html).toContain("max-w-2xl");
  });
});
