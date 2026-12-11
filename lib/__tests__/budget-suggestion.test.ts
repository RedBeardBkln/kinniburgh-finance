import { describe, expect, it } from "vitest";
import {
  canApplySuggestion,
  centsToAmountString,
  divHalfUp,
  medianCents,
  roundUpSuggestion,
  suggestBudget,
  suggestionStrings,
  type Suggestion,
  type SuggestionInput,
} from "@/lib/budget-suggestion";

const months = (...cents: number[]) => cents.map((c, i) => ({ period: `2026-0${i + 1}`, label: `M${i + 1}`, cents: c }));

function input(over: Partial<SuggestionInput> = {}): SuggestionInput {
  return {
    periodLabel: "January 2027",
    frequency: "monthly",
    currentResolvedCents: 20_000,
    rawCents: 20_000,
    hasChildren: false,
    carriedFromLabel: null,
    recurring: null,
    setAside: null,
    lumpSumMissingSchedule: false,
    seasonal: null,
    history: { months: months(20_000, 20_000, 20_000, 20_000, 20_000, 20_000), avg90: { monthlyCents: 20_000, days: 90 }, yoyMonth: null },
    historyStartLabel: "Jan 1, 2026",
    ...over,
  };
}

function amount(s: Suggestion) {
  if (!("amountCents" in s)) throw new Error(`expected an amount, got ${s.kind}`);
  return s;
}

describe("integer helpers", () => {
  it("divHalfUp rounds half away from zero, also for negatives", () => {
    expect(divHalfUp(5, 2)).toBe(3);
    expect(divHalfUp(4, 2)).toBe(2);
    expect(divHalfUp(7, 3)).toBe(2);
    expect(divHalfUp(-5, 2)).toBe(-3);
    expect(divHalfUp(-7, 3)).toBe(-2);
    expect(divHalfUp(-1, 3)).toBe(0);
    expect(divHalfUp(0, 7)).toBe(0);
  });

  it("roundUpSuggestion: whole dollar under $100, the next $5 from $100", () => {
    expect(roundUpSuggestion(1)).toBe(100);
    expect(roundUpSuggestion(9_999)).toBe(10_000);
    expect(roundUpSuggestion(10_000)).toBe(10_000);
    expect(roundUpSuggestion(10_001)).toBe(10_500);
    expect(roundUpSuggestion(12_500)).toBe(12_500);
    expect(roundUpSuggestion(4_200)).toBe(4_200);
  });

  it("median: odd = middle, even = mean of the two middle values (half-up)", () => {
    expect(medianCents([300, 100, 200])).toBe(200);
    expect(medianCents([100, 300, 200, 400])).toBe(250);
    expect(medianCents([100, 200])).toBe(150);
    expect(medianCents([100, 201])).toBe(151);
  });

  it("centsToAmountString builds the action's amount from integer cents", () => {
    expect(centsToAmountString(12_345)).toBe("123.45");
    expect(centsToAmountString(5)).toBe("0.05");
    expect(centsToAmountString(10_000)).toBe("100.00");
    expect(() => centsToAmountString(-1)).toThrow();
    expect(() => centsToAmountString(1.5)).toThrow();
  });
});

describe("precedence", () => {
  const setAside = { requiredMonthlyCents: 10_001, totalDueCents: 120_012, cycleMonths: 12, nextDueLabel: "Jun 15, 2027" };
  const seasonal = { status: "estimate" as const, monthCents: 31_234, confidence: "medium" as const, shortBasis: "From 2 years of bills." };

  it("recurring beats everything and suggests no amount (with a history note)", () => {
    const s = suggestBudget(input({ recurring: { count: 2, monthlyCents: 4_500 }, hasChildren: true, rawCents: null, setAside, seasonal, frequency: "annual" }));
    expect(s.kind).toBe("recurring");
    if (s.kind !== "recurring") return;
    expect(s.message).toBe("This line's budget is the total of its 2 linked recurring expenses, $45.00 a month; changing those changes it.");
    expect(s.historyNote).toBe("Your history suggests about $200 a month.");
    const one = suggestBudget(input({ recurring: { count: 1, monthlyCents: 999 } }));
    expect("message" in one && one.message).toContain("its 1 linked recurring expense,");
  });

  it("auto-sum beats set-aside, seasonal and history", () => {
    const s = suggestBudget(input({ hasChildren: true, rawCents: null, currentResolvedCents: 30_000, setAside, seasonal, frequency: "annual" }));
    expect(s.kind).toBe("auto_sum");
    if (s.kind !== "auto_sum") return;
    expect(s.message).toBe("This line adds up its nested lines ($300.00); open a nested line to see its own figures.");
  });

  it("a parent with its own amount is not auto-sum", () => {
    expect(suggestBudget(input({ hasChildren: true, rawCents: 5_000 })).kind).toBe("history");
  });

  it("set-aside: required monthly rounded up to a whole dollar, high confidence", () => {
    const s = amount(suggestBudget(input({ frequency: "annual", setAside, seasonal })));
    expect(s.kind).toBe("set_aside");
    expect(s.amountCents).toBe(10_100);
    expect(s.confidence).toBe("high");
    expect(s.headline).toBe("Setting aside about $101 a month covers $1,200.12 due every 12 months (next due Jun 15, 2027).");
    expect(s.basis).toEqual(["$1,200.12 due every 12 months / 12 months = $100.01, rounded up to a whole dollar."]);
  });

  it("a set-aside of $0 a month is never suggested, whatever the caller passes", () => {
    const s = suggestBudget(input({ frequency: "annual", setAside: { ...setAside, requiredMonthlyCents: 0 } }));
    expect(s.kind).toBe("none");
    expect(suggestionStrings(s).join(" ")).not.toContain("$0");
  });

  it("history unavailable: the caller's reason is the message", () => {
    const s = suggestBudget(input({ history: null, historyUnavailableMessage: "Unavailable: too many entries to check for this line." }));
    expect(s).toEqual({ kind: "unavailable", message: "Unavailable: too many entries to check for this line.", historyNote: null });
  });

  it("a lump-sum line without a schedule gives none, never a history average", () => {
    const s = suggestBudget(input({ frequency: "quarterly", lumpSumMissingSchedule: true }));
    expect(s.kind).toBe("none");
    expect("message" in s && s.message).toBe("This line is paid in lump sums; set its amount due and due date to see a monthly set-aside.");
  });

  it("seasonal estimate beats history and keeps the plan's confidence", () => {
    const s = amount(suggestBudget(input({ seasonal })));
    expect(s.kind).toBe("seasonal");
    expect(s.amountCents).toBe(31_500);
    expect(s.confidence).toBe("medium");
    expect(s.headline).toBe("The seasonal estimate for January 2027 is about $315.");
    expect(s.basis).toEqual(["From 2 years of bills.", "Rounded up to the next $5."]);
  });

  it("a seasonal line without an estimate (gated or failed) falls back to history, capped at low, with a note", () => {
    for (const status of ["none", "failed"] as const) {
      const s = amount(suggestBudget(input({ seasonal: { status } })));
      expect(s.kind).toBe("history");
      expect(s.confidence).toBe("low");
      expect(s.basis).toContain("No seasonal estimate is available for this line yet; seasonal bills vary by month, so treat this as a rough figure.");
    }
    // an "estimate" of zero is not an estimate
    expect(suggestBudget(input({ seasonal: { ...seasonal, monthCents: 0 } })).kind).toBe("history");
  });
});

describe("history candidates", () => {
  it("M6 needs at least 3 covered months", () => {
    const two = amount(suggestBudget(input({ history: { months: months(10_000, 10_000), avg90: { monthlyCents: 4_000, days: 90 }, yoyMonth: null } })));
    expect(two.amountCents).toBe(4_000); // only the 90-day average
    expect(two.basis).toContain("Monthly median left out: only 2 complete tracked months (3 are used).");
    const three = amount(suggestBudget(input({ history: { months: months(6_000, 6_000, 6_000), avg90: null, yoyMonth: null } })));
    expect(three.amountCents).toBe(6_000);
    expect(three.basis[0]).toBe("Median of the last 3 complete months: $60.00");
  });

  it("H90 needs at least 60 days", () => {
    const at59 = suggestBudget(input({ history: { months: [], avg90: { monthlyCents: 5_000, days: 59 }, yoyMonth: null } }));
    expect(at59.kind).toBe("none");
    expect("message" in at59 && at59.message).toBe(
      "Not enough history yet: a suggestion needs at least 3 complete months or 60 days of tracked transactions (tracked since Jan 1, 2026)."
    );
    const at60 = amount(suggestBudget(input({ history: { months: [], avg90: { monthlyCents: 5_000, days: 60 }, yoyMonth: null } })));
    expect(at60.amountCents).toBe(5_000);
    expect(at60.basis).toContain("Average of the last 60 days: $50.00 a month");
    const short = amount(suggestBudget(input({ history: { months: months(1, 1, 1), avg90: { monthlyCents: 5_000, days: 41 }, yoyMonth: null } })));
    expect(short.basis).toContain("90-day average left out: only 41 days of history.");
  });

  it("YoY is used only when present", () => {
    const s = amount(suggestBudget(input({ history: { months: [], avg90: null, yoyMonth: { label: "January 2026", cents: 7_777 } } })));
    expect(s.amountCents).toBe(7_800);
    expect(s.basis[0]).toBe("Same month last year (January 2026): $77.77");
    const without = amount(suggestBudget(input()));
    expect(without.basis).toContain("Same month last year: not available yet.");
  });

  it("base: 1 candidate = it; 2 = mean (half-up on an odd sum); 3 = their median", () => {
    expect(amount(suggestBudget(input({ history: { months: [], avg90: { monthlyCents: 4_321, days: 90 }, yoyMonth: null } }))).amountCents).toBe(4_400);
    // 2 candidates: (5000 + 5001) / 2 = 5000.5 -> 5001 -> $51
    expect(amount(suggestBudget(input({ history: { months: months(5_000, 5_000, 5_000), avg90: { monthlyCents: 5_001, days: 90 }, yoyMonth: null } }))).amountCents).toBe(5_100);
    // 3 candidates: median of 3000, 9000, 4000 = 4000
    expect(
      amount(suggestBudget(input({ history: { months: months(3_000, 3_000, 3_000), avg90: { monthlyCents: 9_000, days: 90 }, yoyMonth: { label: "x", cents: 4_000 } } })))
        .amountCents
    ).toBe(4_000);
    // even-count month median feeding in
    expect(amount(suggestBudget(input({ history: { months: months(100, 300, 200, 400), avg90: null, yoyMonth: null } }))).amountCents).toBe(300);
  });

  it("net refunds (base <= 0) give none; unreadable history gives unavailable; no history at all says so", () => {
    const neg = suggestBudget(input({ history: { months: months(-500, -500, -500), avg90: null, yoyMonth: null } }));
    expect(neg.kind).toBe("none");
    expect("message" in neg && neg.message).toBe("No net spending on this line in the periods checked, so there is nothing to suggest.");
    const zero = suggestBudget(input({ history: { months: months(0, 0, 0), avg90: null, yoyMonth: null } }));
    expect(zero.kind).toBe("none");
    const un = suggestBudget(input({ history: null }));
    expect(un).toEqual({ kind: "unavailable", message: "Unavailable: transactions could not be read.", historyNote: null });
    const nothing = suggestBudget(input({ history: { months: [], avg90: null, yoyMonth: null }, historyStartLabel: null }));
    expect("message" in nothing && nothing.message).toBe("No tracked transactions yet.");
  });
});

describe("confidence", () => {
  const six = (c: number) => months(c, c, c, c, c, c);
  const h = (m: number, a: number, days = 90) => input({ history: { months: six(m), avg90: { monthlyCents: a, days }, yoyMonth: null } });

  it("exactly 25% spread is high, 26% medium, 51% low", () => {
    // base = (8750 + 11250) / 2 = 10000, spread 2500 = 25%
    expect(amount(suggestBudget(h(8_750, 11_250))).confidence).toBe("high");
    // base 10000, spread 2600 = 26%
    expect(amount(suggestBudget(h(8_700, 11_300))).confidence).toBe("medium");
    // base 10000, spread 5100 = 51%
    expect(amount(suggestBudget(h(7_450, 12_550))).confidence).toBe("low");
    // exactly 50% stays medium
    expect(amount(suggestBudget(h(7_500, 12_500))).confidence).toBe("medium");
  });

  it("high needs 6 months AND the full 90 days", () => {
    expect(amount(suggestBudget(h(10_000, 10_000, 89))).confidence).toBe("medium");
    expect(amount(suggestBudget(input({ history: { months: months(1e4, 1e4, 1e4, 1e4, 1e4), avg90: { monthlyCents: 1e4, days: 90 }, yoyMonth: null } }))).confidence).toBe("medium");
    expect(amount(suggestBudget(h(10_000, 10_000))).confidence).toBe("high");
  });

  it("one candidate is low", () => {
    expect(amount(suggestBudget(input({ history: { months: six(10_000), avg90: null, yoyMonth: null } }))).confidence).toBe("low");
  });
});

describe("notes", () => {
  it("weekly and biweekly lines get a per-cadence note (stored per month)", () => {
    // Round 3: no usual charge, so the 90-day per-cadence fallback; the note is derived from the rounded amount
    const hist = (perCadenceCents: number) => ({ months: months(20_000, 20_000, 20_000, 20_000, 20_000, 20_000), avg90: { monthlyCents: 20_000, days: 90, perCadenceCents }, yoyMonth: null });
    const w = amount(suggestBudget(input({ frequency: "weekly", history: hist(4_615) })));
    expect(w.amountCents).toBe(20_000); // divHalfUp(4615*52, 12) = 19,998 -> $200
    expect(w.weeklyNote).toBe("About $46.15 a week (budgets are stored per month)."); // 20000*12/52 = 4615.38
    const b = amount(suggestBudget(input({ frequency: "biweekly", history: hist(9_231) })));
    expect(b.amountCents).toBe(20_500); // divHalfUp(9231*26, 12) = 20,001 -> the next $5
    expect(b.weeklyNote).toBe("About $94.62 every two weeks (budgets are stored per month)."); // 20500*12/26 = 9461.54
    expect(amount(suggestBudget(input())).weeklyNote).toBeNull();
  });

  it("comparison: higher, lower, same, and the carried month", () => {
    expect(amount(suggestBudget(input({ currentResolvedCents: 15_000 }))).comparison).toBe("Current budget: $150.00. The suggestion is $50.00 higher.");
    expect(amount(suggestBudget(input({ currentResolvedCents: 25_000 }))).comparison).toBe("Current budget: $250.00. The suggestion is $50.00 lower.");
    expect(amount(suggestBudget(input())).comparison).toBe("Current budget: $200.00. That is the same as the current budget.");
    expect(amount(suggestBudget(input({ carriedFromLabel: "November 2026" }))).comparison).toBe(
      "Current budget: $200.00 (carried from November 2026). That is the same as the current budget."
    );
  });
});

describe("canApplySuggestion", () => {
  const line = { resolvedCents: 15_000, recurringLinked: false, hasChildren: false, rawCents: 15_000 };
  it("true only for history / set-aside figures that differ from the current budget", () => {
    expect(canApplySuggestion(suggestBudget(input()), line)).toBe(true);
    expect(canApplySuggestion(suggestBudget(input({ frequency: "annual", setAside: { requiredMonthlyCents: 999, totalDueCents: 11_988, cycleMonths: 12, nextDueLabel: "x" } })), line)).toBe(true);
    expect(canApplySuggestion(suggestBudget(input()), { ...line, resolvedCents: 20_000 })).toBe(false);
  });
  it("false for recurring, auto-sum, seasonal, none and unavailable", () => {
    expect(canApplySuggestion(suggestBudget(input({ recurring: { count: 1, monthlyCents: 1 } })), line)).toBe(false);
    expect(canApplySuggestion(suggestBudget(input({ hasChildren: true, rawCents: null })), line)).toBe(false);
    expect(canApplySuggestion(suggestBudget(input({ seasonal: { status: "estimate", monthCents: 5_000, confidence: "high", shortBasis: "b" } })), line)).toBe(false);
    expect(canApplySuggestion(suggestBudget(input({ history: { months: [], avg90: null, yoyMonth: null } })), line)).toBe(false);
    expect(canApplySuggestion(suggestBudget(input({ history: null })), line)).toBe(false);
    // a history figure on a recurring-linked or auto-sum line is never applied
    expect(canApplySuggestion(suggestBudget(input()), { ...line, recurringLinked: true })).toBe(false);
    expect(canApplySuggestion(suggestBudget(input()), { ...line, hasChildren: true, rawCents: null })).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Round 3 (owner correction 2026-12-11): the usual charge for weekly / biweekly lines; months before the first charge and
// a restart after 3+ empty months for the others. Case numbers follow 01-plan.md "Test expectations (Round 3)".

type History = NonNullable<SuggestionInput["history"]>;
const rep = (c: number, n: number) => Array.from({ length: n }, () => c);
const R3_PERIODS = ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"];
const R3_LABELS = ["June 2026", "July 2026", "August 2026", "September 2026", "October 2026", "November 2026"];
/** Jun..Nov 2026 */
const m6 = (...cents: number[]) => cents.map((c, i) => ({ period: R3_PERIODS[i] as string, label: R3_LABELS[i] as string, cents: c }));
const DOGGY_CHARGES = [...rep(7_764, 9), 15_527, 3_882];
const DOGGY_HISTORY: History = {
  months: m6(0, 0, 0, 15_528, 23_292, 42_701),
  avg90: { monthlyCents: 30_196, days: 90, perCadenceCents: 6_944 },
  yoyMonth: { label: "December 2025", cents: 0, period: "2025-12" },
  charges90: DOGGY_CHARGES,
};
function weekly(history: Partial<History>, over: Partial<SuggestionInput> = {}): SuggestionInput {
  return input({ frequency: "weekly", history: { months: [], avg90: null, yoyMonth: null, ...history }, ...over });
}
const doggy = (over: Partial<SuggestionInput> = {}) => weekly(DOGGY_HISTORY, { currentResolvedCents: 26_800, rawCents: 26_800, ...over });
/** The small-n usual-charge cases use 42 days, so 3 charges pass the cadence check (3 x 14 = 42). */
const small = (charges: number[], days = 42) => weekly({ charges90: charges, avg90: { monthlyCents: 30_000, days, perCadenceCents: 6_900 } });
const usesUsual = (s: Suggestion) => "basis" in s && (s.basis[0] ?? "").startsWith("Usual ");

describe("Round 3: weekly and biweekly lines use the usual charge", () => {
  it("1. the Doggy Daycare inputs: $336, high, 9 of 11", () => {
    const s = amount(suggestBudget(doggy()));
    expect(s.kind).toBe("history");
    expect(s.amountCents).toBe(33_600);
    expect(s.confidence).toBe("high");
    expect(s.headline).toBe("Your history suggests about $336 a month.");
    expect(s.basis).toEqual([
      "Usual weekly charge $77.64 (9 of 11 charges in the last 90 days) × 52 ÷ 12 = $336.44.",
      "The last 90 days averaged about $302 a month (some weeks were skipped or partial).",
      "Calendar-month figures are not used for a weekly line: a month holds 4 or 5 weekly charges.",
      "Rounded to the nearest whole dollar.",
    ]);
    expect(s.comparison).toBe("Current budget: $268.00. The suggestion is $68.00 higher.");
    expect(s.weeklyNote).toBe("The usual charge is $77.64 a week (budgets are stored per month).");
  });

  it("2. the mode is exact to the cent (no 1-cent tolerance)", () => {
    const s = amount(suggestBudget(small([...rep(7_764, 5), 7_765, 7_763])));
    expect(usesUsual(s)).toBe(true);
    expect(s.basis[0]).toContain("(5 of 7 charges");
    expect(s.confidence).toBe("medium"); // 71% < 75%
    expect(s.amountCents).toBe(divHalfUp(divHalfUp(7_764 * 52, 12), 100) * 100);
    expect(s.amountCents).toBe(33_600);
  });

  it("3. a strict majority is needed: 3 of 6 is not used, 3 of 5 is", () => {
    expect(usesUsual(suggestBudget(small([...rep(7_764, 3), 5_000, 6_000, 7_000])))).toBe(false);
    const s = amount(suggestBudget(small([...rep(7_764, 3), 5_000, 6_000])));
    expect(usesUsual(s)).toBe(true);
    expect(s.confidence).toBe("medium");
  });

  it("4. at least 3 matching charges", () => {
    expect(usesUsual(suggestBudget(small([7_764, 7_764, 5_000])))).toBe(false);
    const s = amount(suggestBudget(small(rep(7_764, 3))));
    expect(usesUsual(s)).toBe(true);
    expect(s.confidence).toBe("medium"); // k < 6
  });

  it("5. high needs a 75% share AND 6 matches", () => {
    expect(amount(suggestBudget(small([...rep(7_764, 6), 5_000, 6_000]))).confidence).toBe("high"); // 6 of 8
    expect(amount(suggestBudget(small([...rep(7_764, 6), 5_000, 6_000, 7_000]))).confidence).toBe("medium"); // 6 of 9
    expect(amount(suggestBudget(small(rep(7_764, 5)))).confidence).toBe("medium"); // 5 of 5
  });

  it("6. multiples do not match; the rule is the literal mode", () => {
    const a = amount(suggestBudget(small([...rep(7_764, 3), 15_528, 15_528])));
    expect(a.basis[0]).toContain("Usual weekly charge $77.64 (3 of 5 charges");
    const b = amount(suggestBudget(small([7_764, 7_764, ...rep(15_528, 3)])));
    expect(b.basis[0]).toContain("Usual weekly charge $155.28 (3 of 5 charges");
    expect(b.amountCents).toBe(divHalfUp(divHalfUp(15_528 * 52, 12), 100) * 100); // 67,288 -> 67,300
    expect(b.amountCents).toBe(67_300);
  });

  it("7. the cadence check: 3 charges in 90 days are too few for a weekly line", () => {
    const refused = amount(suggestBudget(weekly({ charges90: rep(28_502, 3), avg90: { monthlyCents: 28_502, days: 90, perCadenceCents: 6_578 } })));
    expect(usesUsual(refused)).toBe(false);
    expect(refused.basis[0]).toBe("The 3 charges in the last 90 days are fewer than a weekly line would have.");
    expect(refused.amountCents).toBe(roundUpSuggestion(divHalfUp(6_578 * 52, 12)));
    const used = amount(suggestBudget(weekly({ charges90: rep(28_502, 3), avg90: { monthlyCents: 28_502, days: 42, perCadenceCents: 6_578 } })));
    expect(usesUsual(used)).toBe(true);
  });

  it("8. biweekly: the usual charge x 26 / 12", () => {
    const s = amount(
      suggestBudget(input({ frequency: "biweekly", history: { months: [], avg90: { monthlyCents: 30_000, days: 90, perCadenceCents: 13_800 }, yoyMonth: null, charges90: rep(15_000, 4) } }))
    );
    expect(s.amountCents).toBe(32_500);
    expect(s.basis[0]).toBe("Usual two-week charge $150.00 (4 of 4 charges in the last 90 days) × 26 ÷ 12 = $325.00.");
    expect(s.basis).toContain("Calendar-month figures are not used for a biweekly line: a month holds 2 or 3 two-week charges.");
    expect(s.weeklyNote).toBe("The usual charge is $150.00 every two weeks (budgets are stored per month).");
  });

  it("9. half-up to the whole dollar, never the $5 step", () => {
    expect(amount(suggestBudget(small(rep(150, 3)))).amountCents).toBe(700); // exact 650
    expect(amount(suggestBudget(small(rep(7_765, 3)))).amountCents).toBe(33_600); // exact 33,648
    const big = amount(suggestBudget(small(rep(23_077, 3)))); // 100,000.33 -> exact 100,000
    expect(big.amountCents).toBe(100_000);
    expect(big.basis).toContain("Rounded to the nearest whole dollar.");
  });

  it("10. the 90-day comparison suffix", () => {
    const line = (monthlyCents: number, days = 90) =>
      amount(suggestBudget(weekly({ charges90: DOGGY_CHARGES, avg90: { monthlyCents, days, perCadenceCents: 6_944 } }))).basis[1];
    expect(line(30_196)).toBe("The last 90 days averaged about $302 a month (some weeks were skipped or partial).");
    expect(line(40_000)).toBe("The last 90 days averaged about $400 a month (some charges were larger than the usual one).");
    expect(line(33_600)).toBe("The last 90 days averaged about $336 a month."); // 44 cents from 33,644
    expect(line(30_196, 41)).toBe("The last 41 days averaged about $302 a month (some weeks were skipped or partial).");
    const bi = amount(
      suggestBudget(input({ frequency: "biweekly", history: { months: [], avg90: { monthlyCents: 20_000, days: 90 }, yoyMonth: null, charges90: rep(15_000, 4) } }))
    );
    expect(bi.basis[1]).toBe("The last 90 days averaged about $200 a month (some two-week periods were skipped or partial).");
  });

  it("11. short history with a usual charge: no 60-day gate on the usual path", () => {
    const s = amount(suggestBudget(weekly({ charges90: rep(7_764, 4), avg90: { monthlyCents: 30_000, days: 41, perCadenceCents: 6_900 } })));
    expect(usesUsual(s)).toBe(true);
    expect(s.basis[0]).toContain("(4 of 4 charges in the last 41 days)");
  });
});

describe("Round 3: weekly and biweekly fallback and none", () => {
  const fb = (charges: number[] | undefined, days = 90, perCadenceCents: number | null = 6_944) =>
    weekly({ ...(charges ? { charges90: charges } : {}), avg90: { monthlyCents: 30_196, days, ...(perCadenceCents === null ? {} : { perCadenceCents }) } });

  it("12. the reason lines and the per-week average x 52 / 12, rounded up", () => {
    const none = amount(suggestBudget(fb([])));
    expect(none.amountCents).toBe(30_500); // divHalfUp(6944*52, 12) = 30,091
    expect(none.confidence).toBe("medium");
    expect(none.basis).toEqual([
      "No charges in the last 90 days.",
      "Average of the last 90 days: $69.44 a week × 52 ÷ 12 = $300.91 a month.",
      "Calendar-month figures are not used for a weekly line: a month holds 4 or 5 weekly charges.",
      "Rounded up to the next $5.",
    ]);
    expect(none.weeklyNote).toBe("About $70.38 a week (budgets are stored per month)."); // 30500*12/52 = 7038.46
    expect(amount(suggestBudget(fb([7_764, 5_000, 6_000, 7_000]))).basis[0]).toBe("No single charge covers most of the 4 charges in the last 90 days.");
    expect(amount(suggestBudget(fb(undefined))).basis[0]).toBe("No charges in the last 90 days.");
  });

  it("13. by days: low at 70, none under 60 (with and without the history start)", () => {
    expect(amount(suggestBudget(fb([], 70))).confidence).toBe("low");
    const at59 = suggestBudget(fb([], 59));
    expect(at59).toEqual({
      kind: "none",
      message:
        "Not enough history yet: a suggestion for a weekly line needs at least 3 charges of the same amount, or 60 days of tracked transactions (tracked since Jan 1, 2026).",
      historyNote: null,
    });
    const noStart = suggestBudget({ ...fb([], 59), historyStartLabel: null });
    expect("message" in noStart && noStart.message).toBe("No tracked transactions yet.");
    const bi = suggestBudget({ ...fb([], 59), frequency: "biweekly" });
    expect("message" in bi && bi.message).toContain("a suggestion for a biweekly line needs");
  });

  it("14. a missing per-cadence average is none, not a crash", () => {
    expect(suggestBudget(fb([], 90, null)).kind).toBe("none");
    expect(suggestBudget(weekly({ charges90: [7_764] })).kind).toBe("none"); // no avg90 at all
  });

  it("15. weekly lines ignore the six months and the same month last year", () => {
    for (const h of [{ charges90: DOGGY_CHARGES, avg90: DOGGY_HISTORY.avg90 }, { charges90: [], avg90: DOGGY_HISTORY.avg90 }]) {
      const a = amount(suggestBudget(weekly({ ...h, months: m6(...rep(100_000, 6)), yoyMonth: { label: "December 2025", cents: 100_000, period: "2025-12" } })));
      const b = amount(suggestBudget(weekly({ ...h, months: [], yoyMonth: null })));
      expect(a.amountCents).toBe(b.amountCents);
      expect(a.confidence).toBe(b.confidence);
      expect(a.basis.join(" ")).toContain("Calendar-month figures are not used for a weekly line");
      expect(a.basis.join(" ")).not.toContain("Median");
      expect(a.basis.join(" ")).not.toContain("Same month last year");
    }
  });

  it("16. a fallback base <= 0 is the 'No net spending' none", () => {
    const s = suggestBudget(fb([], 90, -500));
    expect(s).toEqual({ kind: "none", message: "No net spending on this line in the periods checked, so there is nothing to suggest.", historyNote: null });
  });

  it("17. the seasonal fallback cap applies to a weekly line", () => {
    const s = amount(suggestBudget(doggy({ seasonal: { status: "none" } })));
    expect(s.amountCents).toBe(33_600);
    expect(s.confidence).toBe("low");
    expect(s.basis).toContain("No seasonal estimate is available for this line yet; seasonal bills vary by month, so treat this as a rough figure.");
  });

  it("18. recurring and auto-sum notes use the same branch and rounding", () => {
    const rec = suggestBudget(doggy({ recurring: { count: 1, monthlyCents: 26_800 } }));
    expect(rec.kind).toBe("recurring");
    expect("historyNote" in rec && rec.historyNote).toBe("Your history suggests about $336 a month.");
    const auto = suggestBudget(doggy({ hasChildren: true, rawCents: null }));
    expect(auto.kind).toBe("auto_sum");
    expect("historyNote" in auto && auto.historyNote).toBe("Your history suggests about $336 a month.");
  });

  it("19. canApplySuggestion: true against $268, false against $336", () => {
    const s = suggestBudget(doggy());
    const line = { resolvedCents: 26_800, recurringLinked: false, hasChildren: false, rawCents: 26_800 };
    expect(canApplySuggestion(s, line)).toBe(true);
    expect(canApplySuggestion(s, { ...line, resolvedCents: 33_600 })).toBe(false);
  });
});

describe("Round 3: monthly lines leave out months before the first charge and restart after a long gap", () => {
  const mh = (cents: number[], extra: Partial<History> = {}) => input({ history: { months: m6(...cents), avg90: null, yoyMonth: null, ...extra } });
  const OCT = { period: "2026-10", label: "October 2026" };

  it("20. months before the first charge are dropped", () => {
    const s = amount(suggestBudget(mh([0, 0, 0, 0, 5_000, 5_000], { firstCharge: OCT, avg90: { monthlyCents: 3_300, days: 90 } })));
    expect(s.basis).toContain("Months before October 2026 are left out: the line's first charge was in October 2026.");
    expect(s.basis).toContain("Monthly median left out: only 2 complete months since October 2026 (3 are used).");
    expect(s.amountCents).toBe(3_300); // the 90-day average alone
  });

  it("21. the first-charge month stays", () => {
    const s = amount(suggestBudget(mh([0, 0, 0, 4_000, 5_000, 6_000], { firstCharge: { period: "2026-09", label: "September 2026" } })));
    expect(s.basis[0]).toBe("Months before September 2026 are left out: the line's first charge was in September 2026.");
    expect(s.basis[1]).toBe("Median of the last 3 complete months: $50.00");
    expect(s.amountCents).toBe(5_000);
  });

  it("22. a null or omitted first charge drops nothing", () => {
    const base = input({ history: { months: months(100, 300, 200, 400), avg90: null, yoyMonth: null } });
    const withNull = input({ history: { months: months(100, 300, 200, 400), avg90: null, yoyMonth: null, firstCharge: null } });
    expect(suggestBudget(withNull)).toEqual(suggestBudget(base));
    expect(amount(suggestBudget(withNull)).amountCents).toBe(300);
    // true zeros stay zeros
    expect(suggestBudget(mh([0, 0, 0], { firstCharge: null })).kind).toBe("none");
  });

  it("23. a run of 3 empty months before later charges restarts the series", () => {
    const a = amount(suggestBudget(mh([28_502, 0, 0, 0, 30_000, 31_000], { firstCharge: { period: "2026-05", label: "May 2026" }, avg90: { monthlyCents: 30_500, days: 90 } })));
    expect(a.basis).toContain("Months before October 2026 are left out: no charges in the 3 months before the charges started again.");
    expect(a.basis).toContain("Monthly median left out: only 2 complete months since October 2026 (3 are used).");
    expect(a.basis.join(" ")).not.toContain("first charge");
    const doggyMonthly = amount(suggestBudget(mh([0, 0, 0, 15_528, 23_292, 42_701])));
    expect(doggyMonthly.basis).toContain("Months before September 2026 are left out: no charges in the 3 months before the charges started again.");
    expect(doggyMonthly.basis).toContain("Median of the last 3 complete months: $232.92");
    expect(doggyMonthly.amountCents).toBe(roundUpSuggestion(23_292));
  });

  it("24. no restart for a run of 2", () => {
    const s = amount(suggestBudget(mh([10_000, 0, 0, 10_000, 10_000, 10_000])));
    expect(s.basis[0]).toBe("Median of the last 6 complete months: $100.00");
  });

  it("25. no restart for a trailing run", () => {
    const s = amount(suggestBudget(mh([10_000, 10_000, 10_000, 0, 0, 0])));
    expect(s.basis[0]).toBe("Median of the last 6 complete months: $50.00");
  });

  it("26. the latest run wins; the honest result can be none", () => {
    const s = suggestBudget(mh([0, 0, 0, 9_000, 0, 0]));
    expect(s).toEqual({ kind: "none", message: "No net spending on this line in the periods checked, so there is nothing to suggest.", historyNote: null });
    const withAvg = amount(suggestBudget(mh([0, 0, 0, 9_000, 0, 0], { avg90: { monthlyCents: 3_000, days: 90 } })));
    expect(withAvg.basis).toContain("Months before September 2026 are left out: no charges in the 3 months before the charges started again.");
    expect(withAvg.basis).toContain("Median of the last 3 complete months: $0.00");
  });

  it("27. a refund-only month counts as empty", () => {
    const s = amount(suggestBudget(mh([-500, 0, 0, 8_000, 8_000, 8_000])));
    expect(s.basis).toContain("Months before September 2026 are left out: no charges in the 3 months before the charges started again.");
    expect(s.amountCents).toBe(8_000);
  });

  it("28. the same month last year before the first charge is left out", () => {
    const yoy = { period: "2025-12", label: "December 2025", cents: 0 };
    const out = amount(suggestBudget(mh(rep(5_000, 6), { yoyMonth: yoy, firstCharge: { period: "2026-03", label: "March 2026" } })));
    expect(out.basis).toContain("Same month last year (December 2025) left out: before the line's first charge.");
    expect(out.amountCents).toBe(5_000);
    const used = amount(suggestBudget(mh(rep(5_000, 6), { yoyMonth: yoy, firstCharge: { period: "2025-09", label: "September 2025" } })));
    expect(used.basis).toContain("Same month last year (December 2025): $0.00");
    expect(used.amountCents).toBe(2_500);
  });
});

describe("wording", () => {
  const ADVICE = /\b(should|recommend|advise|must|need to)\b/i;
  const inputs: SuggestionInput[] = [
    // Round 3 (case 29)
    doggy(),
    input({ frequency: "biweekly", history: { months: [], avg90: { monthlyCents: 30_000, days: 90 }, yoyMonth: null, charges90: rep(15_000, 4) } }),
    weekly({ charges90: [7_764, 5_000, 6_000, 7_000], avg90: { monthlyCents: 30_196, days: 90, perCadenceCents: 6_944 } }),
    weekly({ charges90: rep(28_502, 3), avg90: { monthlyCents: 28_502, days: 90, perCadenceCents: 6_578 } }),
    weekly({ charges90: [], avg90: { monthlyCents: 30_196, days: 59, perCadenceCents: 6_944 } }),
    input({ history: { months: m6(0, 0, 0, 0, 5_000, 5_000), avg90: { monthlyCents: 3_300, days: 90 }, yoyMonth: { period: "2025-12", label: "December 2025", cents: 0 }, firstCharge: { period: "2026-10", label: "October 2026" } } }),
    input({ history: { months: m6(28_502, 0, 0, 0, 30_000, 31_000), avg90: null, yoyMonth: null } }),
    input({ history: { months: m6(0, 0, 0, 0, 0, 0), avg90: { monthlyCents: 1_000, days: 90 }, yoyMonth: null, firstCharge: { period: "2026-12", label: "December 2026" } } }),
    input(),
    input({ recurring: { count: 3, monthlyCents: 12_345 } }),
    input({ hasChildren: true, rawCents: null }),
    input({ frequency: "annual", setAside: { requiredMonthlyCents: 5_000, totalDueCents: 60_000, cycleMonths: 12, nextDueLabel: "Jun 1, 2027" } }),
    input({ frequency: "semiannual", lumpSumMissingSchedule: true }),
    input({ seasonal: { status: "estimate", monthCents: 9_000, confidence: "low", shortBasis: "Estimated from payments." } }),
    input({ seasonal: { status: "failed" } }),
    input({ frequency: "weekly", carriedFromLabel: "October 2026", currentResolvedCents: 1 }),
    input({ history: null }),
    input({ history: { months: [], avg90: null, yoyMonth: null } }),
    input({ history: { months: [], avg90: { monthlyCents: 10, days: 3 }, yoyMonth: null } }),
    input({ history: { months: months(-1, -1, -1), avg90: null, yoyMonth: null } }),
  ];
  it("no output string gives advice", () => {
    for (const i of inputs) for (const str of suggestionStrings(suggestBudget(i))) expect(str, str).not.toMatch(ADVICE);
  });
});
