// DB-aware, READ-ONLY loader behind the /budgets line detail dialog (actions/budget-line-detail.ts, which authenticates
// first; this file has no auth). No writes of any kind, explicit selects, no free-text or secret columns. It never reads
// the Budget table itself: the month's lines come from the shared effective-budget loader, exactly as app/budgets/page.tsx
// builds them (same filter, same order, same resolver), so the line's figures here equal the ones on the page.
//
// Fail-soft PER SECTION: the line itself must be identified (budget rows, tags, recurring expenses, accounts), otherwise
// the whole call answers an error; a failed transaction read makes the transaction, average and year-over-year sections
// "Unavailable" while a recurring / set-aside suggestion is still shown; a failed seasonal read falls back to history.
// Errors are logged by name only.
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { getEntityBySlug } from "@/lib/entity";
import { loadEffectiveBudgetRows, loadFirstEditContextSafe } from "@/lib/budget-carry-forward-build";
import { resolveEffectiveBudgets } from "@/lib/budget-effective";
import { loadOwnAccountByMask } from "@/lib/own-account-masks-build";
import { SPEND_TX_SELECT, toSpendTx } from "@/lib/month-spend-build";
import type { SpendLineInput, SpendTx } from "@/lib/month-spend";
import { toCents } from "@/lib/dashboard-drill-build";
import { monthlyEquivalentCents } from "@/lib/recurring-expenses";
import { assessAnnualFunding, cycleMonthsFor, isLumpSumFrequency } from "@/lib/annual-bill";
import { carriedEditNote } from "@/lib/budget-first-edit-note";
import { lineKindOfTag, planForLine } from "@/lib/seasonal-energy";
import { loadSeasonalPlansSafe } from "@/lib/seasonal-energy-build";
import { addDays, buildBudgetLineDetail, readRange, subtreeTagIds, type DetailAssemblyInput } from "@/lib/budget-line-detail";
import { longDay, type BudgetLineDetailResult } from "@/lib/budget-line-detail-view";

/** More rows than this in the read window counts as a failed read, never a silent partial one. */
export const MAX_DETAIL_ROWS = 5000;

export const NOT_IN_VIEW_MESSAGE = "This line is not in the view shown. Refresh the page.";
export const STALE_DETAIL_MESSAGE = "This line is no longer on the month's budget. Refresh the page.";
export const LOAD_FAILED_MESSAGE = "Details could not be loaded.";
export const TOO_MANY_MESSAGE = "Unavailable: too many entries to check for this line.";

function logName(err: unknown): void {
  console.error("Budget line detail unavailable", err instanceof Error ? err.name : "UnknownError");
}

/** Today's calendar day in New York, YYYY-MM-DD. */
export function todayNY(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function utcMidnight(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

export async function loadBudgetLineDetailData(opts: {
  bucket: string;
  locator: { entityId: string; tagId: string; period: string };
  now: Date;
}): Promise<BudgetLineDetailResult> {
  const { locator, now } = opts;
  try {
    // ---- the view, as the page decides it (null = the All Entities view)
    const entity = await getEntityBySlug(opts.bucket);
    if (entity && entity.id !== locator.entityId) return { ok: false, error: NOT_IN_VIEW_MESSAGE };

    // ---- what identifies the line: if any of these fails, there is nothing to show
    let base;
    try {
      base = await Promise.all([
        loadEffectiveBudgetRows({ periods: [locator.period] }),
        db.tag.findMany({ select: { id: true, name: true, shortName: true, parentId: true } }),
        db.recurringExpense.findMany({
          where: entity ? { entityId: entity.id } : {},
          select: { tagId: true, amountCents: true, frequency: true },
        }),
        loadOwnAccountByMask(),
        db.account.findMany({ where: { archivedAt: null }, select: { id: true, nickname: true } }),
      ]);
    } catch (err) {
      logName(err);
      return { ok: false, error: LOAD_FAILED_MESSAGE };
    }
    const [effectiveRows, tags, recurringExpenses, ownAccountByMask, accounts] = base;

    // ---- the page's line set, in the page's order (first-wins tag ownership depends on it)
    const budgets = effectiveRows
      .filter((r) => !entity || r.entityId === entity.id)
      .sort((a, b) => a.account.nickname.localeCompare(b.account.nickname) || a.tag.name.localeCompare(b.tag.name));
    const row = budgets.find((b) => b.entityId === locator.entityId && b.tagId === locator.tagId);
    if (!row) return { ok: false, error: STALE_DETAIL_MESSAGE };

    const tagParentById = new Map(tags.map((t) => [t.id, t.parentId]));
    const effective = resolveEffectiveBudgets(
      budgets.map((b) => ({ id: b.id, tagId: b.tagId, accountId: b.accountId, budgeted: b.budgeted, additionalAmountCents: b.additionalAmountCents })),
      recurringExpenses.map((e) => ({ tagId: e.tagId, amountCents: e.amountCents, frequency: e.frequency })),
      (tagId) => tagParentById.get(tagId)
    );
    const lines: SpendLineInput[] = budgets.map((b) => ({
      id: b.id,
      tagId: b.tagId,
      accountId: b.accountId,
      resolved: effective.resolvedById.get(b.id) ?? new Prisma.Decimal(0),
      explicit: effective.explicitById.get(b.id) ?? null,
      rollover: new Prisma.Decimal(b.rolloverAmount ?? 0),
    }));

    const today = todayNY(now);
    const subtree = subtreeTagIds(locator.tagId, tags);

    // ---- transactions in the read window carrying a tag of the line's subtree (page scope: no entity filter in All)
    let txs: SpendTx[] | null = null;
    let txFailMessage: string | null = null;
    try {
      const range = readRange(today, locator.period);
      const rows = await db.transaction.findMany({
        where: {
          ...(entity ? { entityId: entity.id } : {}),
          archivedAt: null,
          tags: { some: { tagId: { in: subtree } } },
          postedAt: { gte: utcMidnight(range.start), lt: utcMidnight(addDays(range.end, 1)) },
        },
        select: SPEND_TX_SELECT,
        orderBy: [{ postedAt: "desc" }, { id: "asc" }],
        take: MAX_DETAIL_ROWS + 1,
      });
      if (rows.length > MAX_DETAIL_ROWS) txFailMessage = TOO_MANY_MESSAGE;
      else txs = rows.map(toSpendTx);
    } catch (err) {
      logName(err);
      txs = null;
    }

    // ---- where the line's ENTITY's tracked history starts (the line's own entity, also in the All view), and the first
    // tracked day of each of its accounts (a prior-year window counts only when every account the line's later rows are
    // on was already tracked then; see computeWindows). Both reads or neither: a failure makes sections 2-3 unavailable.
    let history: DetailAssemblyInput["history"] = null;
    try {
      const [first, perAccount] = await Promise.all([
        db.transaction.findFirst({
          where: { archivedAt: null, entityId: locator.entityId },
          orderBy: { postedAt: "asc" },
          select: { postedAt: true },
        }),
        db.transaction.groupBy({
          by: ["accountId"],
          where: { archivedAt: null, entityId: locator.entityId },
          _min: { postedAt: true },
        }),
      ]);
      const accountFirstDay = new Map<string, string>();
      for (const g of perAccount) {
        if (g._min.postedAt) accountFirstDay.set(g.accountId, g._min.postedAt.toISOString().slice(0, 10));
      }
      history = { start: first ? first.postedAt.toISOString().slice(0, 10) : null, accountFirstDay };
    } catch (err) {
      logName(err);
      history = null;
    }

    // ---- seasonal estimate (only for a seasonal-looking line; one existing fail-soft read)
    let seasonal: DetailAssemblyInput["seasonal"] = null;
    if (lineKindOfTag(row.tag.name) !== null) {
      const { plans, failed } = await loadSeasonalPlansSafe({ now });
      if (failed) seasonal = { status: "failed" };
      else {
        const plan = planForLine(plans, locator.entityId, locator.tagId);
        const month = plan ? plan.monthly[Number(locator.period.slice(5, 7)) - 1] : null;
        seasonal = plan && month ? { status: "estimate", monthCents: toCents(month), confidence: plan.confidence, shortBasis: plan.shortBasis } : { status: "none" };
      }
    }

    // ---- lump-sum set-aside (does not depend on the current budget)
    const lumpSum = isLumpSumFrequency(row.frequency);
    const totalDueCents = row.annualAmountDue !== null ? toCents(new Prisma.Decimal(row.annualAmountDue)) : 0;
    const hasSchedule = row.payMonth !== null && row.payDay !== null && row.annualAmountDue !== null && totalDueCents > 0;
    let setAside: DetailAssemblyInput["setAside"] = null;
    if (lumpSum && hasSchedule) {
      const cycleMonths = cycleMonthsFor(row.frequency);
      const a = assessAnnualFunding({
        monthlyCents: row.budgeted !== null ? toCents(new Prisma.Decimal(row.budgeted)) : 0,
        totalDueCents,
        dueMonth: row.payMonth as number,
        dueDay: row.payDay as number,
        cycleMonths,
        today: now,
      });
      setAside = { requiredMonthlyCents: a.requiredMonthlyCents, totalDueCents, cycleMonths, nextDueLabel: longDay(a.nextDueDate.toISOString().slice(0, 10)) };
    }

    // ---- what a first change saves, for a carried line (same wording as the dashboard dialog)
    let carriedNote: string | null = null;
    if (row.source === "carried" && row.carriedFrom) {
      const ctx = await loadFirstEditContextSafe({ period: locator.period, entityId: locator.entityId });
      carriedNote = carriedEditNote(row.carriedFrom, ctx ? (ctx.saveMonths[locator.entityId] ?? null) : null);
    }

    const linked = effective.recurringLinkedIds.has(row.id);
    const linkedExpenses = recurringExpenses.filter((e) => e.tagId === row.tagId);
    const detail = buildBudgetLineDetail({
      today,
      period: locator.period,
      line: {
        lineId: row.id,
        entityId: row.entityId,
        tagId: row.tagId,
        accountName: row.account.nickname,
        entityName: row.entity.name,
        isAllEntities: entity === null,
        frequency: row.frequency,
        resolvedCents: toCents(effective.resolvedById.get(row.id) ?? new Prisma.Decimal(0)),
        rawCents: row.budgeted !== null ? toCents(new Prisma.Decimal(row.budgeted)) : null,
        recurring: linked
          ? { count: linkedExpenses.length, monthlyCents: linkedExpenses.reduce((s, e) => s + monthlyEquivalentCents(e.amountCents, e.frequency), 0) }
          : null,
        carriedFrom: row.carriedFrom,
        carriedNote,
      },
      lines,
      tags,
      ownAccountByMask,
      nicknameById: new Map(accounts.map((a) => [a.id, a.nickname])),
      txs,
      txFailMessage,
      history,
      seasonal,
      setAside,
      lumpSumMissingSchedule: lumpSum && !hasSchedule,
    });
    return { ok: true, detail };
  } catch (err) {
    logName(err);
    return { ok: false, error: LOAD_FAILED_MESSAGE };
  }
}
