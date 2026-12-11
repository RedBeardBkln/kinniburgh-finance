// Tester additions for the /budgets line detail (budget-line-detail): rounding-mode distinguishers, the $0 lump-sum and
// net-refund edges, the All Entities equivalence through the whole payload, and "never $0" for year over year.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Decimal } from "@prisma/client/runtime/library";
import { buildMonthSpend, type SpendLineInput } from "@/lib/month-spend";
import { toCents } from "@/lib/dashboard-drill-build";
import { averagePerCadence, buildBudgetLineDetail, computeWindows, type DetailAssemblyInput, type DetailTag } from "@/lib/budget-line-detail";
import { suggestBudget, canApplySuggestion, roundUpSuggestion, type SuggestionInput } from "@/lib/budget-suggestion";
import { D, TAGS, resetSeq, tid, tx } from "./month-spend-fixtures";

const m = vi.hoisted(() => ({
  rows: [] as unknown[],
  txFindMany: vi.fn(),
}));
vi.mock("@/lib/entity", () => ({ getEntityBySlug: async () => ({ id: "ent-p", name: "Personal", slug: "personal", navLabel: "Personal", type: "personal" }) }));
vi.mock("@/lib/budget-carry-forward-build", () => ({
  loadEffectiveBudgetRows: async () => m.rows,
  loadFirstEditContextSafe: async () => null,
}));
vi.mock("@/lib/own-account-masks-build", () => ({ loadOwnAccountByMask: async () => new Map() }));
vi.mock("@/lib/seasonal-energy-build", () => ({ loadSeasonalPlansSafe: async () => ({ plans: [], failed: false }) }));
vi.mock("@/lib/db", () => ({
  db: {
    tag: { findMany: async () => [{ id: "t-ins", name: "Insurance", shortName: "Insurance", parentId: null }] },
    recurringExpense: { findMany: async () => [] },
    account: { findMany: async () => [{ id: "acc-1", nickname: "Checking" }] },
    transaction: {
      findMany: (...a: unknown[]) => m.txFindMany(...a),
      findFirst: async () => ({ postedAt: new Date("2026-01-01T00:00:00.000Z") }),
    },
  },
}));
import { loadBudgetLineDetailData } from "@/lib/budget-line-detail-build";

const DTAGS: DetailTag[] = TAGS.map((t) => ({ ...t, shortName: t.name.split(" / ").pop()! }));

// ---------------------------------------------------------------------------------------------------------------------
describe("averages: half-up, not half-even (an exact .5 over an EVEN integer part)", () => {
  it("weekly 2.5 cents -> 3, monthly 730.5 -> 731", () => {
    expect(averagePerCadence(5, 14, "weekly").perCadenceCents).toBe(3); // 5*7/14 = 2.5
    expect(averagePerCadence(5, 7, "biweekly").perCadenceCents).toBe(10); // 5*14/7 = 10 exact
    expect(averagePerCadence(5, 28, "biweekly").perCadenceCents).toBe(3); // 5*14/28 = 2.5
    expect(averagePerCadence(48, 2, "monthly").monthlyCents).toBe(731); // 48*30.4375/2 = 730.5
    expect(averagePerCadence(-48, 2, "monthly").monthlyCents).toBe(-731);
  });
  it("matches an independent BigInt oracle over a grid", () => {
    // monthly = T*304375/(10000*D), half away from zero
    const oracle = (num: bigint, den: bigint) => {
      const neg = num < BigInt(0);
      const a = neg ? -num : num;
      const q = a / den;
      const r = a - q * den;
      const v = r * BigInt(2) >= den ? q + BigInt(1) : q;
      return Number(neg ? -v : v);
    };
    for (let T = -2000; T <= 2000; T += 37) {
      for (const Dd of [1, 2, 7, 13, 41, 60, 89, 90]) {
        const a = averagePerCadence(T, Dd, "weekly");
        expect(a.monthlyCents + 0, `${T}/${Dd}`).toBe(oracle(BigInt(T) * BigInt(304375), BigInt(10000) * BigInt(Dd)) || 0);
        expect(a.perCadenceCents + 0, `${T}/${Dd} w`).toBe(oracle(BigInt(T) * BigInt(7), BigInt(Dd)) || 0);
        expect(averagePerCadence(T, Dd, "biweekly").perCadenceCents + 0).toBe(oracle(BigInt(T) * BigInt(14), BigInt(Dd)) || 0);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
function sInput(over: Partial<SuggestionInput> = {}): SuggestionInput {
  return {
    periodLabel: "December 2026",
    frequency: "monthly",
    currentResolvedCents: 10_000,
    rawCents: 10_000,
    hasChildren: false,
    carriedFromLabel: null,
    recurring: null,
    setAside: null,
    lumpSumMissingSchedule: false,
    seasonal: null,
    history: { months: [], avg90: null, yoyMonth: null },
    historyStartLabel: "Jan 1, 2026",
    ...over,
  };
}

describe("suggestion edges: net refund, exact zero, seasonal $0", () => {
  it("a base of exactly $0 is 'none', never a $0 suggestion", () => {
    const s = suggestBudget(sInput({ history: { months: [{ period: "a", label: "a", cents: -500 }, { period: "b", label: "b", cents: 0 }, { period: "c", label: "c", cents: 700 }], avg90: null, yoyMonth: null } }));
    expect(s.kind).toBe("none");
    expect(JSON.stringify(s)).not.toContain("$0");
  });
  it("a net refund history is 'none'", () => {
    const s = suggestBudget(sInput({ history: { months: [], avg90: { monthlyCents: -169, days: 90 }, yoyMonth: null } }));
    expect(s.kind).toBe("none");
  });
  it("a seasonal estimate of $0 falls back to history with the low cap", () => {
    const s = suggestBudget(
      sInput({
        seasonal: { status: "estimate", monthCents: 0, confidence: "high", shortBasis: "x" },
        history: { months: [1, 2, 3, 4, 5, 6].map((i) => ({ period: `p${i}`, label: `p${i}`, cents: 5_000 })), avg90: { monthlyCents: 5_000, days: 90 }, yoyMonth: null },
      })
    );
    expect(s.kind).toBe("history");
    expect("confidence" in s && s.confidence).toBe("low");
  });
  it("roundUpSuggestion never returns 0 for a positive base", () => {
    for (const c of [1, 50, 99, 100, 101, 9_999, 10_000, 10_001]) expect(roundUpSuggestion(c)).toBeGreaterThan(0);
  });
  it("canApplySuggestion refuses an amount equal to the current budget after rounding", () => {
    const s = suggestBudget(sInput({ history: { months: [], avg90: { monthlyCents: 9_950, days: 90 }, yoyMonth: null } }));
    expect(s.kind).toBe("history");
    expect(canApplySuggestion(s, { resolvedCents: 10_000, recurringLinked: false, hasChildren: false, rawCents: 10_000 })).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the loader: a $0 or missing lump-sum amount due gives no set-aside", () => {
  function insRow(annualAmountDue: Decimal | null) {
    return {
      id: "b-ins",
      entityId: "ent-p",
      tagId: "t-ins",
      accountId: "acc-1",
      period: "2026-12",
      budgeted: new Decimal("90"),
      additionalAmountCents: new Decimal(0),
      payDay: 15,
      frequency: "annual",
      payDayOfWeek: null,
      biweeklyAnchorDate: null,
      payMonth: 6,
      annualAmountDue,
      rolloverEnabled: false,
      rolloverAmount: null,
      tag: { id: "t-ins", name: "Insurance", shortName: "Insurance", parentId: null },
      entity: { id: "ent-p", name: "Personal", slug: "personal" },
      account: { nickname: "Checking", entity: { name: "Personal" } },
      source: "own",
      carriedFrom: null,
      variable: false,
    };
  }
  beforeEach(() => {
    m.txFindMany.mockReset();
    m.txFindMany.mockResolvedValue([]);
  });
  for (const due of [new Decimal(0), null, new Decimal("-5")]) {
    it(`annualAmountDue ${due === null ? "null" : due.toString()}`, async () => {
      m.rows = [insRow(due)];
      const r = await loadBudgetLineDetailData({ bucket: "personal", locator: { entityId: "ent-p", tagId: "t-ins", period: "2026-12" }, now: new Date("2026-12-11T17:00:00Z") });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const s = r.detail.suggestion.status === "ok" ? r.detail.suggestion.data : null;
      expect(s?.kind).toBe("none");
      expect(JSON.stringify(r.detail.suggestion)).not.toMatch(/\$0(\.00)?\b/);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
describe("All Entities: the payload's Spent equals the page model over the FULL month (all entities, all tags)", () => {
  it("parent with nested line, other-entity rows, transfer / card-payment / refund / pending noise", () => {
    resetSeq(900);
    const parent = tid("Food & Drink");
    const lines: SpendLineInput[] = [
      { id: "L-food", tagId: parent, accountId: "acc-checking", resolved: D(500), explicit: D(500), rollover: D(0) },
      { id: "L-groc", tagId: tid("Food & Drink / Groceries"), accountId: "acc-checking", resolved: D(300), explicit: D(300), rollover: D(0) },
      { id: "L-bank", tagId: tid("Bank Fees"), accountId: "acc-checking", resolved: D(10), explicit: D(10), rollover: D(0) },
    ];
    const month = [
      tx({ amount: "-40.00", tags: ["Food & Drink / Groceries"], day: "2026-11-03" }),
      tx({ amount: "-25.00", tags: ["Food & Drink / Restaurants"], day: "2026-11-04", entityId: "ent-svpm", entityName: "Sudden Valley" }),
      tx({ amount: "12.00", tags: ["Food & Drink / Restaurants"], day: "2026-11-05" }), // refund
      tx({ amount: "-9.99", tags: ["Food & Drink"], day: "2026-11-06", pending: true }),
      tx({ amount: "-100.00", tags: ["Food & Drink", "Transfer Out"], day: "2026-11-07" }),
      tx({ amount: "-50.00", tags: ["Food & Drink / Groceries"], day: "2026-11-08", transferPairId: "pair-1" }),
      tx({ amount: "-30.00", tags: ["Food & Drink / Groceries", "Bank Fees"], day: "2026-11-09" }),
      tx({ amount: "-7.00", tags: ["Bank Fees"], day: "2026-11-10" }),
      tx({ amount: "-70.00", tags: ["Credit Cards / Credit card payment", "Food & Drink"], day: "2026-11-11" }),
    ];
    const full = buildMonthSpend(month, TAGS, lines);
    const subtreeOnly = month.filter((t) => t.tagIds.some((id) => id.startsWith("t:Food & Drink")));
    const input: DetailAssemblyInput = {
      today: "2026-12-11",
      period: "2026-11",
      line: {
        lineId: "L-food",
        entityId: "ent-personal",
        tagId: parent,
        accountName: "Checking",
        entityName: "Personal",
        isAllEntities: true,
        frequency: "monthly",
        resolvedCents: 50_000,
        rawCents: 50_000,
        recurring: null,
        carriedFrom: null,
        carriedNote: null,
      },
      lines,
      tags: DTAGS,
      nicknameById: new Map(),
      txs: subtreeOnly,
      history: { start: "2026-01-01" },
      seasonal: null,
      setAside: null,
      lumpSumMissingSchedule: false,
    };
    const d = buildBudgetLineDetail(input);
    expect(d.transactions.status).toBe("ok");
    if (d.transactions.status !== "ok") return;
    const t = d.transactions.data;
    expect(t.totalCents).toBe(toCents(full.lines.find((l) => l.id === "L-food")!.rolledSpend));
    expect(t.rowsSumCents).toBe(t.totalCents);
    expect(t.reconciles).toBe(true);
    expect(t.otherEntityNote).toContain("Sudden Valley");
    // nested group = Groceries own spend
    expect(t.groups.map((g) => g.lineId)).toEqual(["L-food", "L-groc"]);
    expect(t.groups[1]!.subtotalCents).toBe(toCents(full.lines.find((l) => l.id === "L-groc")!.ownSpend));
    // history (line's entity only) excludes the Sudden Valley restaurant row: Nov full month
    const nov = d.monthsChecked.find((x) => x.label === "November 2026");
    const personalOnly = buildMonthSpend(month.filter((x) => x.entityId === "ent-personal"), TAGS, lines);
    expect(nov?.cents).toBe(toCents(personalOnly.lines.find((l) => l.id === "L-food")!.rolledSpend));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("year over year never shows a $0 for an untracked prior period", () => {
  it("history starting mid-month: not_yet until 12 months after the first FULL month", () => {
    const w = computeWindows({ today: "2027-03-20", period: "2027-03", historyStart: "2026-03-04" });
    expect(w.yoy).toEqual({ kind: "not_yet", availableFrom: "April 2027" });
    expect(w.yoyFullPrior).toBeNull();
    const w2 = computeWindows({ today: "2027-04-02", period: "2027-04", historyStart: "2026-03-04" });
    expect(w2.yoy.kind).toBe("available");
  });
  it("the payload has no dollar figure in the YoY section when not tracked, and no average when no history", () => {
    resetSeq(950);
    const d = buildBudgetLineDetail({
      today: "2026-12-11",
      period: "2026-12",
      line: {
        lineId: "L",
        entityId: "ent-personal",
        tagId: tid("Bank Fees"),
        accountName: "Checking",
        entityName: "Personal",
        isAllEntities: false,
        frequency: "weekly",
        resolvedCents: 1_000,
        rawCents: 1_000,
        recurring: null,
        carriedFrom: null,
        carriedNote: null,
      },
      lines: [{ id: "L", tagId: tid("Bank Fees"), accountId: "acc-checking", resolved: D(10), explicit: D(10), rollover: D(0) }],
      tags: DTAGS,
      nicknameById: new Map(),
      txs: [],
      history: { start: null },
      seasonal: null,
      setAside: null,
      lumpSumMissingSchedule: false,
    });
    expect(JSON.stringify(d.yearOverYear)).not.toMatch(/\$|Cents/);
    expect(d.average.status === "ok" && "none" in d.average.data).toBe(true);
    expect(d.suggestion.status === "ok" && d.suggestion.data.kind).toBe("none");
    expect(d.monthsChecked.every((x) => x.cents === null)).toBe(true);
  });
});
