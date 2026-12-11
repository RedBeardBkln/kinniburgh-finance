"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { BudgetEditModal } from "./budget-edit-modal";
import { deleteBudget, updateBudgetAdditionalAmount } from "@/actions/budgets";
import { FREQUENCY_LABELS } from "@/lib/recurring-expenses";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { BudgetLineEditor } from "./budget-line-editor";
import { formatUSD } from "@/lib/utils";
import { nestBudgetLines, type NestedBudgetRow } from "@/lib/budget-nesting";
import { formatSchedule, scheduleSortKey } from "@/lib/schedule-display";
import { endLineConfirmText, type LaterAddContext } from "@/lib/budget-first-edit-note";
import { TableScroll } from "@/components/ui/table-scroll";
import { RecurringTagSelect } from "@/components/forecast/recurring-tag-select";
import { ConvertToRecurringModal } from "./convert-to-recurring-modal";
import { BudgetLineDetailDialog } from "./budget-line-detail-dialog";
import {
  ancestorTags,
  convertBlockReason,
  defaultParentId,
  type ConvertParentLine,
  type ConvertRecurring,
} from "@/lib/budget-convert-recurring";

type RecurringExpenseSummary = {
  id: string;
  name: string;
  amountCents: number;
  frequency: string;
  monthlyEquivCents: number;
};

export interface SerializedBudgetLine {
  /** A real Budget id, or a synthetic `carried:...` key for a carried line. Only a React/Map key: never sent to an action. */
  id: string;
  entityId: string;
  /** "carried" = no row of its own this month; the figures are copied from `carriedFrom` until the first change. */
  source: "own" | "carried";
  carriedFrom: string | null;
  carriedFromLabel: string | null;
  /** Saved months AFTER the month shown that already hold this line (ending it removes them); null = could not be read. */
  laterSavedMonths: number | null;
  tagId: string;
  tagName: string;
  accountId: string;
  accountName: string;
  budgeted: number;
  /** The raw stored `Budget.budgeted` value — null when this line is in
   * auto-sum mode (blank). `budgeted` above is always the resolved/effective
   * amount; use `budgetedRaw` to prefill edit UIs so a blank line stays blank. */
  budgetedRaw: number | null;
  payDay: number | null;
  frequency: string;
  payDayOfWeek: number | null;
  biweeklyAnchorDate: string | null;
  payMonth: number | null;
  /** Amount due on each due date (annual / semi-annual / quarterly lines only). */
  annualAmountDue: number | null;
  /** Funding check for an annual / semi-annual / quarterly line; null for every other frequency. */
  annualStatus: {
    nextDueDate: string;
    accruedToDate: number;
    projectedAtDue: number;
    shortfall: number;
    requiredMonthly: number;
    isUnderfunded: boolean;
  } | null;
  rolloverAmount: number;
  effectiveBudget: number;
  actualSpend: number;
  remaining: number;
  percentUsed: number;
  isOverspent: boolean;
  recurringExpenses: RecurringExpenseSummary[];
  recurringMonthlySumCents: number;
  additionalAmountCents: number;
}

export interface AnnualReserveAlert {
  accountName: string;
  balance: number;
  balanceAsOf: string | null;
  /** What the account's annual, semi-annual and quarterly bills should have accrued by now. */
  reserved: number;
  shortfall: number;
}

export interface SerializedAccount {
  id: string;
  nickname: string;
  mask: string | null;
}

export interface SerializedTag {
  id: string;
  name: string;
  shortName: string;
  parentId: string | null;
}

interface BudgetPageClientProps {
  budgets: SerializedBudgetLine[];
  accounts: SerializedAccount[];
  tags: SerializedTag[];
  /** Every tagId with a budget line this period, across ALL entities — a tag
   * can only be budgeted by one entity per period household-wide, so this
   * (not just this entity's own `budgets`) drives the Add Budget Line
   * dropdown's exclusion list. */
  budgetedTagIdsAllEntities: string[];
  entityId: string;
  period: string;
  totalBudgeted: number;
  totalActual: number;
  /** Plain note under Total Spent when some spending sits outside every budget line (null = nothing to say). */
  spentNote?: string | null;
  /** One quiet notice when some lines of this month are carried forward (null = none). */
  carriedNotice?: string | null;
  totalRemaining: number;
  periodLabel: string;
  entityName: string;
  annualReserveAlerts: AnnualReserveAlert[];
  /** What the Add-line dialog needs to offer "Also add to later saved months" (null = do not offer it). */
  laterAdd?: LaterAddContext | null;
  /** Recurring expenses of the entities in view (with entity), for the Convert dialog's duplicate check. */
  recurringForConvert?: Array<ConvertRecurring & { entityId: string }>;
  /** The bucket in view (entity slug, or "taxes" for All Entities); the line detail dialog loads in the same view. */
  bucket: string;
}

interface BudgetRowForEdit {
  entityId: string;
  tagId: string;
  tagName: string;
  accountId: string;
  budgeted: string;
  payDay: number | null;
  frequency: string;
  payDayOfWeek: number | null;
  biweeklyAnchorDate: string | null;
  payMonth: number | null;
  annualAmountDue: string | null;
}

export function BudgetPageClient({
  budgets,
  accounts,
  tags,
  budgetedTagIdsAllEntities,
  entityId,
  period,
  totalBudgeted,
  totalActual,
  spentNote = null,
  carriedNotice = null,
  totalRemaining,
  periodLabel,
  entityName,
  annualReserveAlerts,
  laterAdd = null,
  recurringForConvert = [],
  bucket,
}: BudgetPageClientProps) {
  const router = useRouter();
  const [modal, setModal] = useState<
    | { type: "add" }
    | { type: "edit"; row: BudgetRowForEdit }
    | { type: "convert"; line: SerializedBudgetLine }
    | null
  >(null);
  const [sortBy, setSortBy] = useState<"alpha" | "due-date">("alpha");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [additionalEdits, setAdditionalEdits] = useState<Record<string, string>>({});
  const [savingAdditional, setSavingAdditional] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  // The line detail dialog (loaded on demand by the line's locator; never a Budget id).
  const [detail, setDetail] = useState<{ entityId: string; tagId: string; label: string; trigger: HTMLElement | null } | null>(null);

  function openDetail(b: SerializedBudgetLine, trigger: HTMLElement | null) {
    setDetail({ entityId: b.entityId, tagId: b.tagId, label: b.tagName, trigger });
  }

  // A tag can only be budgeted by one entity per period, household-wide —
  // once any entity has a budget line for a tag this period, it's off the
  // table for every other entity too (owner-confirmed 2026-09-16). Same-named
  // tags under different parents (e.g. "Personal / Electric" vs "Sudden
  // Valley / Electric") are already distinct rows with distinct ids/full
  // names, so filtering by tagId here never conflates them.
  const usedTagIds = new Set(budgetedTagIdsAllEntities);
  const availableTags = tags.filter((t) => !usedTagIds.has(t.id));

  const underfundedAnnual = budgets.filter((b) => b.annualStatus?.isUnderfunded);

  function toggleExpand(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  async function saveAdditional(line: SerializedBudgetLine, currentCents: number) {
    const budgetId = line.id;
    const raw = additionalEdits[budgetId];
    if (raw === undefined) return;
    const dollars = parseFloat(raw);
    if (isNaN(dollars) || dollars < 0) return;
    const cents = Math.round(dollars * 100);
    if (cents === currentCents) return;
    setSavingAdditional(budgetId);
    const result = await updateBudgetAdditionalAmount({ entityId: line.entityId, tagId: line.tagId, period }, cents);
    setSavingAdditional(null);
    if ("error" in result) {
      alert(result.error);
      router.refresh();
      return;
    }
    setAdditionalEdits((prev) => { const n = { ...prev }; delete n[budgetId]; return n; });
    router.refresh();
  }

  function onEdit(b: SerializedBudgetLine) {
    setModal({
      type: "edit",
      row: {
        entityId: b.entityId,
        tagId: b.tagId,
        tagName: b.tagName,
        accountId: b.accountId,
        // Prefill from the RAW stored value (blank when null/auto-sum), not
        // the resolved/effective amount — otherwise an unmodified Save would
        // silently freeze the auto-summed number in as an explicit override.
        budgeted: b.budgetedRaw !== null ? b.budgetedRaw.toFixed(2) : "",
        payDay: b.payDay,
        frequency: b.frequency,
        payDayOfWeek: b.payDayOfWeek,
        biweeklyAnchorDate: b.biweeklyAnchorDate,
        payMonth: b.payMonth,
        annualAmountDue: b.annualAmountDue !== null ? b.annualAmountDue.toFixed(2) : null,
      },
    });
  }

  // "End line" ends the line from this month on (owner decision: no one-month skip). The confirm says how many saved
  // later months go with it.
  function onDelete(b: SerializedBudgetLine) {
    if (!confirm(endLineConfirmText(b.tagName, periodLabel, b.laterSavedMonths))) return;
    setDeletingId(b.id);
    startTransition(async () => {
      const result = await deleteBudget({ entityId: b.entityId, tagId: b.tagId, period });
      setDeletingId(null);
      if ("error" in result) alert(result.error);
      router.refresh();
    });
  }

  // Group by account name, then sort within each group
  const byAccount = new Map<string, SerializedBudgetLine[]>();
  for (const b of budgets) {
    if (!byAccount.has(b.accountName)) byAccount.set(b.accountName, []);
    byAccount.get(b.accountName)!.push(b);
  }
  const sortFn = sortBy === "alpha"
    ? (a: SerializedBudgetLine, b: SerializedBudgetLine) => a.tagName.localeCompare(b.tagName)
    : (a: SerializedBudgetLine, b: SerializedBudgetLine) => {
        const [aGroup, aKey] = scheduleSortKey(a);
        const [bGroup, bKey] = scheduleSortKey(b);
        return aGroup - bGroup || aKey - bKey;
      };

  // A budget line whose tag's parent also has a budget line in the same
  // account nests under that parent's row instead of listing as a sibling
  // (e.g. HBO Max nests under Streaming when both are budgeted on the same
  // account). Only tags that are actually a parent/child *pair with budget
  // lines present* nest — an ancestor with no budget line of its own doesn't
  // pull its descendants up under it.
  const tagParentById = new Map(tags.map((t) => [t.id, t.parentId]));
  const tagShortNameById = new Map(tags.map((t) => [t.id, t.shortName]));
  const orderedByAccount = new Map<string, NestedBudgetRow<SerializedBudgetLine>[]>();
  for (const [key, lines] of byAccount) {
    orderedByAccount.set(
      key,
      nestBudgetLines(lines, (tagId) => tagParentById.get(tagId), sortFn)
    );
  }

  return (
    <>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold">Budget Report</h1>
            <p className="text-sm text-muted-foreground">
              {entityName} · {periodLabel}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex rounded-md border text-xs font-medium overflow-hidden">
              <button
                onClick={() => setSortBy("alpha")}
                className={`px-3 py-1.5 transition-colors ${sortBy === "alpha" ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}
              >
                A–Z
              </button>
              <button
                onClick={() => setSortBy("due-date")}
                className={`px-3 py-1.5 border-l transition-colors ${sortBy === "due-date" ? "bg-primary text-primary-foreground" : "hover:bg-muted"}`}
              >
                By Due Date
              </button>
            </div>
            <button
              onClick={() => setModal({ type: "add" })}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90"
            >
              + Add Budget Line
            </button>
          </div>
        </div>

        {carriedNotice && (
          <p
            data-testid="carried-notice"
            className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
          >
            {carriedNotice}
          </p>
        )}

        {/* Annual-bill funding warnings */}
        {(underfundedAnnual.length > 0 || annualReserveAlerts.length > 0) && (
          <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
            <p className="font-medium">⚠ Annual, semi-annual and quarterly bills that aren&apos;t fully funded</p>
            <ul className="list-disc space-y-1 pl-5">
              {underfundedAnnual.map((b) => (
                <li key={b.id}>
                  <span className="font-medium">{b.tagName}</span> ({formatSchedule(b)}): {formatUSD(b.budgeted)}/mo
                  builds to {formatUSD(b.annualStatus!.projectedAtDue)} but {formatUSD(b.annualAmountDue ?? 0)} is due{b.frequency === "semiannual" || b.frequency === "quarterly" ? " each time" : ""} —{" "}
                  {formatUSD(b.annualStatus!.shortfall)} short. Set aside at least{" "}
                  {formatUSD(b.annualStatus!.requiredMonthly)}/mo.
                </li>
              ))}
              {annualReserveAlerts.map((a) => (
                <li key={a.accountName}>
                  <span className="font-medium">{a.accountName}</span> holds {formatUSD(a.balance)}
                  {a.balanceAsOf ? ` (as of ${a.balanceAsOf})` : ""}, but its annual, semi-annual and quarterly bills should have accrued{" "}
                  {formatUSD(a.reserved)} by now — {formatUSD(a.shortfall)} short.
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Summary totals */}
        <div className="grid gap-4 sm:grid-cols-3">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">Total Budgeted</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{formatUSD(totalBudgeted)}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">Total Spent</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold text-destructive">
                {formatUSD(Math.abs(totalActual))}
              </p>
              {spentNote && <p className="mt-1 text-xs text-muted-foreground">{spentNote}</p>}
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium text-muted-foreground">Remaining</CardTitle>
            </CardHeader>
            <CardContent>
              <p className={`text-2xl font-bold ${totalRemaining < 0 ? "text-destructive" : "text-green-600"}`}>
                {formatUSD(totalRemaining)}
              </p>
            </CardContent>
          </Card>
        </div>

        {/* Per-account budget sections */}
        {[...byAccount.entries()].map(([accountName, lines]) => {
          const orderedLines = orderedByAccount.get(accountName) ?? lines.map((line) => ({ line, depth: 0 }));
          // Root-only sum (depth 0), reusing the same nested tree already
          // built for rendering — a root's resolved `budgeted` already
          // recursively includes every descendant, so this never double-counts.
          const accountTotal = orderedLines
            .filter((r) => r.depth === 0)
            .reduce((s, r) => s + r.line.budgeted, 0);
          return (
            <Card key={accountName}>
              <CardHeader>
                <CardTitle className="flex items-center justify-between">
                  <span>{accountName}</span>
                  <span className="text-sm font-normal text-muted-foreground">
                    {formatUSD(accountTotal)} budgeted
                  </span>
                </CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <TableScroll>
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b text-left text-muted-foreground">
                        <th className="px-4 py-2 font-medium max-md:sticky max-md:left-0 max-md:z-[1] max-md:bg-card">Category</th>
                        <th className="px-4 py-2 font-medium">Due Date</th>
                        <th className="px-4 py-2 font-medium text-right">Budgeted</th>
                        <th className="px-4 py-2 font-medium text-right">Rollover</th>
                        <th className="px-4 py-2 font-medium text-right">Effective</th>
                        <th className="px-4 py-2 font-medium text-right">Spent</th>
                        <th className="px-4 py-2 font-medium text-right">Remaining</th>
                        <th className="px-4 py-2 font-medium">%</th>
                        <th className="px-4 py-2 font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {orderedLines.map(({ line: b, depth }) => {
                        const hasRecurring = b.recurringExpenses.length > 0;
                        const isExpanded = expandedIds.has(b.id);
                        const additionalDollars = b.additionalAmountCents / 100;
                        const editVal = additionalEdits[b.id];
                        return (
                          <>
                            <tr
                              key={b.id}
                              className={`border-b ${hasRecurring && !isExpanded ? "" : "last:border-0"} hover:bg-muted/30 ${deletingId === b.id ? "opacity-50" : ""}`}
                            >
                              <td className="px-4 py-2 font-medium max-md:sticky max-md:left-0 max-md:z-[1] max-md:bg-card" style={depth > 0 ? { paddingLeft: `${16 + depth * 20}px` } : undefined}>
                                {/* Nested rows show just the leaf tag name (parent's full path is
                                    already shown one row up) prefixed with a connector glyph. */}
                                {depth > 0 && <span className="mr-1 text-muted-foreground">└</span>}
                                {hasRecurring && (
                                  <button
                                    type="button"
                                    onClick={() => toggleExpand(b.id)}
                                    aria-expanded={isExpanded}
                                    aria-label={`${isExpanded ? "Hide" : "Show"} recurring expenses for ${b.tagName}`}
                                    className="mr-1 hover:text-primary"
                                  >
                                    {isExpanded ? "▾" : "▸"}
                                  </button>
                                )}
                                {/* The line name opens the line's detail dialog (owner request 2026-12-11). */}
                                <button
                                  type="button"
                                  onClick={(e) => openDetail(b, e.currentTarget)}
                                  className="text-left text-primary underline-offset-2 hover:underline"
                                >
                                  {depth > 0 ? (tagShortNameById.get(b.tagId) ?? b.tagName) : b.tagName}
                                </button>
                                {hasRecurring && (
                                  <button
                                    type="button"
                                    onClick={() => toggleExpand(b.id)}
                                    aria-hidden="true"
                                    tabIndex={-1}
                                    className="ml-1 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary"
                                  >
                                    {b.recurringExpenses.length}
                                  </button>
                                )}
                                {b.source === "carried" && b.carriedFromLabel && (
                                  <span className="block text-[11px] font-normal text-muted-foreground">
                                    Carried from {b.carriedFromLabel}
                                  </span>
                                )}
                              </td>
                              <td className="px-4 py-2 text-muted-foreground">
                                {b.frequency !== "monthly" || b.payDay ? (
                                  <span className="text-foreground">{formatSchedule(b)}</span>
                                ) : (
                                  <span className="text-xs">—</span>
                                )}
                                {(b.frequency === "annual" || b.frequency === "semiannual" || b.frequency === "quarterly") && b.annualAmountDue !== null && (
                                  <span className="block text-xs">
                                    {formatUSD(b.annualAmountDue)} due{b.frequency === "semiannual" || b.frequency === "quarterly" ? " each time" : ""}
                                  </span>
                                )}
                                {b.annualStatus?.isUnderfunded && (
                                  <span
                                    className="block text-xs font-medium text-amber-700"
                                    title={`Needs at least ${formatUSD(b.annualStatus.requiredMonthly)}/mo`}
                                  >
                                    ⚠ Underfunded by {formatUSD(b.annualStatus.shortfall)}
                                  </span>
                                )}
                              </td>
                              <td className="px-4 py-2 text-right whitespace-nowrap">
                                {hasRecurring ? (
                                  <span className="tabular-nums text-sm font-medium">
                                    {formatUSD(b.budgeted)}
                                  </span>
                                ) : (
                                  <BudgetLineEditor
                                    locator={{ entityId: b.entityId, tagId: b.tagId, period }}
                                    currentBudgeted={b.budgeted}
                                    rawBudgeted={b.budgetedRaw}
                                  />
                                )}
                              </td>
                              <td className={`px-4 py-2 text-right whitespace-nowrap text-xs ${b.rolloverAmount < 0 ? "text-destructive" : b.rolloverAmount === 0 ? "text-muted-foreground" : "text-green-600"}`}>
                                {b.rolloverAmount === 0 ? "—" : formatUSD(b.rolloverAmount)}
                              </td>
                              <td className="px-4 py-2 text-right whitespace-nowrap">
                                {formatUSD(b.effectiveBudget)}
                              </td>
                              <td className="px-4 py-2 text-right whitespace-nowrap text-destructive">
                                <button
                                  type="button"
                                  onClick={(e) => openDetail(b, e.currentTarget)}
                                  aria-label={`Details for ${b.tagName}: spent ${formatUSD(Math.abs(b.actualSpend))}`}
                                  className="underline-offset-2 hover:underline"
                                >
                                  {formatUSD(Math.abs(b.actualSpend))}
                                </button>
                              </td>
                              <td className={`px-4 py-2 text-right whitespace-nowrap font-medium ${b.isOverspent ? "text-destructive" : ""}`}>
                                {formatUSD(b.remaining)}
                              </td>
                              <td className="px-4 py-2">
                                <div className="flex items-center gap-1.5">
                                  <div className="h-2 w-16 overflow-hidden rounded-full bg-muted">
                                    <div
                                      className={`h-full rounded-full ${b.isOverspent ? "bg-destructive" : "bg-primary"}`}
                                      style={{ width: `${Math.min(b.percentUsed, 100)}%` }}
                                    />
                                  </div>
                                  <span className="text-xs text-muted-foreground">
                                    {Math.round(b.percentUsed)}%
                                  </span>
                                </div>
                              </td>
                              <td className="px-4 py-2">
                                <div className="flex items-center gap-2">
                                  <button onClick={() => onEdit(b)} className="text-xs text-primary hover:underline">
                                    Edit
                                  </button>
                                  {ancestorTags(b.tagId, tags).length > 0 && (() => {
                                    const blocked = convertBlockReason(
                                      { tagId: b.tagId, frequency: b.frequency, budgetedRaw: b.budgetedRaw, recurringCount: b.recurringExpenses.length },
                                      tags
                                    );
                                    return (
                                      <button
                                        onClick={() => setModal({ type: "convert", line: b })}
                                        disabled={blocked !== null}
                                        title={blocked ?? "Make this line a recurring expense under a parent category"}
                                        className="text-xs text-primary hover:underline disabled:cursor-not-allowed disabled:text-muted-foreground disabled:no-underline"
                                      >
                                        Convert
                                      </button>
                                    );
                                  })()}
                                  <button
                                    onClick={() => onDelete(b)}
                                    disabled={deletingId === b.id}
                                    className="text-xs text-destructive hover:underline disabled:opacity-50"
                                  >
                                    End line
                                  </button>
                                </div>
                              </td>
                            </tr>

                            {hasRecurring && isExpanded && (
                              <tr key={`${b.id}-expanded`} className="border-b bg-muted/20">
                                <td colSpan={9} className="px-6 py-3">
                                  <div className="space-y-2">
                                    <p className="text-xs font-medium text-muted-foreground">Recurring expenses factored in:</p>
                                    <TableScroll>
                                      <table className="w-full text-xs">
                                        <thead>
                                          <tr className="text-muted-foreground">
                                            <th className="py-1 text-left font-medium">Expense</th>
                                            <th className="px-3 py-1 text-left font-medium">Frequency</th>
                                            <th className="py-1 text-right font-medium">Monthly equiv.</th>
                                            <th className="pl-3 py-1 text-left font-medium">Budget line</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {b.recurringExpenses.map((re) => (
                                            <tr key={re.id}>
                                              <td className="py-0.5">{re.name}</td>
                                              <td className="px-3 py-0.5 text-muted-foreground">
                                                {FREQUENCY_LABELS[re.frequency] ?? re.frequency}
                                                {re.frequency !== "monthly" && (
                                                  <span className="ml-1">({formatUSD(re.amountCents / 100)})</span>
                                                )}
                                              </td>
                                              <td className="py-0.5 text-right tabular-nums">
                                                {formatUSD(re.monthlyEquivCents / 100)}
                                              </td>
                                              <td className="pl-3 py-0.5">
                                                <RecurringTagSelect
                                                  expenseId={re.id}
                                                  expenseName={re.name}
                                                  currentTagId={b.tagId}
                                                  tags={tags}
                                                />
                                              </td>
                                            </tr>
                                          ))}
                                          <tr className="border-t font-medium">
                                            <td colSpan={2} className="py-1">Recurring subtotal</td>
                                            <td className="py-1 text-right tabular-nums">
                                              {formatUSD(b.recurringMonthlySumCents / 100)}
                                            </td>
                                            <td />
                                          </tr>
                                        </tbody>
                                      </table>
                                    </TableScroll>

                                    <div className="flex items-center gap-2 pt-1">
                                      <p className="text-xs text-muted-foreground">Additional buffer:</p>
                                      <div className="flex items-center gap-1">
                                        <span className="text-xs text-muted-foreground">$</span>
                                        <input
                                          type="number"
                                          min="0"
                                          step="0.01"
                                          value={editVal !== undefined ? editVal : additionalDollars.toFixed(2)}
                                          onChange={(e) =>
                                            setAdditionalEdits((prev) => ({ ...prev, [b.id]: e.target.value }))
                                          }
                                          onBlur={() => saveAdditional(b, b.additionalAmountCents)}
                                          onKeyDown={(e) => {
                                            if (e.key === "Enter") void saveAdditional(b, b.additionalAmountCents);
                                          }}
                                          className="w-24 rounded border px-1.5 py-0.5 text-xs focus:outline-none focus:ring-1 focus:ring-primary"
                                          disabled={savingAdditional === b.id}
                                        />
                                        {savingAdditional === b.id && (
                                          <span className="text-xs text-muted-foreground">Saving…</span>
                                        )}
                                      </div>
                                      <p className="text-xs font-medium">
                                        Total: {formatUSD((b.recurringMonthlySumCents / 100) + (editVal !== undefined ? (parseFloat(editVal) || 0) : additionalDollars))}
                                      </p>
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </>
                        );
                      })}
                    </tbody>
                  </table>
                </TableScroll>
              </CardContent>
            </Card>
          );
        })}

        {budgets.length === 0 && (
          <Card>
            <CardContent className="py-8 text-center text-muted-foreground">
              No budget lines found for {periodLabel}.{" "}
              <button
                onClick={() => setModal({ type: "add" })}
                className="text-primary hover:underline"
              >
                Add one now.
              </button>
            </CardContent>
          </Card>
        )}
      </div>

      {modal?.type === "add" && (
        <BudgetEditModal
          mode="add"
          accounts={accounts}
          tags={availableTags}
          entityId={entityId}
          period={period}
          laterAdd={laterAdd}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === "convert" && (() => {
        const line = modal.line;
        const parents = ancestorTags(line.tagId, tags);
        const sameEntity = budgets.filter((x) => x.entityId === line.entityId);
        const parentLines: Record<string, ConvertParentLine> = {};
        for (const x of sameEntity) {
          parentLines[x.tagId] = {
            budgeted: x.budgeted,
            additionalAmountCents: x.additionalAmountCents,
            recurringMonthlySumCents: x.recurringMonthlySumCents,
          };
        }
        const first = defaultParentId(parents, new Set(sameEntity.map((x) => x.tagId)));
        if (!first) return null;
        return (
          <ConvertToRecurringModal
            locator={{ entityId: line.entityId, tagId: line.tagId, period }}
            lineName={line.tagName}
            lineShortName={tags.find((t) => t.id === line.tagId)?.shortName ?? line.tagName}
            lineBudgeted={line.budgetedRaw ?? 0}
            periodLabel={periodLabel}
            laterSavedMonths={line.laterSavedMonths}
            parents={parents}
            defaultParentId={first}
            parentLines={parentLines}
            recurring={recurringForConvert.filter((r) => r.entityId === line.entityId)}
            onClose={() => setModal(null)}
          />
        );
      })()}

      {detail && (
        <BudgetLineDetailDialog
          key={`${detail.entityId}|${detail.tagId}|${period}`}
          bucket={bucket}
          locator={{ entityId: detail.entityId, tagId: detail.tagId, period }}
          title={detail.label}
          allTags={tags}
          returnFocusTo={detail.trigger}
          onClose={() => setDetail(null)}
        />
      )}

      {modal?.type === "edit" && (
        <BudgetEditModal
          mode="edit"
          budget={modal.row}
          accounts={accounts}
          entityId={entityId}
          period={period}
          onClose={() => setModal(null)}
        />
      )}
    </>
  );
}
