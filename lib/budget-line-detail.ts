// The /budgets line detail model: the line's transactions for the month, the trailing 90-day average, the
// year-over-year comparison, the months checked and the suggested budget. PURE: no database, no clock (the loader
// passes today's New York calendar day), no Next. SERVER-ONLY (Decimal as a value, see lib/month-spend.ts).
//
// Every spend figure here is the line's `rolledSpend` from buildMonthSpend over the window's transactions, with the
// SAME lines as the month shown: exactly the definition of the line's Spent on /budgets (outflows minus refunds;
// transfers, card payments, loan-account rows and income excluded; pending rows counted). The loader reads only the
// transactions carrying a tag in the line's tag subtree, which is a complete superset for the line (a transaction counts
// toward a line only through a tag whose ancestor chain contains the line's tag); a test pins the equivalence.
import { Decimal } from "@prisma/client/runtime/library";
import { buildMonthSpend, type OwnAccountByMask, type SpendLineInput, type SpendTag, type SpendTx } from "@/lib/month-spend";
import { displayPayee, toCents } from "@/lib/dashboard-drill-build";
import { monthName } from "@/lib/budget-first-edit-note";
import { isLumpSumFrequency } from "@/lib/annual-bill";
import { moneyText, divHalfUp, suggestBudget, type SuggestionInput } from "@/lib/budget-suggestion";
import {
  longDay,
  type BudgetLineDetail,
  type DetailAverageSection,
  type DetailCadence,
  type DetailGroup,
  type DetailRow,
  type DetailTransactions,
  type DetailYoy,
  type DetailYoyAvailable,
  type SectionState,
} from "@/lib/budget-line-detail-view";

export type DetailTag = SpendTag & { shortName: string };

// ---------------------------------------------------------------------------------------------------------------------
// Calendar days ("YYYY-MM-DD", compared as strings) and periods ("YYYY-MM")

const DAY_MS = 86_400_000;
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function dayToUtc(day: string): number {
  return Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
}
function utcToDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
export function addDays(day: string, n: number): string {
  return utcToDay(dayToUtc(day) + n * DAY_MS);
}
export function firstDay(period: string): string {
  return `${period}-01`;
}
export function lastDay(period: string): string {
  return utcToDay(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0));
}
export function periodOfDay(day: string): string {
  return day.slice(0, 7);
}
/** Inclusive count of days from `a` to `b`. */
export function daysInclusive(a: string, b: string): number {
  return Math.round((dayToUtc(b) - dayToUtc(a)) / DAY_MS) + 1;
}
/** The same calendar day one year earlier; Feb 29 maps to Feb 28. */
export function minusOneYear(day: string): string {
  const y = Number(day.slice(0, 4)) - 1;
  const md = day.slice(5) === "02-29" ? "02-28" : day.slice(5);
  return `${String(y).padStart(4, "0")}-${md}`;
}
export function shiftPeriod(period: string, delta: number): string {
  const index = Number(period.slice(0, 4)) * 12 + (Number(period.slice(5, 7)) - 1) + delta;
  return `${String(Math.floor(index / 12)).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}`;
}
/** "2026-09-04" -> "Sep 4". */
export function shortDay(day: string): string {
  const name = MONTHS_SHORT[Number(day.slice(5, 7)) - 1];
  return name ? `${name} ${Number(day.slice(8, 10))}` : day;
}

export interface DayWindow {
  start: string;
  end: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Windows

export interface DetailWindows {
  currentPeriod: string;
  /** today - 89 days, before any clamp. */
  nominalStart: string;
  /** null = no history at all (or it starts after today). */
  avg90: (DayWindow & { days: number; shortHistory: boolean }) | null;
  selectedMonth: DayWindow;
  /** The 6 New York months before the current one, oldest first, with whether the history covers each fully. */
  sixMonths: { period: string; window: DayWindow; covered: boolean }[];
  yoy:
    | { kind: "available"; mode: "mtd" | "full" | "future"; priorPeriod: string; current: DayWindow | null; prior: DayWindow; through: string | null }
    /** `accountsStart` (only present when it is what delays the comparison): the latest first-tracked day among the
     * accounts the line's later rows are on, when it is after the entity's history start. */
    | { kind: "not_yet"; availableFrom: string | null; accountsStart?: string };
  /** The full prior-year month when it is covered (the suggestion's input); else null. */
  yoyFullPrior: DayWindow | null;
  /** Last 90 days vs the same days last year; only with a full 90-day current window and last year covered. */
  last90: { current: DayWindow; prior: DayWindow } | null;
}

/** Per-account coverage input: each account's first tracked day (the line's entity) and the line's rows (accountId +
 * day; the line entity's subtree-tagged rows in the read range). */
export interface AccountCoverage {
  firstDay: ReadonlyMap<string, string>;
  rows: readonly { accountId: string; day: string }[];
}

/**
 * Coverage rules (owner-facing wording: "a year of history exists"):
 *  - the 90-day average and the six complete months use the ENTITY rule only: a window counts from the entity's earliest
 *    non-archived transaction (`historyStart`), so a newly opened account never drops real history;
 *  - a PRIOR-YEAR window W (the year-over-year row in every mode, the suggestion's same-month-last-year input and the
 *    last-90-days-vs-last-year line) is covered only when the entity rule holds (historyStart <= W.start) AND every
 *    account carrying one of the line's rows dated after W.end was already tracked at W.start (its first day <=
 *    W.start). An account missing from the map is never covered. Without this, a year-ago month in which only the
 *    checking account was linked would show a real-looking $0 for spending that now happens on a card.
 * `accountCoverage` omitted = the entity rule only (buildBudgetLineDetail always passes it).
 */
export function computeWindows(opts: { today: string; period: string; historyStart: string | null; accountCoverage?: AccountCoverage }): DetailWindows {
  const { today, period, historyStart: hs, accountCoverage: acct } = opts;
  const currentPeriod = periodOfDay(today);
  const nominalStart = addDays(today, -89);
  const covered = (p: string) => hs !== null && hs <= firstDay(p);

  /** The latest first-tracked day among the accounts carrying the line's rows after `end`; null = no such account (or
   * no per-account data). An account missing from the map counts from its earliest row seen, which is after `end`. */
  const latestAccountStart = (end: string): string | null => {
    if (!acct) return null;
    const seen = new Map<string, string>();
    for (const r of acct.rows) {
      if (r.day <= end) continue;
      const prev = seen.get(r.accountId);
      if (prev === undefined || r.day < prev) seen.set(r.accountId, r.day);
    }
    let latest: string | null = null;
    for (const [id, earliestSeen] of seen) {
      const f = acct.firstDay.get(id) ?? earliestSeen;
      if (latest === null || f > latest) latest = f;
    }
    return latest;
  };
  const priorCovered = (w: DayWindow): boolean => {
    if (hs === null || hs > w.start) return false;
    const a = latestAccountStart(w.end);
    return a === null || a <= w.start;
  };

  let avg90: DetailWindows["avg90"] = null;
  if (hs !== null && hs <= today) {
    const start = hs > nominalStart ? hs : nominalStart;
    const days = daysInclusive(start, today);
    avg90 = { start, end: today, days, shortHistory: days < 90 };
  }

  const sixMonths: DetailWindows["sixMonths"] = [];
  for (let k = 6; k >= 1; k--) {
    const p = shiftPeriod(currentPeriod, -k);
    sixMonths.push({ period: p, window: { start: firstDay(p), end: lastDay(p) }, covered: covered(p) });
  }

  const priorPeriod = shiftPeriod(period, -12);
  const priorFull: DayWindow = { start: firstDay(priorPeriod), end: lastDay(priorPeriod) };
  let available: Extract<DetailWindows["yoy"], { kind: "available" }>;
  if (period === currentPeriod) {
    const dom = Number(today.slice(8, 10));
    const candidate = addDays(firstDay(priorPeriod), dom - 1);
    const priorEnd = candidate < lastDay(priorPeriod) ? candidate : lastDay(priorPeriod);
    available = { kind: "available", mode: "mtd", priorPeriod, current: { start: firstDay(period), end: today }, prior: { start: priorFull.start, end: priorEnd }, through: today };
  } else if (period < currentPeriod) {
    available = { kind: "available", mode: "full", priorPeriod, current: { start: firstDay(period), end: lastDay(period) }, prior: priorFull, through: null };
  } else {
    available = { kind: "available", mode: "future", priorPeriod, current: null, prior: priorFull, through: null };
  }
  let yoy: DetailWindows["yoy"];
  if (priorCovered(available.prior)) yoy = available;
  else {
    // available from 12 months after the first FULL month on or after the latest of the entity's history start and the
    // first days of the accounts that block this window
    let availableFrom: string | null = null;
    const accountsStart = latestAccountStart(available.prior.end);
    if (hs !== null) {
      const latest = accountsStart !== null && accountsStart > hs ? accountsStart : hs;
      const firstFull = latest.slice(8, 10) === "01" ? periodOfDay(latest) : shiftPeriod(periodOfDay(latest), 1);
      availableFrom = monthName(shiftPeriod(firstFull, 12));
    }
    yoy = hs !== null && accountsStart !== null && accountsStart > hs ? { kind: "not_yet", availableFrom, accountsStart } : { kind: "not_yet", availableFrom };
  }
  const yoyFullPrior = priorCovered(priorFull) ? priorFull : null;

  let last90: DetailWindows["last90"] = null;
  const lastYear: DayWindow = { start: minusOneYear(nominalStart), end: minusOneYear(today) };
  if (avg90 && avg90.days === 90 && priorCovered(lastYear)) {
    last90 = { current: { start: nominalStart, end: today }, prior: lastYear };
  }

  return {
    currentPeriod,
    nominalStart,
    avg90,
    selectedMonth: { start: firstDay(period), end: lastDay(period) },
    sixMonths,
    yoy,
    yoyFullPrior,
    last90,
  };
}

/** Every day any window could need (before the history clamp), so the loader can read once. */
export function readRange(today: string, period: string): DayWindow {
  const currentPeriod = periodOfDay(today);
  const nominalStart = addDays(today, -89);
  const starts = [nominalStart, firstDay(shiftPeriod(currentPeriod, -6)), firstDay(period), firstDay(shiftPeriod(period, -12)), minusOneYear(nominalStart)];
  const ends = [today, lastDay(shiftPeriod(currentPeriod, -1)), lastDay(period), lastDay(shiftPeriod(period, -12)), minusOneYear(today)];
  return { start: starts.reduce((a, b) => (b < a ? b : a)), end: ends.reduce((a, b) => (b > a ? b : a)) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Spend in a window, averages, change

export function inWindow(txs: readonly SpendTx[], w: DayWindow): SpendTx[] {
  return txs.filter((t) => t.day >= w.start && t.day <= w.end);
}

/** The line's rolledSpend (Spent definition) over the window's transactions, in integer cents. */
export function lineSpendIn(
  w: DayWindow,
  txs: readonly SpendTx[],
  tags: readonly SpendTag[],
  lines: SpendLineInput[],
  lineId: string,
  ownAccountByMask?: OwnAccountByMask
): number {
  const model = buildMonthSpend(inWindow(txs, w), [...tags], lines, { ownAccountByMask });
  const line = model.lines.find((l) => l.id === lineId);
  return line ? toCents(line.rolledSpend) : 0;
}

/** One charge of a line: a transaction of class "spending" (money out) that the line or a nested line owns. */
export interface LineCharge {
  id: string;
  day: string;
  /** > 0 */
  cents: number;
  pending: boolean;
}

/**
 * The line's charges in the window: its own and its nested lines' rows (each transaction once, through the same
 * ownership as Spent), of class "spending" only (refunds, transfers, card payments, loan-account rows and income are not
 * charges). Sorted by day, then id. Pending rows are included and flagged.
 */
export function lineChargesIn(
  w: DayWindow,
  txs: readonly SpendTx[],
  tags: readonly SpendTag[],
  lines: SpendLineInput[],
  lineId: string,
  ownAccountByMask?: OwnAccountByMask
): LineCharge[] {
  const windowTxs = inWindow(txs, w);
  const model = buildMonthSpend(windowTxs, [...tags], lines, { ownAccountByMask });
  const kidsOf = new Map<string, string[]>();
  for (const l of model.lines) {
    if (!l.parentLineId) continue;
    const list = kidsOf.get(l.parentLineId);
    if (list) list.push(l.id);
    else kidsOf.set(l.parentLineId, [l.id]);
  }
  const lineIds = new Set<string>();
  const stack = [lineId];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (lineIds.has(id)) continue;
    lineIds.add(id);
    for (const kid of kidsOf.get(id) ?? []) stack.push(kid);
  }
  const txIds = new Set<string>();
  for (const l of model.lines) if (lineIds.has(l.id)) for (const id of l.txIds) txIds.add(id);
  const txById = new Map(windowTxs.map((t) => [t.id, t]));
  const out: LineCharge[] = [];
  for (const id of txIds) {
    const t = txById.get(id);
    if (!t || model.verdicts.get(id)?.cls !== "spending") continue;
    out.push({ id, day: t.day, cents: -toCents(t.amount), pending: t.pending });
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
}

function half(d: Decimal): number {
  const n = d.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
  return n === 0 ? 0 : n; // never -0
}

/** Average per week / two weeks / month of `totalCents` over `days` days (month = 365.25 / 12 = 30.4375 days). */
export function averagePerCadence(totalCents: number, days: number, frequency: string): { monthlyCents: number; perCadenceCents: number; cadence: DetailCadence } {
  const t = new Decimal(totalCents);
  const monthlyCents = half(t.times("30.4375").div(days));
  if (frequency === "weekly") return { monthlyCents, perCadenceCents: half(t.times(7).div(days)), cadence: "week" };
  if (frequency === "biweekly") return { monthlyCents, perCadenceCents: half(t.times(14).div(days)), cadence: "two_weeks" };
  return { monthlyCents, perCadenceCents: monthlyCents, cadence: "month" };
}

/** $ and % change from last year; no percent when last year was zero or a net refund. */
export function yoyChange(current: number | null, prior: number, priorLabel: string): { deltaCents: number | null; pct: number | null; changeText: string } {
  if (current === null) return { deltaCents: null, pct: null, changeText: "This month has not started yet; last year's figure is shown for reference." };
  const delta = current - prior;
  if (current === 0 && prior === 0) return { deltaCents: 0, pct: null, changeText: "No spending in either period." };
  const pct = prior > 0 ? divHalfUp(delta * 100, prior) : null;
  const direction = delta === 0 ? "Same as last year" : `${delta > 0 ? "Up" : "Down"} ${moneyText(Math.abs(delta))}`;
  if (prior === 0) return { deltaCents: delta, pct: null, changeText: `${direction} (none in ${priorLabel})` };
  if (pct === null || delta === 0) return { deltaCents: delta, pct, changeText: direction };
  return { deltaCents: delta, pct, changeText: `${direction} (${pct > 0 ? "+" : ""}${pct}%)` };
}

// ---------------------------------------------------------------------------------------------------------------------
// Transactions section

/** The tag and every descendant (cycle-safe). */
export function subtreeTagIds(tagId: string, tags: readonly SpendTag[]): string[] {
  const children = new Map<string, string[]>();
  for (const t of tags) {
    if (!t.parentId) continue;
    const list = children.get(t.parentId);
    if (list) list.push(t.id);
    else children.set(t.parentId, [t.id]);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const stack = [tagId];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    for (const kid of children.get(id) ?? []) stack.push(kid);
  }
  return out;
}

export function buildTransactionsSection(input: {
  monthTxs: readonly SpendTx[];
  tags: readonly DetailTag[];
  lines: SpendLineInput[];
  lineId: string;
  ownAccountByMask?: OwnAccountByMask;
  nicknameById: ReadonlyMap<string, string>;
  isAllEntities: boolean;
  lineEntityId: string;
}): DetailTransactions {
  const tagById = new Map(input.tags.map((t) => [t.id, t]));
  const model = buildMonthSpend([...input.monthTxs], [...input.tags], input.lines, { ownAccountByMask: input.ownAccountByMask });
  const spendById = new Map(model.lines.map((l) => [l.id, l]));
  const inputById = new Map(input.lines.map((l) => [l.id, l]));
  const txById = new Map(input.monthTxs.map((t) => [t.id, t]));
  const self = spendById.get(input.lineId);

  const kidsOf = new Map<string, string[]>();
  for (const l of model.lines) {
    if (!l.parentLineId) continue;
    const list = kidsOf.get(l.parentLineId);
    if (list) list.push(l.id);
    else kidsOf.set(l.parentLineId, [l.id]);
  }
  const tagNameOfLine = (id: string) => tagById.get(inputById.get(id)?.tagId ?? "")?.name ?? "";

  const groups: DetailGroup[] = [];
  let rowsSum = 0;
  let pendingCount = 0;
  let otherEntityCents = 0;
  const otherEntities = new Set<string>();
  const visited = new Set<string>();
  function walk(id: string, depth: number) {
    if (visited.has(id)) return;
    visited.add(id);
    const spend = spendById.get(id);
    if (!spend) return;
    const tag = tagById.get(inputById.get(id)?.tagId ?? "");
    const rows: DetailRow[] = spend.txIds
      .map((txId) => txById.get(txId))
      .filter((t): t is SpendTx => t !== undefined)
      .map((t) => {
        const cents = -toCents(t.amount);
        return {
          id: t.id,
          day: t.day,
          payee: displayPayee(t.payee, input.ownAccountByMask, input.nicknameById),
          account: t.accountNickname,
          entity: input.isAllEntities ? t.entityName : null,
          cents,
          refund: model.verdicts.get(t.id)?.cls === "refund",
          pending: t.pending,
          tagIds: t.tagIds,
          tagPaths: t.tagIds.map((tid) => tagById.get(tid)?.name).filter((n): n is string => !!n),
        };
      })
      .sort((a, b) => b.day.localeCompare(a.day) || a.payee.localeCompare(b.payee) || a.id.localeCompare(b.id));
    for (const r of rows) {
      rowsSum += r.cents;
      if (r.pending) pendingCount += 1;
      const t = txById.get(r.id);
      if (input.isAllEntities && t && t.entityId !== input.lineEntityId) {
        otherEntityCents += r.cents;
        otherEntities.add(t.entityName);
      }
    }
    groups.push({
      lineId: id,
      lineLabel: depth === 0 ? (tag?.name ?? "(unknown tag)") : (tag?.shortName ?? tag?.name ?? "(unknown tag)"),
      depth,
      subtotalCents: spend.hasChildren ? toCents(spend.rolledSpend) : toCents(spend.ownSpend),
      includesNested: spend.hasChildren,
      rows,
    });
    const kids = [...(kidsOf.get(id) ?? [])].sort((a, b) => tagNameOfLine(a).localeCompare(tagNameOfLine(b)));
    for (const kid of kids) walk(kid, depth + 1);
  }
  walk(input.lineId, 0);

  const subtree = new Set(subtreeTagIds(inputById.get(input.lineId)?.tagId ?? "", input.tags));
  let notCountedCount = 0;
  for (const t of input.monthTxs) {
    const cls = model.verdicts.get(t.id)?.cls;
    if (cls && cls !== "spending" && cls !== "refund" && t.tagIds.some((id) => subtree.has(id))) notCountedCount += 1;
  }

  const totalCents = self ? toCents(self.rolledSpend) : 0;
  const names = [...otherEntities].sort();
  const otherEntityNote =
    input.isAllEntities && names.length > 0
      ? `Includes ${moneyText(otherEntityCents)} tagged on ${names.join(", ")}: the All Entities view counts every entity's spending under this category.`
      : null;
  return { groups, totalCents, rowsSumCents: rowsSum, reconciles: rowsSum === totalCents, pendingCount, notCountedCount, otherEntityNote };
}

// ---------------------------------------------------------------------------------------------------------------------
// The whole payload

export interface DetailAssemblyInput {
  /** Today's New York calendar day. */
  today: string;
  period: string;
  line: {
    lineId: string;
    entityId: string;
    tagId: string;
    accountName: string;
    entityName: string;
    isAllEntities: boolean;
    frequency: string;
    resolvedCents: number;
    rawCents: number | null;
    recurring: { count: number; monthlyCents: number } | null;
    carriedFrom: string | null;
    carriedNote: string | null;
  };
  /** The month's lines exactly as /budgets builds them (same order). */
  lines: SpendLineInput[];
  tags: readonly DetailTag[];
  ownAccountByMask?: OwnAccountByMask;
  nicknameById: ReadonlyMap<string, string>;
  /** Transactions in the read range carrying a tag of the line's subtree (page scope); null = the read failed. */
  txs: SpendTx[] | null;
  /** Shown when `txs` is null. */
  txFailMessage?: string | null;
  /**
   * The earliest tracked day of the line's entity (null = none) and each of its accounts' first tracked day; the whole
   * object null = the read failed. A missing `accountFirstDay` counts as an empty map (every account uncovered for the
   * prior-year windows: fail closed); the loader always passes it.
   */
  history: { start: string | null; accountFirstDay?: ReadonlyMap<string, string> } | null;
  seasonal: SuggestionInput["seasonal"];
  setAside: SuggestionInput["setAside"];
  lumpSumMissingSchedule: boolean;
}

const TX_UNAVAILABLE = "Unavailable: transactions could not be read.";

export function buildBudgetLineDetail(input: DetailAssemblyInput): BudgetLineDetail {
  const { line, period, today } = input;
  const tag = input.tags.find((t) => t.id === line.tagId);
  const structure = buildMonthSpend([], [...input.tags], input.lines);
  const hasChildren = structure.lines.find((l) => l.id === line.lineId)?.hasChildren ?? false;
  const periodLabel = monthName(period);
  const carriedFromLabel = line.carriedFrom ? monthName(line.carriedFrom) : null;
  const failMessage = input.txFailMessage ?? TX_UNAVAILABLE;

  // ---- 1. transactions (page scope)
  const histTxs = input.txs ? input.txs.filter((t) => t.entityId === line.entityId) : [];
  const windows = computeWindows({
    today,
    period,
    historyStart: input.history?.start ?? null,
    accountCoverage: { firstDay: input.history?.accountFirstDay ?? new Map<string, string>(), rows: histTxs },
  });
  const transactions: SectionState<DetailTransactions> = input.txs
    ? {
        status: "ok",
        data: buildTransactionsSection({
          monthTxs: inWindow(input.txs, windows.selectedMonth),
          tags: input.tags,
          lines: input.lines,
          lineId: line.lineId,
          ownAccountByMask: input.ownAccountByMask,
          nicknameById: input.nicknameById,
          isAllEntities: line.isAllEntities,
          lineEntityId: line.entityId,
        }),
      }
    : { status: "unavailable", message: failMessage };

  // ---- 2-4 history (the line's own entity)
  const historyOk = input.txs !== null && input.history !== null;
  const spendCache = new Map<string, number>();
  const spendIn = (w: DayWindow) => {
    const key = `${w.start}|${w.end}`;
    let cents = spendCache.get(key);
    if (cents === undefined) {
      cents = lineSpendIn(w, histTxs, input.tags, input.lines, line.lineId, input.ownAccountByMask);
      spendCache.set(key, cents);
    }
    return cents;
  };
  const hs = input.history?.start ?? null;
  const historyUnavailable = input.txs === null ? failMessage : "Unavailable: the start of the tracked history could not be read.";

  let average: SectionState<DetailAverageSection>;
  let avgForSuggestion: { monthlyCents: number; days: number; perCadenceCents: number } | null = null;
  if (!historyOk) average = { status: "unavailable", message: historyUnavailable };
  else if (!windows.avg90 || hs === null) average = { status: "ok", data: { none: true, message: "No tracked transactions yet." } };
  else {
    const totalCents = spendIn(windows.avg90);
    const avg = averagePerCadence(totalCents, windows.avg90.days, line.frequency);
    avgForSuggestion = { monthlyCents: avg.monthlyCents, days: windows.avg90.days, perCadenceCents: avg.perCadenceCents };
    average = {
      status: "ok",
      data: {
        startDay: windows.avg90.start,
        endDay: windows.avg90.end,
        days: windows.avg90.days,
        shortHistory: windows.avg90.shortHistory,
        historyStartDay: hs,
        totalCents,
        perCadenceCents: avg.perCadenceCents,
        cadence: avg.cadence,
        monthlyCents: avg.monthlyCents,
        lumpy: isLumpSumFrequency(line.frequency),
      },
    };
  }

  let yearOverYear: SectionState<DetailYoy>;
  if (!historyOk) yearOverYear = { status: "unavailable", message: historyUnavailable };
  else if (windows.yoy.kind === "not_yet") {
    yearOverYear = {
      status: "ok",
      data: {
        kind: "not_yet",
        message: windows.yoy.availableFrom
          ? `Available once a year of history exists (from ${windows.yoy.availableFrom})`
          : "Available once a year of history exists (no tracked transactions yet)",
        ...(windows.yoy.accountsStart ? { note: `Some of this line's spending is on an account first tracked on ${longDay(windows.yoy.accountsStart)}.` } : {}),
      },
    };
  } else {
    const y = windows.yoy;
    const priorName = monthName(y.priorPeriod);
    const through = y.through ? ` through ${shortDay(y.through)}` : "";
    const priorThrough = y.mode === "mtd" ? ` through ${shortDay(y.prior.end)}` : "";
    const currentCents = y.current ? spendIn(y.current) : null;
    const priorCents = spendIn(y.prior);
    const change = yoyChange(currentCents, priorCents, `${priorName}${priorThrough}`);
    let last90Block: DetailYoyAvailable["last90"] = null;
    if (windows.last90) {
      const cur = spendIn(windows.last90.current);
      const prior = spendIn(windows.last90.prior);
      const c = yoyChange(cur, prior, "the same days last year");
      last90Block = {
        label: `Last 90 days (${shortDay(windows.last90.current.start)} to ${shortDay(windows.last90.current.end)}) vs the same days last year`,
        currentCents: cur,
        priorCents: prior,
        deltaCents: c.deltaCents ?? 0,
        pct: c.pct,
        changeText: c.changeText,
      };
    }
    yearOverYear = {
      status: "ok",
      data: {
        kind: "available",
        historyStartDay: hs as string, // the prior window is covered, so the history start exists
        currentLabel: `${periodLabel}${through}`,
        currentCents,
        priorLabel: `${priorName}${priorThrough}`,
        priorCents,
        deltaCents: change.deltaCents,
        pct: change.pct,
        changeText: change.changeText,
        last90: last90Block,
      },
    };
  }

  const monthsChecked = historyOk
    ? windows.sixMonths.map((m) => ({ label: monthName(m.period), cents: m.covered ? spendIn(m.window) : null }))
    : [];

  let suggestionHistory: SuggestionInput["history"] = null;
  if (historyOk) {
    const chargesOf = (w: DayWindow) => lineChargesIn(w, histTxs, input.tags, input.lines, line.lineId, input.ownAccountByMask);
    // posted charges only: a pending amount can change when it posts (it still counts in the 90-day average)
    const charges90 = windows.avg90 ? chargesOf(windows.avg90).filter((c) => !c.pending).map((c) => c.cents) : [];
    // the first charge in the whole read (pending included: it proves the line exists); the read starts on or before
    // the six months and the prior-year month, so a month before it had no charge of the line
    const first = chargesOf(readRange(today, period))[0];
    const firstCharge = first ? { period: periodOfDay(first.day), label: monthName(periodOfDay(first.day)) } : null;
    const priorPeriod = shiftPeriod(period, -12);
    suggestionHistory = {
      months: windows.sixMonths
        .filter((m) => m.covered)
        .map((m) => ({ period: m.period, label: monthName(m.period), cents: spendIn(m.window) })),
      avg90: avgForSuggestion,
      yoyMonth: windows.yoyFullPrior ? { label: monthName(priorPeriod), cents: spendIn(windows.yoyFullPrior), period: priorPeriod } : null,
      charges90,
      firstCharge,
    };
  }

  const suggestion = suggestBudget({
    periodLabel,
    frequency: line.frequency,
    currentResolvedCents: line.resolvedCents,
    rawCents: line.rawCents,
    hasChildren,
    carriedFromLabel,
    recurring: line.recurring,
    setAside: input.setAside,
    lumpSumMissingSchedule: input.lumpSumMissingSchedule,
    seasonal: input.seasonal,
    history: suggestionHistory,
    historyUnavailableMessage: historyOk ? null : historyUnavailable,
    historyStartLabel: hs ? longDay(hs) : null,
  });

  return {
    line: {
      entityId: line.entityId,
      tagId: line.tagId,
      period,
      periodLabel,
      label: tag?.name ?? "(unknown tag)",
      shortName: tag?.shortName ?? tag?.name ?? "(unknown tag)",
      accountName: line.accountName,
      entityName: line.entityName,
      isAllEntities: line.isAllEntities,
      frequency: line.frequency,
      resolvedCents: line.resolvedCents,
      rawCents: line.rawCents,
      hasChildren,
      recurringLinked: line.recurring !== null && line.recurring.count > 0,
      carriedFromLabel,
      carriedNote: line.carriedNote,
    },
    transactions,
    average,
    yearOverYear,
    suggestion: { status: "ok", data: suggestion },
    monthsChecked,
  };
}
