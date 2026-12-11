"use client";

// The /budgets line detail dialog: the line's transactions for the month (each re-taggable in place), the trailing
// 90-day average, the year-over-year comparison and a suggested budget. Loaded on demand from the read-only action when
// the dialog opens (and again after a tag change or "Use this amount"); every figure arrives as integer cents or plain
// text. A section that could not be computed shows "Unavailable" and why, never a dollar figure.
import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { loadBudgetLineDetail } from "@/actions/budget-line-detail";
import { updateBudgetLine } from "@/actions/budgets";
import { InlineTagCell } from "@/components/transactions/inline-tag-cell";
import { MODAL_OVERLAY, modalPanelClass } from "@/components/ui/modal-frame";
import { cn } from "@/lib/utils";
import { centsText, formatDay } from "@/lib/dashboard-drill";
import { canApplySuggestion, centsToAmountString, roundMoneyText, type SuggestionAmount } from "@/lib/budget-suggestion";
import {
  cadencePhrase,
  longDay,
  percentText,
  type BudgetLineDetail,
  type BudgetLineDetailResult,
  type DetailGroup,
  type SectionState,
} from "@/lib/budget-line-detail-view";

interface Tag {
  id: string;
  name: string;
  shortName: string;
  parentId: string | null;
}

export interface BudgetLineLocatorProps {
  entityId: string;
  tagId: string;
  period: string;
}

interface Props {
  bucket: string;
  locator: BudgetLineLocatorProps;
  /** The line's name, shown while the details load. */
  title: string;
  allTags: Tag[];
  /** Element to return focus to when the dialog closes. */
  returnFocusTo: HTMLElement | null;
  onClose: () => void;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const LOAD_ERROR = "Details could not be loaded.";

export function BudgetLineDetailDialog({ bucket, locator, title, allTags, returnFocusTo, onClose }: Props) {
  const router = useRouter();
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = "budget-line-detail-title";
  const [reloadKey, setReloadKey] = useState(0);
  const [result, setResult] = useState<BudgetLineDetailResult | null>(null);
  const [loading, startLoad] = useTransition();
  const { entityId, tagId, period } = locator;

  // Load on open and after every change; a late answer for an older request is ignored.
  useEffect(() => {
    let current = true;
    startLoad(async () => {
      let next: BudgetLineDetailResult;
      try {
        next = await loadBudgetLineDetail({ bucket, entityId, tagId, period });
      } catch {
        next = { ok: false, error: LOAD_ERROR };
      }
      if (current) setResult(next);
    });
    return () => {
      current = false;
    };
  }, [bucket, entityId, tagId, period, reloadKey]);

  // Move focus into the dialog on open; give it back to the trigger on close.
  useEffect(() => {
    panelRef.current?.focus();
    return () => {
      if (returnFocusTo && document.contains(returnFocusTo)) returnFocusTo.focus();
    };
  }, [returnFocusTo]);

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      // Escape in the tag picker (portalled outside the panel) closes only the picker, not the whole dialog.
      if (!panelRef.current?.contains(e.target as Node)) return;
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== "Tab") return;
    const panel = panelRef.current;
    if (!panel) return;
    const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null);
    if (items.length === 0) {
      e.preventDefault();
      panel.focus();
      return;
    }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panel)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  const reload = () => setReloadKey((k) => k + 1);
  const detail = result && result.ok ? result.detail : null;

  return (
    <div
      className={MODAL_OVERLAY}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className={cn(modalPanelClass("2xl", "inner"), "bg-background shadow-xl outline-none")}
      >
        <div className="flex items-start justify-between gap-4 border-b p-4">
          <div className="min-w-0 flex-1 space-y-1">
            <h2 id={titleId} className="text-lg font-semibold break-words">
              {detail ? detail.line.label : title}
            </h2>
            {detail && (
              <p className="text-xs text-muted-foreground">
                {[detail.line.periodLabel, detail.line.accountName, detail.line.isAllEntities ? detail.line.entityName : null]
                  .filter((p): p is string => !!p)
                  .join(" · ")}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="mt-0.5 shrink-0 rounded px-2 text-xl leading-none text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            ×
          </button>
        </div>

        <div className="flex-1 overflow-y-auto">
          {loading && (
            <p className="px-4 pt-3 text-xs text-muted-foreground" role="status">
              Loading…
            </p>
          )}
          {result && !result.ok && (
            <div className="space-y-2 px-4 py-3 text-sm">
              <p className="text-destructive">{result.error}</p>
              <button type="button" onClick={reload} className="text-xs text-primary hover:underline">
                Try again
              </button>
            </div>
          )}
          {detail && (
            <BudgetLineDetailBody
              detail={detail}
              allTags={allTags}
              onTagSaved={reload}
              onApplied={() => {
                router.refresh();
                reload();
              }}
            />
          )}
        </div>

        <div className="flex justify-end border-t p-3">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 items-center justify-center rounded-md border border-input bg-background px-4 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The body (exported so it can be rendered from a payload without the loading effect)

export function BudgetLineDetailBody({
  detail,
  allTags,
  onTagSaved,
  onApplied,
}: {
  detail: BudgetLineDetail;
  allTags: Tag[];
  onTagSaved: () => void;
  onApplied: () => void;
}) {
  return (
    <div className="divide-y">
      <SectionFrame title="Transactions this month">
        <Sectioned state={detail.transactions}>
          {(t) => (
            <div className="space-y-2">
              {t.groups.every((g) => g.rows.length === 0) && <p className="text-sm text-muted-foreground">No transactions this month.</p>}
              {t.groups.map((g) => (
                <GroupList key={g.lineId} group={g} allTags={allTags} onTagSaved={onTagSaved} />
              ))}
              <p className={t.reconciles ? "text-xs text-muted-foreground" : "text-xs font-medium text-destructive"} role="status">
                {t.reconciles
                  ? `Rows add up to ${centsText(t.rowsSumCents)} = this line's Spent.`
                  : `Warning: rows add up to ${centsText(t.rowsSumCents)} but this line's Spent is ${centsText(t.totalCents)}.`}
              </p>
              {t.pendingCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t.pendingCount} pending {t.pendingCount === 1 ? "transaction is" : "transactions are"} counted.
                </p>
              )}
              {t.notCountedCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t.notCountedCount} {t.notCountedCount === 1 ? "row" : "rows"} in this category {t.notCountedCount === 1 ? "is" : "are"} not
                  counted as spending (transfers, card payments, loan-account entries or income).
                </p>
              )}
              {t.otherEntityNote && <p className="text-xs text-muted-foreground">{t.otherEntityNote}</p>}
            </div>
          )}
        </Sectioned>
      </SectionFrame>

      <SectionFrame title="Average over the last 90 days">
        <Sectioned state={detail.average}>
          {(a) =>
            "none" in a ? (
              <p className="text-sm text-muted-foreground">{a.message}</p>
            ) : (
              <div className="space-y-1 text-sm">
                {a.perCadenceCents < 0 ? (
                  <p>
                    A net refund of about{" "}
                    <span className="font-semibold tabular-nums text-green-600">{centsText(-a.perCadenceCents)}</span>{" "}
                    {cadencePhrase(a.cadence)} over the last {a.days} days ({formatDay(a.startDay)} – {formatDay(a.endDay)})
                    {a.cadence !== "month" && <span className="text-muted-foreground"> ≈ {centsText(-a.monthlyCents)} a month</span>}
                  </p>
                ) : (
                  <p>
                    About <span className="font-semibold tabular-nums">{centsText(a.perCadenceCents)}</span> {cadencePhrase(a.cadence)} over the
                    last {a.days} days ({formatDay(a.startDay)} – {formatDay(a.endDay)})
                    {a.cadence !== "month" && <span className="text-muted-foreground"> ≈ {centsText(a.monthlyCents)} a month</span>}
                  </p>
                )}
                {a.shortHistory && (
                  <p className="text-xs text-muted-foreground">
                    Tracked history starts {longDay(a.historyStartDay)}, so this averages the {a.days} days that exist.
                  </p>
                )}
                {a.lumpy && <p className="text-xs text-muted-foreground">This line is paid in lump sums, so a 90-day average swings a lot.</p>}
              </div>
            )
          }
        </Sectioned>
      </SectionFrame>

      <SectionFrame title="Year over year">
        <Sectioned state={detail.yearOverYear}>
          {(y) =>
            y.kind === "not_yet" ? (
              <div className="space-y-1">
                <p className="text-sm text-muted-foreground">{y.message}</p>
                {y.note && <p className="text-xs text-muted-foreground">{y.note}</p>}
              </div>
            ) : (
              <div className="space-y-2 text-sm">
                <dl className="space-y-1">
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted-foreground">{y.currentLabel}</dt>
                    <dd className="shrink-0 tabular-nums">{y.currentCents === null ? "Not started" : centsText(y.currentCents)}</dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted-foreground">{y.priorLabel}</dt>
                    <dd className="shrink-0 tabular-nums">{centsText(y.priorCents)}</dd>
                  </div>
                </dl>
                <p className="font-medium">{y.changeText}</p>
                <p className="text-xs text-muted-foreground">Tracked since {longDay(y.historyStartDay)}</p>
                {y.last90 && (
                  <p className="text-xs text-muted-foreground">
                    {y.last90.label}: {centsText(y.last90.currentCents)} vs {centsText(y.last90.priorCents)} ({y.last90.changeText}
                    {y.last90.pct !== null && !y.last90.changeText.includes("%") ? `, ${percentText(y.last90.pct)}` : ""})
                  </p>
                )}
              </div>
            )
          }
        </Sectioned>
      </SectionFrame>

      <SectionFrame title="Suggested budget">
        <Sectioned state={detail.suggestion}>
          {(s) => (
            <div className="space-y-2 text-sm">
              {"message" in s ? (
                <>
                  <p className="text-muted-foreground">{s.message}</p>
                  {s.historyNote && <p className="text-xs text-muted-foreground">{s.historyNote}</p>}
                </>
              ) : (
                <>
                  <p className="font-medium">{s.headline}</p>
                  <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
                    {s.basis.map((b) => (
                      <li key={b}>{b}</li>
                    ))}
                  </ul>
                  <p className="text-xs">Confidence: {s.confidence}</p>
                  <p className="text-xs text-muted-foreground">{s.comparison}</p>
                  {s.weeklyNote && <p className="text-xs text-muted-foreground">{s.weeklyNote}</p>}
                  {canApplySuggestion(s, detail.line) && <ApplySuggestion suggestion={s} detail={detail} onApplied={onApplied} />}
                </>
              )}
              {detail.monthsChecked.length > 0 && (
                <details className="text-xs">
                  <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Months checked</summary>
                  <ul className="mt-1 space-y-0.5">
                    {detail.monthsChecked.map((m) => (
                      <li key={m.label} className="flex justify-between gap-3">
                        <span className="text-muted-foreground">{m.label}</span>
                        <span className="tabular-nums">{m.cents === null ? "not tracked" : centsText(m.cents)}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </Sectioned>
      </SectionFrame>
    </div>
  );
}

function SectionFrame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2 px-4 py-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Sectioned<T>({ state, children }: { state: SectionState<T>; children: (data: T) => React.ReactNode }) {
  if (state.status === "unavailable") {
    return (
      <p className="text-sm text-muted-foreground">
        <span className="font-medium text-foreground">Unavailable</span>
        {state.message && state.message !== "Unavailable" ? ` · ${state.message.replace(/^Unavailable:\s*/, "")}` : ""}
      </p>
    );
  }
  return <>{children(state.data)}</>;
}

function GroupList({ group, allTags, onTagSaved }: { group: DetailGroup; allTags: Tag[]; onTagSaved: () => void }) {
  const pad = group.depth > 0 ? { paddingLeft: `${group.depth * 16}px` } : undefined;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 border-b pb-1" style={pad}>
        <p className="min-w-0 text-sm font-medium break-words">
          {group.depth > 0 && <span className="mr-1 text-muted-foreground">└</span>}
          {group.lineLabel}
        </p>
        <p className="shrink-0 text-sm font-medium tabular-nums">
          {centsText(group.subtotalCents)}
          {group.includesNested && <span className="ml-1 text-xs font-normal text-muted-foreground">including nested lines</span>}
        </p>
      </div>
      {group.rows.length > 0 && (
        <ul className="divide-y">
          {group.rows.map((row) => (
            <li key={`${group.lineId}:${row.id}`} className="flex items-start justify-between gap-3 py-2 text-sm" style={pad}>
              <div className="min-w-0 flex-1">
                <p className="break-words">
                  {row.payee}
                  {row.refund && <span className="ml-2 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">Refund</span>}
                  {row.pending && <span className="ml-2 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">Pending</span>}
                </p>
                <p className="text-xs text-muted-foreground">{[formatDay(row.day), row.account, row.entity].filter((p): p is string => !!p).join(" · ")}</p>
                <div className="mt-0.5">
                  <InlineTagCell
                    transactionId={row.id}
                    allTags={allTags}
                    initialTagIds={row.tagIds}
                    mode="replace"
                    payeeNormalized={row.payee}
                    defaultAmount={centsToAmountString(Math.abs(row.cents))}
                    onSaved={onTagSaved}
                  />
                </div>
              </div>
              <p className={`shrink-0 font-mono text-sm font-medium tabular-nums ${row.cents < 0 ? "text-green-600" : ""}`}>{centsText(row.cents)}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ApplySuggestion({ suggestion, detail, onApplied }: { suggestion: SuggestionAmount; detail: BudgetLineDetail; onApplied: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [saving, startSave] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const locator = { entityId: detail.line.entityId, tagId: detail.line.tagId, period: detail.line.period };

  function apply() {
    setError(null);
    startSave(async () => {
      // Owner decision 2026-12-11: the suggested amount applies to this month AND every later month.
      const result = await updateBudgetLine(
        { entityId: locator.entityId, tagId: locator.tagId, period: locator.period },
        centsToAmountString(suggestion.amountCents),
        { alsoLaterMonths: true }
      );
      if ("error" in result) setError(result.error);
      else {
        setConfirming(false);
        onApplied();
      }
    });
  }

  if (!confirming) {
    return (
      <button
        type="button"
        onClick={() => setConfirming(true)}
        className="rounded-md border border-input px-3 py-1.5 text-xs font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        Use this amount
      </button>
    );
  }
  return (
    <div className="space-y-2 rounded-md border bg-muted/30 p-3 text-xs">
      <p>
        Set this line to {roundMoneyText(suggestion.amountCents)} for {detail.line.periodLabel} and every later month?
      </p>
      {detail.line.carriedNote && <p className="text-muted-foreground">{detail.line.carriedNote}</p>}
      <div className="flex gap-2">
        <button
          type="button"
          onClick={apply}
          disabled={saving}
          className="rounded-md bg-primary px-3 py-1.5 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {saving ? "Saving…" : "Confirm"}
        </button>
        <button type="button" onClick={() => setConfirming(false)} className="rounded-md border border-input px-3 py-1.5 hover:bg-accent">
          Cancel
        </button>
      </div>
      {error && <p className="text-destructive">{error}</p>}
    </div>
  );
}
