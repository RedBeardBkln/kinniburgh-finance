// Tester, Round 3 of budget-line-drilldown (owner correction 2026-12-11): each test kills a mutant of the new
// weekly / biweekly usual-charge rule or the first-charge / restart rules that survived the Coder's tests.
import { describe, expect, it } from "vitest";
import { type SpendLineInput, type SpendTx } from "@/lib/month-spend";
import { divHalfUp, roundUpSuggestion, suggestBudget, type Suggestion, type SuggestionInput } from "@/lib/budget-suggestion";
import { buildBudgetLineDetail, type DetailAssemblyInput, type DetailTag } from "@/lib/budget-line-detail";
import { D, TAGS, resetSeq, tid, tx } from "./month-spend-fixtures";

type History = NonNullable<SuggestionInput["history"]>;
const rep = (v: number, n: number) => Array.from({ length: n }, () => v);
const LABELS = ["June 2026", "July 2026", "August 2026", "September 2026", "October 2026", "November 2026"];
const m6 = (...cents: number[]) => cents.map((c, i) => ({ period: `2026-${String(i + 6).padStart(2, "0")}`, label: LABELS[i] as string, cents: c }));

function input(frequency: string, history: Partial<History>): SuggestionInput {
  return {
    periodLabel: "December 2026",
    frequency,
    currentResolvedCents: 26_800,
    rawCents: 26_800,
    hasChildren: false,
    carriedFromLabel: null,
    recurring: null,
    setAside: null,
    lumpSumMissingSchedule: false,
    seasonal: null,
    history: { months: [], avg90: null, yoyMonth: null, ...history },
    historyStartLabel: "May 8, 2025",
  };
}
function amount(s: Suggestion) {
  if (!("amountCents" in s)) throw new Error(`expected an amount, got ${s.kind}`);
  return s;
}
const avg = (days: number, perCadenceCents = 6_900, monthlyCents = 30_000) => ({ monthlyCents, days, perCadenceCents });
const usesUsual = (s: Suggestion) => "basis" in s && (s.basis[0] ?? "").startsWith("Usual ");

describe("tester r3: the cadence check boundaries", () => {
  it("weekly: 3 charges over 43 days are refused (3 x 14 = 42 < 43); 42 days pass", () => {
    expect(usesUsual(suggestBudget(input("weekly", { charges90: rep(7_764, 3), avg90: avg(42) })))).toBe(true);
    const s = suggestBudget(input("weekly", { charges90: rep(7_764, 3), avg90: avg(43) }));
    expect(s.kind).toBe("none"); // under 60 days and no usual charge
  });

  it("biweekly: 4 charges over 113 days are refused (4 x 28 = 112 < 113); 112 days pass", () => {
    expect(usesUsual(suggestBudget(input("biweekly", { charges90: rep(15_000, 4), avg90: avg(112, 15_000) })))).toBe(true);
    const s = amount(suggestBudget(input("biweekly", { charges90: rep(15_000, 4), avg90: avg(113, 15_000) })));
    expect(s.basis[0]).toBe("The 4 charges in the last 113 days are fewer than a biweekly line would have.");
  });

  it("the check counts ALL charges (n), not the matching ones (k): 4 of 7 over 90 days is used", () => {
    const s = amount(suggestBudget(input("weekly", { charges90: [...rep(7_764, 4), 5_000, 6_000, 7_000], avg90: avg(90) })));
    expect(s.basis[0]).toBe("Usual weekly charge $77.64 (4 of 7 charges in the last 90 days) × 52 ÷ 12 = $336.44.");
    expect(s.confidence).toBe("medium");
  });
});

describe("tester r3: the mode and the high-confidence share", () => {
  it("7 of 10 (70%) is medium, not high: the share must be at least 75%", () => {
    const s = amount(suggestBudget(input("weekly", { charges90: [...rep(7_764, 7), 5_000, 6_000, 7_000], avg90: avg(90) })));
    expect(s.basis[0]).toBe("Usual weekly charge $77.64 (7 of 10 charges in the last 90 days) × 52 ÷ 12 = $336.44.");
    expect(s.confidence).toBe("medium");
  });

  it("zero and negative entries are not charges (defensive filter): 3 of 3, not 3 of 5", () => {
    const s = amount(suggestBudget(input("weekly", { charges90: [...rep(7_764, 3), -7_764, 0], avg90: avg(42) })));
    expect(s.basis[0]).toBe("Usual weekly charge $77.64 (3 of 3 charges in the last 42 days) × 52 ÷ 12 = $336.44.");
  });
});

describe("tester r3: integer-cent half-up math", () => {
  it("exact = u x 52 / 12 is half-up, not truncated ($77.66 -> $336.53, not $336.52)", () => {
    // 7766 x 52 = 403,832; / 12 = 33,652.67 -> 33,653
    const s = amount(suggestBudget(input("weekly", { charges90: rep(7_766, 3), avg90: avg(42) })));
    expect(s.basis[0]).toBe("Usual weekly charge $77.66 (3 of 3 charges in the last 42 days) × 52 ÷ 12 = $336.53.");
    expect(s.amountCents).toBe(33_700);
  });

  it("biweekly exact = u x 26 / 12 half-up: $100.01 -> $216.69 (26,002.6 / 12 = 216.688), amount $217", () => {
    const s = amount(suggestBudget(input("biweekly", { charges90: rep(10_001, 4), avg90: avg(90, 10_001) })));
    expect(s.basis[0]).toBe("Usual two-week charge $100.01 (4 of 4 charges in the last 90 days) × 26 ÷ 12 = $216.69.");
    expect(s.amountCents).toBe(21_700);
  });

  it("a usual charge under ~12 cents is never a $0 figure: rounded UP to $1 with its own rounding line", () => {
    // 11 x 52 / 12 = 47.67 -> 48 cents; half-up to the dollar would be $0
    const s = amount(suggestBudget(input("weekly", { charges90: rep(11, 3), avg90: avg(42) })));
    expect(s.amountCents).toBe(100);
    expect(s.basis).toContain("Rounded up to a whole dollar.");
    expect(s.basis).not.toContain("Rounded to the nearest whole dollar.");
  });

  it("oracle grid: amount = half-up(half-up(u x occ / 12) / 100) x 100 for many u (BigInt oracle)", () => {
    const hu = (n: bigint, d: bigint) => (n * BigInt(2) + d) / (BigInt(2) * d); // n >= 0
    for (const [freq, occ] of [["weekly", 52], ["biweekly", 26]] as const) {
      for (let u = 1_200; u <= 40_000; u += 37) {
        const exact = hu(BigInt(u) * BigInt(occ), BigInt(12));
        const expected = Number(hu(exact, BigInt(100)) * BigInt(100));
        const s = amount(suggestBudget(input(freq, { charges90: rep(u, 6), avg90: avg(42, u) })));
        expect(s.amountCents, `${freq} u=${u}`).toBe(expected);
        expect(divHalfUp(u * occ, 12)).toBe(Number(exact));
      }
    }
  });
});

describe("tester r3: the 90-day comparison suffix boundaries (exact $336.44)", () => {
  const DOG = [...rep(7_764, 9), 15_527, 3_882];
  const line90 = (monthlyCents: number) =>
    amount(suggestBudget(input("weekly", { charges90: DOG, avg90: { monthlyCents, days: 90, perCadenceCents: 6_944 } }))).basis[1];
  it("exactly $1.00 lower is 'skipped or partial'; 99 cents lower is no suffix", () => {
    expect(line90(33_544)).toBe("The last 90 days averaged about $335 a month (some weeks were skipped or partial).");
    expect(line90(33_545)).toBe("The last 90 days averaged about $335 a month.");
  });
  it("exactly $1.00 higher is 'larger than the usual one'; 99 cents higher is no suffix", () => {
    expect(line90(33_744)).toBe("The last 90 days averaged about $337 a month (some charges were larger than the usual one).");
    expect(line90(33_743)).toBe("The last 90 days averaged about $337 a month.");
  });
});

describe("tester r3: the weekly fallback boundaries", () => {
  it("89 days is low, 90 is medium; 60 days still gives a (low) figure", () => {
    const fb = (days: number) => amount(suggestBudget(input("weekly", { charges90: [], avg90: avg(days, 6_944) })));
    expect(fb(89).confidence).toBe("low");
    expect(fb(90).confidence).toBe("medium");
    const at60 = fb(60);
    expect(at60.confidence).toBe("low");
    expect(at60.amountCents).toBe(roundUpSuggestion(divHalfUp(6_944 * 52, 12)));
  });
});

describe("tester r3: restart and first-charge wording", () => {
  it("the restart note names the real run length (4 and 5 months)", () => {
    const four = amount(suggestBudget(input("monthly", { months: m6(0, 0, 0, 0, 5_000, 6_000), avg90: avg(90, 5_000, 5_000) })));
    expect(four.basis).toContain("Months before October 2026 are left out: no charges in the 4 months before the charges started again.");
    const five = amount(suggestBudget(input("monthly", { months: m6(0, 0, 0, 0, 0, 6_000), avg90: avg(90, 5_000, 5_000) })));
    expect(five.basis).toContain("Months before November 2026 are left out: no charges in the 5 months before the charges started again.");
  });

  it("the same month last year IN the first-charge month is used (only strictly earlier months are left out)", () => {
    const s = amount(
      suggestBudget(
        input("monthly", {
          months: m6(5_000, 5_000, 5_000, 5_000, 5_000, 5_000),
          avg90: avg(90, 5_000, 5_000),
          yoyMonth: { label: "December 2025", cents: 4_000, period: "2025-12" },
          firstCharge: { period: "2025-12", label: "December 2025" },
        })
      )
    );
    expect(s.basis).toContain("Same month last year (December 2025): $40.00");
    expect(s.basis.join(" ")).not.toContain("left out: before the line's first charge");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Assembly (buildBudgetLineDetail)

const DTAGS: DetailTag[] = TAGS.map((t) => ({ ...t, shortName: t.name.split(" / ").pop()! }));
const GROC = "Food & Drink / Groceries";
const grocLine = (): SpendLineInput => ({ id: "L-groc", tagId: tid(GROC), accountId: "acc-checking", resolved: D("300"), explicit: D("300"), rollover: D(0) });
function base(frequency: string, txs: SpendTx[]): DetailAssemblyInput {
  return {
    today: "2026-12-11",
    period: "2026-12",
    line: {
      lineId: "L-groc",
      entityId: "ent-personal",
      tagId: tid(GROC),
      accountName: "Checking",
      entityName: "Personal",
      isAllEntities: false,
      frequency,
      resolvedCents: 30_000,
      rawCents: 30_000,
      recurring: null,
      carriedFrom: null,
      carriedNote: null,
    },
    lines: [grocLine()],
    tags: DTAGS,
    nicknameById: new Map(),
    txs,
    history: { start: "2025-01-01", accountFirstDay: new Map([["acc-checking", "2025-01-01"]]) },
    seasonal: null,
    setAside: null,
    lumpSumMissingSchedule: false,
  };
}
const g = (amt: string, day: string, pending = false) => tx({ amount: amt, tags: [GROC], day, pending });
const sugg = (d: ReturnType<typeof buildBudgetLineDetail>) => (d.suggestion.status === "ok" ? d.suggestion.data : null);

describe("tester r3: assembly", () => {
  it("a PENDING first charge still sets the first charge (it proves the line exists)", () => {
    resetSeq(9_000);
    const d = buildBudgetLineDetail(base("monthly", [g("-50.00", "2026-12-10", true)]));
    const s = sugg(d);
    if (!s || !("amountCents" in s)) throw new Error(`expected an amount, got ${s?.kind}`);
    expect(s.basis).toContain("Months before December 2026 are left out: the line's first charge was in December 2026.");
    expect(s.basis).toContain("Same month last year (December 2025) left out: before the line's first charge.");
    // the only candidate is the 90-day average (5,000 x 30.4375 / 90 = 1,691) -> $17
    expect(s.amountCents).toBe(1_700);
  });

  it("the same month last year before the first charge is left out end to end (the loader passes its period)", () => {
    resetSeq(9_100);
    const rows = ["2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"].map((p) => g("-50.00", `${p}-05`));
    const s = sugg(buildBudgetLineDetail(base("monthly", rows)));
    if (!s || !("basis" in s)) throw new Error("expected an amount");
    expect(s.basis).toContain("Same month last year (December 2025) left out: before the line's first charge.");
  });

  it("a weekly line with no usual charge gets the per-week fallback end to end (the loader passes perCadenceCents)", () => {
    resetSeq(9_200);
    const days = ["2026-09-14", "2026-09-21", "2026-09-28", "2026-10-05", "2026-10-12", "2026-10-19", "2026-10-26", "2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07"];
    const rows = days.map((d, i) => g(`-${10 + i}.00`, d));
    const d = buildBudgetLineDetail(base("weekly", rows));
    const s = sugg(d);
    if (!s || !("amountCents" in s)) throw new Error(`expected an amount, got ${s?.kind}`);
    expect(s.basis[0]).toBe("No single charge covers most of the 13 charges in the last 90 days.");
    if (d.average.status !== "ok" || "none" in d.average.data) throw new Error("no average");
    const per = d.average.data.perCadenceCents;
    expect(s.amountCents).toBe(roundUpSuggestion(divHalfUp(per * 52, 12)));
    expect(s.confidence).toBe("medium");
  });
});
