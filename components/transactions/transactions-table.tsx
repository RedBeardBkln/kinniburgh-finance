"use client";

import { useState, useRef, useCallback, useEffect, useTransition } from "react";
import Link from "next/link";
import { Prisma } from "@prisma/client";
import { deleteTransaction } from "@/actions/transactions";
import { assignTransactions, markAssigneeTagReviewed, unassignTransaction } from "@/actions/review-assignments";
import {
  assignmentChipLabel,
  assigneeFirstName,
  visibleChipKind,
  type AssignmentChipKind,
} from "@/lib/review-queue";
import { InlineTagCell } from "./inline-tag-cell";
import { InlineProjectCell } from "./inline-project-cell";
import { Card, CardContent } from "@/components/ui/card";
import { StickyNote } from "lucide-react";
import type { Route } from "next";
import { rowAnchorId, transactionDetailHref, transactionIdFromHash } from "@/lib/transactions-return-link";
import {
  HOVER_CARD_ID,
  TransactionHoverCard,
  type HoverCardAnchor,
  type HoverCardData,
} from "./transaction-hover-card";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TxRow {
  id: string;
  postedAt: string;
  payeeRaw: string | null;
  payeeNormalized: string | null;
  description: string | null;
  /** The user's note; null or blank = none. */
  notes?: string | null;
  /** Shown in the hover card. */
  pending?: boolean;
  amount: string;
  accountId: string;
  accountNickname: string;
  accountMask: string | null;
  tagIds: string[];
  projectId: string | null;
  transferPairId: string | null;
  /**
   * Own-account transfer leg: "paired" (both legs linked) or "one_sided" (the other account's side is not in the
   * records). Only the per-account view lists transfer rows. Omitted = derived from transferPairId.
   */
  transferKind?: "paired" | "one_sided" | null;
  /** Assignment chip to show under the payee (assign-to-review feature); null = none. */
  assignKind?: AssignmentChipKind | null;
  /** Why this row can't be selected for assignment; null/undefined = selectable. Only meaningful when `assign` is set. */
  assignDisabledReason?: string | null;
}

/** Present only on buckets where assignment is allowed (Personal, Sudden Valley). */
export interface AssignConfig {
  assigneeName: string;
}

export interface TagOption {
  id: string;
  name: string;
  shortName: string;
  parentId: string | null;
}

export interface ProjectOption {
  id: string;
  name: string;
  status?: string;
}

interface Props {
  transactions: TxRow[];
  allTags: TagOption[];
  allProjects: ProjectOption[];
  assign?: AssignConfig | null;
  /** The list's own query (bucket, tab, page, filters, sort), carried to the detail page for "Return to transactions". */
  listQuery?: string;
}

// ── Column definitions ────────────────────────────────────────────────────────

const COLS = [
  { key: "date",    label: "Date",    defaultWidth: 100, alignRight: false },
  { key: "payee",   label: "Payee",   defaultWidth: 280, alignRight: false },
  { key: "amount",  label: "Amount",  defaultWidth: 96,  alignRight: true  },
  { key: "account", label: "Account", defaultWidth: 130, alignRight: false },
  { key: "tags",    label: "Tags",    defaultWidth: 110, alignRight: false },
  { key: "project", label: "Project", defaultWidth: 110, alignRight: false },
] as const;

type ColKey = typeof COLS[number]["key"];

const ACTIONS_WIDTH = 60;
// Fixed leading checkbox column (assignment). Deliberately outside COLS and the
// persisted width map so resize logic and the saved widths key are untouched.
const CHECK_WIDTH = 36;
const MIN_WIDTH = 40;
const STORAGE_KEY = "txn-col-widths-v1";
// How long the pointer rests on a row before its hover card opens, and how long a returned-to row stays highlighted.
const HOVER_DELAY_MS = 450;
const RETURN_HIGHLIGHT_MS = 2500;

function loadWidths(): Record<ColKey, number> {
  const defaults = Object.fromEntries(COLS.map((c) => [c.key, c.defaultWidth])) as Record<ColKey, number>;
  if (typeof window === "undefined") return defaults;
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<Record<ColKey, number>>;
    return { ...defaults, ...saved };
  } catch {
    return defaults;
  }
}

// ── Formatting ─────────────────────────────────────────────────────────────────

// A posted date is a calendar day stored at UTC midnight: format it in UTC. America/New_York would show the evening
// before, i.e. one day early (the same bug as the card due dates, see formatCalendarDate in lib/card-due.ts).
function formatDate(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(iso));
}

function formatAmount(amountStr: string) {
  const d = new Prisma.Decimal(amountStr);
  const isOutflow = d.isNegative();
  const display = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(d.abs().toNumber());
  return { display, isOutflow };
}

// ── Component ──────────────────────────────────────────────────────────────────

export function TransactionsTable({ transactions, allTags, allProjects, assign = null, listQuery = "" }: Props) {
  // The column shows while a project can still be chosen, or while a row on this page is linked to one (even a completed one).
  const hasProjects = allProjects.some((p) => p.status !== "completed") || transactions.some((tx) => tx.projectId);
  const visibleCols = COLS.filter((c) => c.key !== "project" || hasProjects);
  const canAssign = assign !== null;

  // Phones (below md): each row is a small grid instead of a table row, from ONE DOM (no duplicate tag/project cells).
  // With the assignment checkbox the first grid column holds it; without it, every cell moves one column left.
  // Desktop (md+) keeps the resizable table exactly as before. Full literal class names so Tailwind generates them.
  const m = canAssign
    ? {
        row: "max-md:grid-cols-[auto_minmax(0,1fr)_auto]",
        main: "max-md:col-start-2",
        side: "max-md:col-start-3",
      }
    : {
        row: "max-md:grid-cols-[minmax(0,1fr)_auto]",
        main: "max-md:col-start-1",
        side: "max-md:col-start-2",
      };
  const cell = "max-md:block max-md:p-0";

  const [widths, setWidths] = useState<Record<ColKey, number>>(loadWidths);

  // ── Hover card ──
  const [hover, setHover] = useState<{ id: string; anchor: HoverCardAnchor } | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearHoverTimer = useCallback(() => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
  }, []);
  const hideHover = useCallback(() => {
    clearHoverTimer();
    setHover(null);
  }, [clearHoverTimer]);
  const showHoverFor = useCallback((id: string, row: HTMLElement) => {
    // Anchored under the payee cell so the card does not cover the row's own amount and tags.
    const payeeCell = row.querySelector<HTMLElement>("[data-payee-cell]") ?? row;
    const r = row.getBoundingClientRect();
    setHover({ id, anchor: { left: payeeCell.getBoundingClientRect().left, top: r.top, bottom: r.bottom } });
  }, []);
  function onRowEnter(id: string, e: React.MouseEvent<HTMLTableRowElement>) {
    // Touch screens have no hover: tapping opens the transaction instead.
    if (!window.matchMedia("(hover: hover)").matches) return;
    const row = e.currentTarget;
    clearHoverTimer();
    hoverTimer.current = setTimeout(() => showHoverFor(id, row), HOVER_DELAY_MS);
  }
  // A scroll moves the row away from the fixed card: close it.
  useEffect(() => {
    if (!hover) return;
    window.addEventListener("scroll", hideHover, true);
    return () => window.removeEventListener("scroll", hideHover, true);
  }, [hover, hideHover]);
  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  // ── Return to transactions: scroll to and briefly highlight the row named by the URL hash ──
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [returnedRowMissing, setReturnedRowMissing] = useState(false);
  useEffect(() => {
    // Once, on arrival from the detail page (after the first paint, so the row has its final position).
    const id = transactionIdFromHash(window.location.hash);
    if (!id) return;
    let clearTimer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      const row = document.getElementById(rowAnchorId(id));
      if (!row) {
        setReturnedRowMissing(true);
        return;
      }
      row.scrollIntoView({ block: "center" });
      setHighlightId(id);
      clearTimer = setTimeout(() => setHighlightId(null), RETURN_HIGHLIGHT_MS);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (clearTimer) clearTimeout(clearTimer);
    };
  }, []);

  const tagNameById = new Map(allTags.map((t) => [t.id, t.name]));
  const projectNameById = new Map(allProjects.map((p) => [p.id, p.name]));
  function hoverData(tx: TxRow): HoverCardData {
    const { display, isOutflow } = formatAmount(tx.amount);
    const transferKind = tx.transferKind ?? (tx.transferPairId !== null ? "paired" : null);
    const status = [
      tx.pending ? "Pending" : "Posted",
      transferKind === "one_sided" ? "Transfer (one side)" : transferKind === "paired" ? "Transfer" : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const note = tx.notes?.trim();
    return {
      payee: tx.payeeRaw ?? tx.payeeNormalized ?? "—",
      date: formatDate(tx.postedAt),
      amount: `${isOutflow ? "-" : "+"}${display}`,
      isOutflow,
      account: tx.accountMask ? `${tx.accountNickname} ···${tx.accountMask}` : tx.accountNickname,
      status,
      description: tx.description,
      normalizedPayee: tx.payeeNormalized && tx.payeeNormalized !== tx.payeeRaw ? tx.payeeNormalized : null,
      tags: tx.tagIds.map((id) => tagNameById.get(id)).filter((n): n is string => !!n),
      project: tx.projectId ? (projectNameById.get(tx.projectId) ?? null) : null,
      notes: note ? note : null,
    };
  }
  const hoveredTx = hover ? transactions.find((t) => t.id === hover.id) : undefined;

  // ── Assignment (Eric-side) ──
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [assignError, setAssignError] = useState<string | null>(null);
  const [isAssigning, startAssign] = useTransition();
  const [isUnassigning, startUnassign] = useTransition();

  const selectableIds = transactions
    .filter((t) => !t.assignDisabledReason)
    .map((t) => t.id);
  const selectedOnPage = selectableIds.filter((id) => selected.has(id));
  const allSelected = selectableIds.length > 0 && selectedOnPage.length === selectableIds.length;
  const someSelected = selectedOnPage.length > 0 && !allSelected;

  function toggleOne(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(selectableIds));
  }

  function handleAssign() {
    const ids = selectedOnPage;
    if (ids.length === 0) return;
    setAssignError(null);
    startAssign(async () => {
      const result = await assignTransactions(ids);
      if (!result.ok) {
        setAssignError(result.error);
        return;
      }
      if (result.rejected.length > 0) {
        const first = result.rejected[0]!;
        setAssignError(
          `${result.rejected.length} not assigned: ${first.message}` +
            (result.rejected.length > 1 ? " (and others)" : "")
        );
      }
      setSelected(new Set());
    });
  }

  function handleReviewed(id: string) {
    setAssignError(null);
    startUnassign(async () => {
      const result = await markAssigneeTagReviewed(id);
      if (!result.ok) setAssignError(result.error);
    });
  }

  function handleUnassign(id: string) {
    setAssignError(null);
    startUnassign(async () => {
      const result = await unassignTransaction(id);
      if (!result.ok) setAssignError(result.error);
    });
  }

  const tableRef = useRef<HTMLTableElement>(null);
  const dragRef = useRef<{
    key: ColKey;
    colIndex: number;
    startX: number;
    startWidth: number;
  } | null>(null);

  // Persist to localStorage whenever widths change
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(widths));
    } catch {}
  }, [widths]);

  const startResize = useCallback(
    (key: ColKey, colIndex: number, e: React.MouseEvent) => {
      e.preventDefault();
      const startWidth = widths[key];
      dragRef.current = { key, colIndex, startX: e.clientX, startWidth };
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      function onMove(ev: MouseEvent) {
        if (!dragRef.current) return;
        const newW = Math.max(MIN_WIDTH, startWidth + ev.clientX - dragRef.current.startX);
        const col = tableRef.current?.querySelectorAll("col")[colIndex];
        if (col) (col as HTMLElement).style.width = `${newW}px`;
      }

      function onUp(ev: MouseEvent) {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        if (!dragRef.current) return;
        const newW = Math.max(MIN_WIDTH, startWidth + ev.clientX - dragRef.current.startX);
        setWidths((prev) => ({ ...prev, [key]: newW }));
        dragRef.current = null;
      }

      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    },
    [widths]
  );

  const resetWidth = useCallback((key: ColKey) => {
    const def = COLS.find((c) => c.key === key)?.defaultWidth ?? 100;
    setWidths((prev) => ({ ...prev, [key]: def }));
  }, []);

  return (
    <Card>
      <CardContent className="p-0">
        {returnedRowMissing && (
          <p className="flex items-center justify-between gap-2 border-b px-3 py-2 text-xs text-muted-foreground">
            <span>
              The transaction you opened is no longer on this page of the list (for example, it was tagged and left
              Needs Review).
            </span>
            <button
              type="button"
              onClick={() => setReturnedRowMissing(false)}
              className="shrink-0 hover:text-foreground"
              aria-label="Dismiss"
            >
              ×
            </button>
          </p>
        )}
        {/* Phones: the thead (and its select-all box) is hidden, so the same select-all control sits above the stacked rows. */}
        {canAssign && (
          <label className="flex items-center gap-2 border-b px-3 py-2 text-xs text-muted-foreground md:hidden">
            <input
              type="checkbox"
              aria-label="Select all assignable transactions on this page"
              checked={allSelected}
              ref={(el) => {
                if (el) el.indeterminate = someSelected;
              }}
              disabled={selectableIds.length === 0}
              onChange={toggleAll}
            />
            Select all
          </label>
        )}
        {/* Desktop: an extreme saved column width scrolls inside the card, not the page. Phones: the table is stacked rows. */}
        <div className="md:overflow-x-auto">
        <table ref={tableRef} className="w-full text-sm table-fixed max-md:block">
          <colgroup className="max-md:hidden">
            {canAssign && <col style={{ width: `${CHECK_WIDTH}px` }} />}
            {visibleCols.map((c) => (
              <col key={c.key} style={{ width: `${widths[c.key]}px` }} />
            ))}
            <col style={{ width: `${ACTIONS_WIDTH}px` }} />
          </colgroup>
          <thead className="max-md:hidden">
            <tr className="border-b text-left text-muted-foreground">
              {canAssign && (
                <th className="px-2 py-3">
                  <input
                    type="checkbox"
                    aria-label="Select all assignable transactions on this page"
                    checked={allSelected}
                    ref={(el) => {
                      if (el) el.indeterminate = someSelected;
                    }}
                    disabled={selectableIds.length === 0}
                    onChange={toggleAll}
                  />
                </th>
              )}
              {visibleCols.map((c, i) => (
                <th
                  key={c.key}
                  className={`relative px-2 py-3 font-medium select-none ${c.alignRight ? "text-right" : ""}`}
                >
                  {c.label}
                  {/* Resize handle */}
                  <div
                    className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize hover:bg-border active:bg-primary/30 z-10 max-md:hidden"
                    onMouseDown={(e) => startResize(c.key, i, e)}
                    onDoubleClick={() => resetWidth(c.key)}
                  />
                </th>
              ))}
              <th className="px-2 py-3" />
            </tr>
          </thead>
          <tbody className="max-md:block">
            {transactions.length === 0 && (
              <tr className="max-md:block">
                <td
                  colSpan={visibleCols.length + 1 + (canAssign ? 1 : 0)}
                  className="px-2 py-8 text-center text-muted-foreground max-md:block"
                >
                  No transactions found
                </td>
              </tr>
            )}
            {transactions.map((tx) => {
              const { display, isOutflow } = formatAmount(tx.amount);
              const transferKind = tx.transferKind ?? (tx.transferPairId !== null ? "paired" : null);
              const isTransfer = transferKind !== null;
              // A row that already has tags is no longer "with Eva" in any useful
              // sense (Eric or a rule tagged it since): hide a stale chip.
              const chipKind = visibleChipKind(tx.assignKind ?? null, tx.tagIds.length);
              const hasNote = !!tx.notes?.trim();
              return (
                <tr
                  key={tx.id}
                  className={`border-b last:border-0 transition-colors hover:bg-muted/30 max-md:grid max-md:gap-x-3 max-md:gap-y-1 max-md:px-3 max-md:py-3 ${m.row} ${isTransfer ? "opacity-70" : ""} ${highlightId === tx.id ? "bg-primary/10" : ""}`}
                  onMouseEnter={(e) => onRowEnter(tx.id, e)}
                  onMouseLeave={hideHover}
                  onMouseDown={hideHover}
                >
                  {canAssign && (
                    <td className={`px-2 py-2 ${cell} max-md:col-start-1 max-md:row-span-3 max-md:row-start-1 max-md:pt-0.5`}>
                      <input
                        type="checkbox"
                        aria-label={`Select ${tx.payeeRaw ?? tx.payeeNormalized ?? "transaction"} for assignment`}
                        checked={selected.has(tx.id)}
                        disabled={!!tx.assignDisabledReason}
                        title={tx.assignDisabledReason ?? undefined}
                        onChange={() => toggleOne(tx.id)}
                      />
                    </td>
                  )}
                  <td className={`px-2 py-2 text-muted-foreground whitespace-nowrap text-xs ${cell} ${m.main} max-md:row-start-2`}>
                    {formatDate(tx.postedAt)}
                  </td>
                  {/* The payee cell carries the row's anchor (the "Return to transactions" target). */}
                  <td id={rowAnchorId(tx.id)} data-payee-cell className={`scroll-mt-24 px-2 py-2 min-w-0 ${cell} ${m.main} max-md:row-start-1`}>
                    <div className="flex min-w-0 items-center gap-1">
                      <Link
                        href={transactionDetailHref(tx.id, listQuery) as Route}
                        className="min-w-0 truncate font-medium hover:underline"
                        aria-describedby={hover?.id === tx.id ? HOVER_CARD_ID : undefined}
                        onFocus={(e) => {
                          const row = e.currentTarget.closest("tr");
                          if (row && window.matchMedia("(hover: hover)").matches) showHoverFor(tx.id, row);
                        }}
                        onBlur={hideHover}
                      >
                        {tx.payeeRaw ?? tx.payeeNormalized ?? "—"}
                      </Link>
                      {hasNote && (
                        <StickyNote className="h-3.5 w-3.5 shrink-0 text-amber-600" role="img" aria-label="Has a note" />
                      )}
                      {tx.pending && (
                        <span
                          className="shrink-0 rounded-full border border-amber-300 bg-amber-50 px-1.5 py-px text-[10px] font-medium text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200"
                          title="Not cleared yet: the bank has not posted this transaction, so it is not in the account's balance"
                        >
                          Pending
                        </span>
                      )}
                    </div>
                    {tx.description && (
                      <p className="text-xs text-muted-foreground truncate">{tx.description}</p>
                    )}
                    {transferKind && (
                      <span
                        className="mt-0.5 mr-1 inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                        title={
                          transferKind === "one_sided"
                            ? "The other account's side of this transfer is not in your records"
                            : "Transfer between your own accounts"
                        }
                      >
                        {transferKind === "one_sided" ? "Transfer (one side)" : "Transfer"}
                      </span>
                    )}
                    {canAssign && chipKind && (
                      <span
                        className={`mt-0.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                          chipKind === "returned"
                            ? "bg-amber-100 text-amber-800"
                            : chipKind === "tagged_by_assignee"
                              ? "bg-emerald-100 text-emerald-800"
                              : "bg-primary/10 text-primary"
                        }`}
                      >
                        {assignmentChipLabel(chipKind, assign.assigneeName)}
                        {chipKind === "draft" && (
                          <button
                            type="button"
                            aria-label="Remove from draft"
                            title="Remove from draft"
                            disabled={isUnassigning}
                            onClick={() => handleUnassign(tx.id)}
                            className="hover:text-destructive disabled:opacity-50"
                          >
                            ×
                          </button>
                        )}
                        {chipKind === "tagged_by_assignee" && (
                          <button
                            type="button"
                            aria-label="Mark as reviewed"
                            title="Mark as reviewed (removes this badge)"
                            disabled={isUnassigning}
                            onClick={() => handleReviewed(tx.id)}
                            className="hover:text-destructive disabled:opacity-50"
                          >
                            ×
                          </button>
                        )}
                      </span>
                    )}
                  </td>
                  <td
                    className={`px-2 py-2 text-right font-mono font-medium whitespace-nowrap text-xs tabular-nums ${cell} ${m.side} max-md:row-start-1 ${
                      isOutflow ? "text-destructive" : "text-green-600"
                    }`}
                  >
                    {isOutflow ? "-" : "+"}
                    {display}
                  </td>
                  <td className={`px-2 py-2 text-muted-foreground text-xs min-w-0 ${cell} ${m.side} max-md:row-start-2 max-md:max-w-[9rem] max-md:text-right`}>
                    <span className="block truncate">{tx.accountNickname}</span>
                    <span className="text-muted-foreground/70">···{tx.accountMask}</span>
                  </td>
                  <td className={`px-2 py-2 ${cell} ${m.main} max-md:row-start-3 max-md:min-w-0`}>
                    <InlineTagCell
                      transactionId={tx.id}
                      allTags={allTags}
                      initialTagIds={tx.tagIds}
                      payeeNormalized={tx.payeeNormalized ?? tx.payeeRaw ?? undefined}
                      defaultAmount={Math.abs(Number(tx.amount)).toFixed(2)}
                      accountId={tx.accountId}
                      accountNickname={tx.accountNickname}
                      accountMask={tx.accountMask}
                    />
                  </td>
                  {hasProjects && (
                    // Phones: most rows have no project, so it is a small link off to the side, under Delete.
                    <td className={`px-2 py-2 ${cell} ${m.side} max-md:row-start-4 max-md:min-w-0 max-md:max-w-[9rem] max-md:text-right`}>
                      <InlineProjectCell
                        transactionId={tx.id}
                        projects={allProjects}
                        initialProjectId={tx.projectId}
                      />
                    </td>
                  )}
                  <td className={`px-2 py-2 ${cell} ${m.side} max-md:row-start-3 max-md:self-center max-md:text-right`}>
                    <form action={async () => { await deleteTransaction(tx.id); }}>
                      <button
                        type="submit"
                        className="text-xs text-muted-foreground hover:text-destructive"
                      >
                        Delete
                      </button>
                    </form>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
        {hover && hoveredTx && <TransactionHoverCard data={hoverData(hoveredTx)} anchor={hover.anchor} />}
      </CardContent>
      {canAssign && (selectedOnPage.length > 0 || assignError) && (
        <div className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-lg border bg-background px-4 py-2 shadow-lg max-md:left-3 max-md:right-20 max-md:translate-x-0 max-md:flex-wrap">
          {selectedOnPage.length > 0 && (
            <>
              <span className="text-sm">{selectedOnPage.length} selected</span>
              <button
                type="button"
                onClick={handleAssign}
                disabled={isAssigning}
                className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {isAssigning
                  ? "Assigning…"
                  : `Assign ${selectedOnPage.length} to ${assigneeFirstName(assign.assigneeName)}`}
              </button>
              <button
                type="button"
                onClick={() => setSelected(new Set())}
                className="text-xs text-muted-foreground hover:text-foreground"
              >
                Clear
              </button>
            </>
          )}
          {assignError && (
            <span role="alert" className="max-w-xs text-xs text-destructive">
              {assignError}
            </span>
          )}
        </div>
      )}
    </Card>
  );
}
