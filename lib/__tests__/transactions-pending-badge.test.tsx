import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

(globalThis as unknown as { React: typeof React }).React = React;

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));
vi.mock("@/actions/transactions", () => ({ deleteTransaction: async () => ({}) }));
vi.mock("@/actions/review-assignments", () => ({
  assignTransactions: async () => ({}),
  markAssigneeTagReviewed: async () => ({}),
  unassignTransaction: async () => ({}),
}));
vi.mock("@/components/transactions/inline-tag-cell", () => ({ InlineTagCell: () => null }));
vi.mock("@/components/transactions/inline-project-cell", () => ({ InlineProjectCell: () => null }));

import { TransactionsTable, type TxRow } from "@/components/transactions/transactions-table";

function row(id: string, pending: boolean | undefined): TxRow {
  return {
    id,
    postedAt: "2026-12-12T00:00:00.000Z",
    payeeRaw: "Payee " + id,
    payeeNormalized: null,
    description: null,
    amount: "6255.92",
    accountId: "acc",
    accountNickname: "LaunchTime Checking",
    accountMask: null,
    tagIds: [],
    projectId: null,
    transferPairId: null,
    pending,
  };
}

const render = (rows: TxRow[]) =>
  renderToStaticMarkup(<TransactionsTable transactions={rows} allTags={[]} allProjects={[]} />);

describe("Transactions table: Pending badge", () => {
  it("marks a transaction that has not cleared", () => {
    const html = render([row("a", true)]);
    expect(html).toContain(">Pending</span>");
    expect(html).toContain("Not cleared yet");
  });

  it("shows nothing for a posted transaction or when the flag is absent", () => {
    expect(render([row("b", false), row("c", undefined)])).not.toContain(">Pending</span>");
  });

  it("badges only the pending row in a mixed list", () => {
    const html = render([row("p", true), row("q", false)]);
    expect(html.match(/>Pending<\/span>/g)).toHaveLength(1);
  });
});
