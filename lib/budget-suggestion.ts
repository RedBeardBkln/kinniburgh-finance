// The suggested amount in the /budgets line detail dialog. PURE and CLIENT-SAFE: integer cents only (no Decimal, no
// Prisma, no database, no clock, no Next). The inputs are computed by lib/budget-line-detail.ts from the same spend
// model as the line's Spent figure; this file only decides which input drives the figure, rounds it and words it.
//
// Precedence (first match wins):
//   1. recurring  the line has linked recurring expenses: they REPLACE its budget on /budgets, so no amount is
//                 suggested (the history figure is mentioned as a note only);
//   2. auto_sum   a parent line with no amount of its own (it adds up its nested lines): no amount;
//   3. set_aside  an annual / semi-annual / quarterly line with its amount due and due date set: the amount due divided
//                 by the months of the cycle, rounded up to a whole dollar (arithmetic on the owner's own figures);
//                 a lump-sum line WITHOUT that schedule gets no suggestion (a history average of lumps means nothing);
//   4. seasonal   a seasonal line whose model has an estimate for the month: that estimate, rounded up;
//   5. history    weekly / biweekly lines: the usual charge (the exact-cent mode of the posted charges in the last 90
//                 days: 3+ matches, a strict majority, enough charges for the frequency) x 52/12 or 26/12, rounded to a
//                 whole dollar; otherwise the 90-day per-week (per two weeks) average x 52/12 (26/12), rounded up.
//                 Calendar months are never used for them (a month holds 4 or 5 weekly charges).
//                 Other lines: the median of up to 3 candidates: the median of the last 6 complete months (3+ needed),
//                 the trailing 90-day average per month (60+ days needed) and the same month last year (when tracked);
//                 rounded up. Months before the line's first charge are left out (and the same month last year when it is
//                 before that charge), and a run of 3+ empty months before the latest charges restarts the series.
// Wording is observational ("Your history suggests about $X a month"), never advice; no data = no figure, and why.
import { isLumpSumFrequency } from "@/lib/annual-bill";

// ---- thresholds (planner's choices, not the owner's; see .claude/pipeline/budget-line-drilldown/01-plan.md D6)
/** Complete months needed before their median counts. */
export const MIN_COMPLETE_MONTHS = 3;
/** Days of history needed before the 90-day average counts. */
export const MIN_AVG_DAYS = 60;
/** Spread between the candidates (as a percent of the figure) at or below which confidence can be high. */
export const HIGH_SPREAD_PCT = 25;
/** Spread above which confidence is low. */
export const LOW_SPREAD_PCT = 50;
/** Below this many cents the figure is rounded up to a whole dollar; from it up, to the next $5. */
export const FIVE_DOLLAR_FROM_CENTS = 10_000;
/** The largest amount the budget update action accepts (digits with up to 2 decimals, NUMERIC(14,2) is far above). */
export const MAX_APPLY_CENTS = 99_999_999;
// ---- Round 3 (owner correction 2026-12-11; .claude/pipeline/budget-line-drilldown/01-plan.md R3-D4, R3-D8)
/** Matching charges needed before the usual (most common) charge of a weekly / biweekly line counts. */
export const MIN_USUAL_CHARGES = 3;
/** Share of the charges (percent) the usual charge must reach, with HIGH_USUAL_MATCHES, for high confidence. */
export const HIGH_USUAL_SHARE_PCT = 75;
/** Matching charges needed for high confidence. */
export const HIGH_USUAL_MATCHES = 6;
/** A run of at least this many empty months followed by charges restarts a line's monthly series. */
export const RESTART_GAP_MONTHS = 3;

export type Confidence = "low" | "medium" | "high";

export interface SuggestionInput {
  /** "January 2027": the month being budgeted. */
  periodLabel: string;
  /** Budget.frequency */
  frequency: string;
  /** The line's budget as /budgets shows it (resolved: recurring, stored or auto-sum). */
  currentResolvedCents: number;
  /** The stored Budget.budgeted (null = auto-sum). */
  rawCents: number | null;
  /** The line has nested lines under it. */
  hasChildren: boolean;
  /** "November 2026" when the line is carried into the month shown; else null. */
  carriedFromLabel: string | null;
  /** Linked recurring expenses (count and summed monthly equivalent); null = none. */
  recurring: { count: number; monthlyCents: number } | null;
  /** Lump-sum lines with a complete schedule; null otherwise. */
  setAside: { requiredMonthlyCents: number; totalDueCents: number; cycleMonths: number; nextDueLabel: string } | null;
  /** Lump-sum frequency but the due month, due day or amount due is missing. */
  lumpSumMissingSchedule: boolean;
  /** null = not a seasonal line. */
  seasonal:
    | { status: "estimate"; monthCents: number; confidence: Confidence; shortBasis: string }
    | { status: "none" }
    | { status: "failed" }
    | null;
  /** null = the transactions could not be read. */
  history: {
    /** The last 6 complete New York months that are fully tracked, oldest first. */
    months: { period: string; label: string; cents: number }[];
    /** null = no history at all. `perCadenceCents` = per week / two weeks for those lines (per month otherwise). */
    avg90: { monthlyCents: number; days: number; perCadenceCents?: number } | null;
    /** The same month last year (full month), only when it is fully tracked. `period` = "YYYY-MM". */
    yoyMonth: { label: string; cents: number; period?: string } | null;
    /** Posted "spending" charges of the line (and its nested lines) in the avg90 window, in cents (> 0). Omitted = none. */
    charges90?: readonly number[];
    /** The line's first charge in the history read; null / omitted = none seen (nothing is dropped). */
    firstCharge?: { period: string; label: string } | null;
  } | null;
  /** Why `history` is null ("Unavailable: ..."), shown as the suggestion's message; omitted/null = the default. */
  historyUnavailableMessage?: string | null;
  /** "Mar 4, 2026"; null = no tracked transactions. */
  historyStartLabel: string | null;
}

export type SuggestionAmount = {
  kind: "history" | "seasonal" | "set_aside";
  amountCents: number;
  confidence: Confidence;
  headline: string;
  basis: string[];
  comparison: string;
  weeklyNote: string | null;
};

export type SuggestionMessage = {
  kind: "recurring" | "auto_sum" | "none" | "unavailable";
  message: string;
  historyNote: string | null;
};

export type Suggestion = SuggestionAmount | SuggestionMessage;

// ---------------------------------------------------------------------------------------------------------------------
// Integer helpers

/** n / d rounded half away from zero, on integers (d > 0). Never Math.round on a negative. */
export function divHalfUp(n: number, d: number): number {
  if (d <= 0) throw new Error("divHalfUp: divisor must be positive");
  const sign = n < 0 ? -1 : 1;
  const a = Math.abs(n);
  const q = Math.floor(a / d);
  const r = a - q * d;
  const out = r * 2 >= d ? q + 1 : q;
  return out === 0 ? 0 : sign * out; // never -0
}

/** c rounded up to a multiple of m (c > 0). Exact on integers. */
export function ceilTo(c: number, m: number): number {
  return Math.ceil(c / m) * m;
}

/** Under $100: up to a whole dollar; from $100: up to the next $5. An exact multiple stays the same. */
export function roundUpSuggestion(c: number): number {
  return c < FIVE_DOLLAR_FROM_CENTS ? ceilTo(c, 100) : ceilTo(c, 500);
}

function roundingNote(base: number): string {
  return base < FIVE_DOLLAR_FROM_CENTS ? "Rounded up to a whole dollar." : "Rounded up to the next $5.";
}

/** Median of integer cents; an even count averages the two middle values (half-up). */
export function medianCents(values: readonly number[]): number {
  if (values.length === 0) throw new Error("medianCents: empty");
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : divHalfUp((s[mid - 1] as number) + (s[mid] as number), 2);
}

/** "$1,234.56" (a negative gets a leading minus). */
export function moneyText(cents: number): string {
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100).toLocaleString("en-US");
  const frac = String(abs % 100).padStart(2, "0");
  return `${cents < 0 ? "-" : ""}$${whole}.${frac}`;
}

/** "$1,235" for a whole-dollar amount, "$12.34" otherwise. */
export function roundMoneyText(cents: number): string {
  if (cents % 100 !== 0) return moneyText(cents);
  return `${cents < 0 ? "-" : ""}$${Math.floor(Math.abs(cents) / 100).toLocaleString("en-US")}`;
}

/** "123.45" for the budget update action, built from integer cents (never a float). */
export function centsToAmountString(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) throw new Error("centsToAmountString: non-negative integer cents only");
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The history base (shared by the history rule and the recurring / auto-sum notes)

interface HistoryBase {
  base: number;
  candidates: number[];
  basis: string[];
  usedMonthsCount: number;
  usedAvgDays: number;
}

type HistoryMonth = NonNullable<SuggestionInput["history"]>["months"][number];

interface MonthFilter {
  kept: HistoryMonth[];
  /** Basis lines naming what was dropped (first charge, then restart). */
  notes: string[];
  /** Why months were dropped; null = nothing dropped (the unfiltered wording applies). */
  reason: "first_charge" | "restart" | null;
}

/**
 * R3-D7 / R3-D8: drop the months before the line's first charge (not real $0 months: the line did not exist yet), then,
 * after the latest run of RESTART_GAP_MONTHS+ empty months (cents <= 0) that is FOLLOWED by a month with charges, drop
 * that run and everything before it (the line stopped and restarted). A trailing empty run is kept (the line may really
 * have stopped), and so are runs of 1-2 months (a slipped or quarterly payment).
 */
function filterMonths(history: NonNullable<SuggestionInput["history"]>): MonthFilter {
  const notes: string[] = [];
  let reason: MonthFilter["reason"] = null;
  let kept = history.months;
  const fc = history.firstCharge;
  if (fc) {
    const after = kept.filter((m) => m.period >= fc.period);
    if (after.length < kept.length) {
      notes.push(`Months before ${fc.label} are left out: the line's first charge was in ${fc.label}.`);
      reason = "first_charge";
    }
    kept = after;
  }
  let lastPositive = -1;
  for (let i = kept.length - 1; i >= 0; i--) {
    if ((kept[i] as HistoryMonth).cents > 0) {
      lastPositive = i;
      break;
    }
  }
  // the latest run of empty months that ends before the last month with charges
  let runEnd = -1;
  let runLength = 0;
  for (let j = lastPositive - 1; j >= 0; j--) {
    if ((kept[j] as HistoryMonth).cents > 0) continue;
    let i = j;
    while (i - 1 >= 0 && (kept[i - 1] as HistoryMonth).cents <= 0) i--;
    if (j - i + 1 >= RESTART_GAP_MONTHS) {
      runEnd = j;
      runLength = j - i + 1;
      break;
    }
    j = i; // the loop's j-- moves past this short run
  }
  if (runEnd >= 0) {
    kept = kept.slice(runEnd + 1);
    const firstKept = kept[0] as HistoryMonth; // non-empty: the month with charges after the run is kept
    notes.push(`Months before ${firstKept.label} are left out: no charges in the ${runLength} months before the charges started again.`);
    reason = "restart";
  }
  return { kept: [...kept], notes, reason };
}

function historyBase(history: NonNullable<SuggestionInput["history"]>): HistoryBase | null {
  const candidates: number[] = [];
  const used: string[] = [];
  const leftOut: string[] = [];
  let usedMonthsCount = 0;
  let usedAvgDays = 0;

  const f = filterMonths(history);
  const n = f.kept.length;
  if (n >= MIN_COMPLETE_MONTHS) {
    const m = medianCents(f.kept.map((x) => x.cents));
    candidates.push(m);
    usedMonthsCount = n;
    used.push(...f.notes, `Median of the last ${n} complete months: ${moneyText(m)}`);
  } else if (f.reason === null) {
    leftOut.push(
      n === 0
        ? "Monthly median left out: no complete tracked month yet."
        : `Monthly median left out: only ${n} complete tracked month${n === 1 ? "" : "s"} (${MIN_COMPLETE_MONTHS} are used).`
    );
  } else {
    leftOut.push(
      ...f.notes,
      n === 0
        ? `Monthly median left out: no complete month since ${f.reason === "restart" ? "the charges started again" : "the line's first charge"}.`
        : `Monthly median left out: only ${n} complete month${n === 1 ? "" : "s"} since ${(f.kept[0] as HistoryMonth).label} (${MIN_COMPLETE_MONTHS} are used).`
    );
  }

  if (history.avg90 && history.avg90.days >= MIN_AVG_DAYS) {
    candidates.push(history.avg90.monthlyCents);
    usedAvgDays = history.avg90.days;
    used.push(`Average of the last ${history.avg90.days} days: ${moneyText(history.avg90.monthlyCents)} a month`);
  } else {
    leftOut.push(
      history.avg90
        ? `90-day average left out: only ${history.avg90.days} day${history.avg90.days === 1 ? "" : "s"} of history.`
        : "90-day average left out: no tracked history."
    );
  }

  const fc = history.firstCharge;
  if (history.yoyMonth && fc && history.yoyMonth.period && history.yoyMonth.period < fc.period) {
    // R3-D7 extension: a $0 for a month in which the line did not exist yet is not a real figure
    leftOut.push(`Same month last year (${history.yoyMonth.label}) left out: before the line's first charge.`);
  } else if (history.yoyMonth) {
    candidates.push(history.yoyMonth.cents);
    used.push(`Same month last year (${history.yoyMonth.label}): ${moneyText(history.yoyMonth.cents)}`);
  } else {
    leftOut.push("Same month last year: not available yet.");
  }

  if (candidates.length === 0) return null;
  const base = candidates.length === 1 ? (candidates[0] as number) : candidates.length === 2 ? divHalfUp((candidates[0] as number) + (candidates[1] as number), 2) : medianCents(candidates);
  return { base, candidates, basis: [...used, ...leftOut], usedMonthsCount, usedAvgDays };
}

function historyConfidence(h: HistoryBase): Confidence {
  const spread = Math.max(...h.candidates) - Math.min(...h.candidates);
  if (h.candidates.length === 1 || spread * 100 > LOW_SPREAD_PCT * h.base) return "low";
  if (h.candidates.length >= 2 && h.usedMonthsCount === 6 && h.usedAvgDays >= 90 && spread * 100 <= HIGH_SPREAD_PCT * h.base) return "high";
  return "medium";
}

// ---------------------------------------------------------------------------------------------------------------------
// Weekly and biweekly lines (R3-D1..R3-D6): the usual charge, else the 90-day per-cadence average

type CadenceResult =
  | { kind: "amount"; amount: number; confidence: Confidence; basis: string[]; weeklyNote: string | null }
  | { kind: "no_net" }
  | { kind: "not_enough" };

function isCadenceFrequency(frequency: string): frequency is "weekly" | "biweekly" {
  return frequency === "weekly" || frequency === "biweekly";
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function cadenceBase(history: NonNullable<SuggestionInput["history"]>, frequency: "weekly" | "biweekly"): CadenceResult {
  const weekly = frequency === "weekly";
  const occ = weekly ? 52 : 26;
  const noun = weekly ? "weekly" : "two-week";
  const per = weekly ? "a week" : "every two weeks";
  const calendarLine = `Calendar-month figures are not used for a ${frequency} line: a month holds ${weekly ? "4 or 5 weekly" : "2 or 3 two-week"} charges.`;
  const avg = history.avg90;

  // the usual charge: the exact-cent mode (no tolerance, multiples do not match)
  const charges = (history.charges90 ?? []).filter((c) => Number.isInteger(c) && c > 0);
  const n = charges.length;
  const counts = new Map<number, number>();
  for (const c of charges) counts.set(c, (counts.get(c) ?? 0) + 1);
  let u = 0;
  let k = 0;
  for (const [value, count] of counts) {
    if (count > k || (count === k && value > u)) {
      u = value;
      k = count;
    }
  }
  const majority = k >= MIN_USUAL_CHARGES && 2 * k > n;
  // enough charges for the frequency: at least half the occurrences it implies over the window
  // (weekly: n x 14 >= days; biweekly: n x 28 >= days), so a line billed monthly is not multiplied by 52/12
  const cadenceOk = avg !== null && n * (weekly ? 14 : 28) >= avg.days;

  if (avg && majority && cadenceOk) {
    const exact = divHalfUp(u * occ, 12);
    const nearest = divHalfUp(exact, 100) * 100;
    // a usual charge under ~12 cents would round to $0: round it up to a whole dollar instead (never a $0 figure)
    const amount = nearest > 0 ? nearest : ceilTo(exact, 100);
    const avgWhole = divHalfUp(avg.monthlyCents, 100) * 100;
    const diff = avg.monthlyCents - exact;
    const suffix =
      diff <= -100
        ? weekly
          ? " (some weeks were skipped or partial)"
          : " (some two-week periods were skipped or partial)"
        : diff >= 100
          ? " (some charges were larger than the usual one)"
          : "";
    return {
      kind: "amount",
      amount,
      confidence: 4 * k >= 3 * n && k >= HIGH_USUAL_MATCHES ? "high" : "medium",
      basis: [
        `Usual ${noun} charge ${moneyText(u)} (${k} of ${n} charges in the last ${avg.days} days) × ${occ} ÷ 12 = ${moneyText(exact)}.`,
        `The last ${avg.days} days averaged about ${roundMoneyText(avgWhole)} a month${suffix}.`,
        calendarLine,
        nearest > 0 ? "Rounded to the nearest whole dollar." : "Rounded up to a whole dollar.",
      ],
      weeklyNote: `The usual charge is ${moneyText(u)} ${per} (budgets are stored per month).`,
    };
  }

  if (!avg || avg.days < MIN_AVG_DAYS || avg.perCadenceCents === undefined) return { kind: "not_enough" };
  const base = divHalfUp(avg.perCadenceCents * occ, 12);
  if (base <= 0) return { kind: "no_net" };
  const amount = roundUpSuggestion(base);
  const reason =
    n === 0
      ? `No charges in the last ${avg.days} days.`
      : !majority
        ? `No single charge covers most of the ${plural(n, "charge")} in the last ${avg.days} days.`
        : `The ${plural(n, "charge")} in the last ${avg.days} days are fewer than a ${frequency} line would have.`;
  return {
    kind: "amount",
    amount,
    confidence: avg.days >= 90 ? "medium" : "low",
    basis: [reason, `Average of the last ${avg.days} days: ${moneyText(avg.perCadenceCents)} ${per} × ${occ} ÷ 12 = ${moneyText(base)} a month.`, calendarLine, roundingNote(base)],
    weeklyNote: weeklyNoteFor(amount, frequency),
  };
}

function historyNoteFor(history: SuggestionInput["history"], frequency: string): string | null {
  if (!history) return null;
  if (isCadenceFrequency(frequency)) {
    const c = cadenceBase(history, frequency);
    return c.kind === "amount" ? `Your history suggests about ${roundMoneyText(c.amount)} a month.` : null;
  }
  const h = historyBase(history);
  if (!h || h.base <= 0) return null;
  return `Your history suggests about ${roundMoneyText(roundUpSuggestion(h.base))} a month.`;
}

function comparisonText(amount: number, input: SuggestionInput): string {
  const carried = input.carriedFromLabel ? ` (carried from ${input.carriedFromLabel})` : "";
  const head = `Current budget: ${moneyText(input.currentResolvedCents)}${carried}.`;
  const delta = amount - input.currentResolvedCents;
  if (delta === 0) return `${head} That is the same as the current budget.`;
  return `${head} The suggestion is ${moneyText(Math.abs(delta))} ${delta > 0 ? "higher" : "lower"}.`;
}

function weeklyNoteFor(amount: number, frequency: string): string | null {
  if (frequency === "weekly") return `About ${moneyText(divHalfUp(amount * 12, 52))} a week (budgets are stored per month).`;
  if (frequency === "biweekly") return `About ${moneyText(divHalfUp(amount * 12, 26))} every two weeks (budgets are stored per month).`;
  return null;
}

function amountSuggestion(
  kind: SuggestionAmount["kind"],
  amountCents: number,
  confidence: Confidence,
  headline: string,
  basis: string[],
  input: SuggestionInput,
  weeklyNote: string | null = weeklyNoteFor(amountCents, input.frequency)
): SuggestionAmount {
  return {
    kind,
    amountCents,
    confidence,
    headline,
    basis,
    comparison: comparisonText(amountCents, input),
    weeklyNote,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The rule

export function suggestBudget(input: SuggestionInput): Suggestion {
  // 1. linked recurring expenses replace the budget
  if (input.recurring && input.recurring.count > 0) {
    const n = input.recurring.count;
    return {
      kind: "recurring",
      message: `This line's budget is the total of its ${n} linked recurring expense${n === 1 ? "" : "s"}, ${moneyText(input.recurring.monthlyCents)} a month; changing those changes it.`,
      historyNote: historyNoteFor(input.history, input.frequency),
    };
  }

  // 2. a parent with no amount of its own
  if (input.hasChildren && input.rawCents === null) {
    return {
      kind: "auto_sum",
      message: `This line adds up its nested lines (${moneyText(input.currentResolvedCents)}); open a nested line to see its own figures.`,
      historyNote: historyNoteFor(input.history, input.frequency),
    };
  }

  // 3. lump-sum lines: the set-aside, or nothing
  if (isLumpSumFrequency(input.frequency)) {
    // a set-aside of $0 is never suggested, whatever the caller passes (the loader also refuses an amount due of 0)
    if (input.setAside && input.setAside.requiredMonthlyCents > 0 && !input.lumpSumMissingSchedule) {
      const s = input.setAside;
      const amount = ceilTo(s.requiredMonthlyCents, 100);
      // steady-state wording: over a cycle that is already partly past, the page's shortfall figure says what is short
      return amountSuggestion(
        "set_aside",
        amount,
        "high",
        `Setting aside about ${roundMoneyText(amount)} a month covers ${moneyText(s.totalDueCents)} due every ${s.cycleMonths} months (next due ${s.nextDueLabel}).`,
        [`${moneyText(s.totalDueCents)} due every ${s.cycleMonths} months / ${s.cycleMonths} months = ${moneyText(s.requiredMonthlyCents)}, rounded up to a whole dollar.`],
        input
      );
    }
    return {
      kind: "none",
      message: "This line is paid in lump sums; set its amount due and due date to see a monthly set-aside.",
      historyNote: null,
    };
  }

  // 4. the seasonal estimate for the month
  let seasonalFallback = false;
  if (input.seasonal) {
    if (input.seasonal.status === "estimate" && input.seasonal.monthCents > 0) {
      const amount = roundUpSuggestion(input.seasonal.monthCents);
      return amountSuggestion(
        "seasonal",
        amount,
        input.seasonal.confidence,
        `The seasonal estimate for ${input.periodLabel} is about ${roundMoneyText(amount)}.`,
        [input.seasonal.shortBasis, roundingNote(input.seasonal.monthCents)],
        input
      );
    }
    seasonalFallback = true;
  }

  // 5. history
  if (!input.history) {
    return { kind: "unavailable", message: input.historyUnavailableMessage ?? "Unavailable: transactions could not be read.", historyNote: null };
  }
  const SEASONAL_FALLBACK_NOTE = "No seasonal estimate is available for this line yet; seasonal bills vary by month, so treat this as a rough figure.";
  const frequency = input.frequency;
  if (isCadenceFrequency(frequency)) {
    const c = cadenceBase(input.history, frequency);
    if (c.kind === "not_enough") {
      return {
        kind: "none",
        message: input.historyStartLabel
          ? `Not enough history yet: a suggestion for a ${frequency} line needs at least ${MIN_USUAL_CHARGES} charges of the same amount, or ${MIN_AVG_DAYS} days of tracked transactions (tracked since ${input.historyStartLabel}).`
          : "No tracked transactions yet.",
        historyNote: null,
      };
    }
    if (c.kind === "no_net") {
      return { kind: "none", message: "No net spending on this line in the periods checked, so there is nothing to suggest.", historyNote: null };
    }
    const basis = [...c.basis];
    let confidence = c.confidence;
    if (seasonalFallback) {
      basis.push(SEASONAL_FALLBACK_NOTE);
      confidence = "low";
    }
    return amountSuggestion("history", c.amount, confidence, `Your history suggests about ${roundMoneyText(c.amount)} a month.`, basis, input, c.weeklyNote);
  }
  const h = historyBase(input.history);
  if (!h) {
    return {
      kind: "none",
      message: input.historyStartLabel
        ? `Not enough history yet: a suggestion needs at least ${MIN_COMPLETE_MONTHS} complete months or ${MIN_AVG_DAYS} days of tracked transactions (tracked since ${input.historyStartLabel}).`
        : "No tracked transactions yet.",
      historyNote: null,
    };
  }
  if (h.base <= 0) {
    return { kind: "none", message: "No net spending on this line in the periods checked, so there is nothing to suggest.", historyNote: null };
  }
  const amount = roundUpSuggestion(h.base);
  const basis = [...h.basis, roundingNote(h.base)];
  let confidence = historyConfidence(h);
  if (seasonalFallback) {
    basis.push(SEASONAL_FALLBACK_NOTE);
    confidence = "low";
  }
  return amountSuggestion("history", amount, confidence, `Your history suggests about ${roundMoneyText(amount)} a month.`, basis, input);
}

/** Whether the dialog offers "Use this amount" (history and set-aside figures only; see plan R4 for seasonal). */
export function canApplySuggestion(
  s: Suggestion,
  line: { resolvedCents: number; recurringLinked: boolean; hasChildren: boolean; rawCents: number | null }
): s is SuggestionAmount {
  if (s.kind !== "history" && s.kind !== "set_aside") return false;
  if (line.recurringLinked) return false;
  if (line.hasChildren && line.rawCents === null) return false;
  if (s.amountCents === line.resolvedCents) return false;
  return s.amountCents > 0 && s.amountCents <= MAX_APPLY_CENTS;
}

/** Every string a suggestion carries (for the wording test). */
export function suggestionStrings(s: Suggestion): string[] {
  if ("message" in s) return [s.message, ...(s.historyNote ? [s.historyNote] : [])];
  return [s.headline, ...s.basis, s.comparison, ...(s.weeklyNote ? [s.weeklyNote] : [])];
}
