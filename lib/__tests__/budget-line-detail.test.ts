import { describe, expect, it } from "vitest";
import { buildMonthSpend, type SpendLineInput, type SpendTx } from "@/lib/month-spend";
import { toCents } from "@/lib/dashboard-drill-build";
import { canApplySuggestion, roundUpSuggestion } from "@/lib/budget-suggestion";
import {
  addDays,
  averagePerCadence,
  buildBudgetLineDetail,
  buildTransactionsSection,
  computeWindows,
  lineChargesIn,
  lineSpendIn,
  minusOneYear,
  readRange,
  subtreeTagIds,
  yoyChange,
  type DetailAssemblyInput,
  type DetailTag,
} from "@/lib/budget-line-detail";
import { D, TAGS, randomWorld, resetSeq, septemberLines, septemberTxs, tid, tx } from "./month-spend-fixtures";

const DTAGS: DetailTag[] = TAGS.map((t) => ({ ...t, shortName: t.name.split(" / ").pop()! }));
const line = (id: string, tag: string, explicit: string | null = "100", accountId = "acc-checking"): SpendLineInput => ({
  id,
  tagId: tid(tag),
  accountId,
  resolved: D(explicit ?? "0"),
  explicit: explicit === null ? null : D(explicit),
  rollover: D(0),
});

// ---------------------------------------------------------------------------------------------------------------------
describe("windows", () => {
  it("90 days end today and start today - 89; clamped to the history start", () => {
    const w = computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: "2026-01-01" });
    expect(w.nominalStart).toBe("2026-09-13");
    expect(w.avg90).toEqual({ start: "2026-09-13", end: "2026-12-11", days: 90, shortHistory: false });
    const short = computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: "2026-10-01" });
    expect(short.avg90).toEqual({ start: "2026-10-01", end: "2026-12-11", days: 72, shortHistory: true });
  });

  it("no history, or history starting after today, gives no average window", () => {
    expect(computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: null }).avg90).toBeNull();
    expect(computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: "2026-12-12" }).avg90).toBeNull();
    expect(computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: "2026-12-11" }).avg90?.days).toBe(1);
  });

  it("six complete months exclude the current month and flag the ones not fully tracked", () => {
    const w = computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: "2026-07-15" });
    expect(w.sixMonths.map((m) => m.period)).toEqual(["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    expect(w.sixMonths.map((m) => m.covered)).toEqual([false, false, true, true, true, true]);
    expect(w.sixMonths[1]!.window).toEqual({ start: "2026-07-01", end: "2026-07-31" });
    // across a year boundary
    expect(computeWindows({ today: "2027-02-01", period: "2027-02", historyStart: null }).sixMonths[0]!.period).toBe("2026-08");
  });

  it("year over year: available for a fully tracked prior month, otherwise 'not yet' with the first month it will be", () => {
    const full = computeWindows({ today: "2026-12-11", period: "2026-11", historyStart: "2025-11-01" });
    expect(full.yoy).toMatchObject({ kind: "available", mode: "full", priorPeriod: "2025-11", prior: { start: "2025-11-01", end: "2025-11-30" } });
    expect(full.yoyFullPrior).toEqual({ start: "2025-11-01", end: "2025-11-30" });
    const mid = computeWindows({ today: "2026-12-11", period: "2026-11", historyStart: "2025-11-02" });
    expect(mid.yoy).toEqual({ kind: "not_yet", availableFrom: "December 2026" });
    expect(mid.yoyFullPrior).toBeNull();
    const onFirst = computeWindows({ today: "2026-12-11", period: "2026-11", historyStart: "2026-03-01" });
    expect(onFirst.yoy).toEqual({ kind: "not_yet", availableFrom: "March 2027" });
    expect(computeWindows({ today: "2026-12-11", period: "2026-11", historyStart: null }).yoy).toEqual({ kind: "not_yet", availableFrom: null });
  });

  it("the current month compares month-to-date, clamped to the shorter February", () => {
    const leap = computeWindows({ today: "2028-02-29", period: "2028-02", historyStart: "2020-01-01" });
    expect(leap.yoy).toMatchObject({ mode: "mtd", current: { start: "2028-02-01", end: "2028-02-29" }, prior: { start: "2027-02-01", end: "2027-02-28" } });
    const toLeap = computeWindows({ today: "2025-02-28", period: "2025-02", historyStart: "2020-01-01" });
    expect(toLeap.yoy).toMatchObject({ mode: "mtd", prior: { start: "2024-02-01", end: "2024-02-28" } });
    const mar = computeWindows({ today: "2026-03-31", period: "2026-03", historyStart: "2020-01-01" });
    expect(mar.yoy).toMatchObject({ mode: "mtd", prior: { start: "2025-03-01", end: "2025-03-31" } });
  });

  it("a future month has no current figure", () => {
    const w = computeWindows({ today: "2026-12-11", period: "2027-02", historyStart: "2025-01-01" });
    expect(w.yoy).toMatchObject({ kind: "available", mode: "future", current: null, prior: { start: "2026-02-01", end: "2026-02-28" } });
  });

  it("last year's 90 days only with a full 90-day window and last year tracked; Feb 29 maps to Feb 28", () => {
    expect(minusOneYear("2028-02-29")).toBe("2027-02-28");
    expect(minusOneYear("2026-12-11")).toBe("2025-12-11");
    const w = computeWindows({ today: "2028-05-28", period: "2028-05", historyStart: "2020-01-01" });
    expect(w.nominalStart).toBe("2028-02-29");
    expect(w.last90).toEqual({ current: { start: "2028-02-29", end: "2028-05-28" }, prior: { start: "2027-02-28", end: "2027-05-28" } });
    expect(computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: "2026-01-01" }).last90).toBeNull();
  });

  it("the read range covers every window", () => {
    expect(readRange("2026-12-11", "2026-12")).toEqual({ start: "2025-09-13", end: "2026-12-31" });
    expect(readRange("2026-12-11", "2027-06")).toEqual({ start: "2025-09-13", end: "2027-06-30" });
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("averages and change", () => {
  it("the worked examples (month = 30.4375 days, half-up to the cent)", () => {
    expect(averagePerCadence(10_000, 90, "monthly")).toEqual({ monthlyCents: 3382, perCadenceCents: 3382, cadence: "month" });
    expect(averagePerCadence(10_000, 90, "weekly")).toEqual({ monthlyCents: 3382, perCadenceCents: 778, cadence: "week" });
    expect(averagePerCadence(10_000, 90, "biweekly")).toEqual({ monthlyCents: 3382, perCadenceCents: 1556, cadence: "two_weeks" });
    expect(averagePerCadence(10_000, 90, "annual").cadence).toBe("month");
    expect(averagePerCadence(-500, 90, "monthly").monthlyCents).toBe(-169);
  });

  it("never returns -0 (a tiny net refund)", () => {
    expect(Object.is(averagePerCadence(-2, 41, "weekly").perCadenceCents, 0)).toBe(true);
    expect(Object.is(averagePerCadence(-1, 90, "monthly").monthlyCents, 0)).toBe(true);
  });

  it("an exact half rounds away from zero", () => {
    expect(averagePerCadence(16, 2, "monthly").monthlyCents).toBe(244); // 243.5
    expect(averagePerCadence(-16, 2, "monthly").monthlyCents).toBe(-244);
    expect(averagePerCadence(1, 2, "weekly").perCadenceCents).toBe(4); // 3.5
  });

  it("yoy change: percent only when last year was positive", () => {
    expect(yoyChange(12_000, 10_000, "November 2025")).toEqual({ deltaCents: 2_000, pct: 20, changeText: "Up $20.00 (+20%)" });
    expect(yoyChange(8_000, 10_000, "November 2025")).toEqual({ deltaCents: -2_000, pct: -20, changeText: "Down $20.00 (-20%)" });
    expect(yoyChange(5_000, 0, "November 2025")).toEqual({ deltaCents: 5_000, pct: null, changeText: "Up $50.00 (none in November 2025)" });
    expect(yoyChange(5_000, -1_000, "x")).toEqual({ deltaCents: 6_000, pct: null, changeText: "Up $60.00" });
    expect(yoyChange(0, 0, "x").changeText).toBe("No spending in either period.");
    expect(yoyChange(100, 100, "x")).toEqual({ deltaCents: 0, pct: 0, changeText: "Same as last year" });
    expect(yoyChange(null, 100, "x")).toMatchObject({ deltaCents: null, pct: null });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("ownership through buildMonthSpend", () => {
  function fixture() {
    resetSeq(100);
    const lines = [line("L-food", "Food & Drink", "500"), line("L-groc", "Food & Drink / Groceries", "300"), line("L-util", "Utilities", "200")];
    const loan = { accountId: "acc-loan", accountNickname: "Mortgage loan", accountType: "mortgage" };
    const txs: SpendTx[] = [
      tx({ amount: "-50.00", tags: ["Food & Drink / Restaurants"], payee: "Diner", day: "2026-11-03" }), // no own line: counts under Food
      tx({ amount: "-100.00", tags: ["Food & Drink / Groceries"], payee: "Market", day: "2026-11-05" }),
      tx({ amount: "20.00", tags: ["Food & Drink / Groceries"], payee: "Market refund", day: "2026-11-06" }), // refund
      tx({ amount: "-30.00", tags: ["Food & Drink / Groceries", "Transfer Out"], day: "2026-11-07" }), // transfer: excluded
      tx({ amount: "-40.00", tags: ["Food & Drink / Groceries", "Credit Cards / Credit card payment"], day: "2026-11-07" }), // card payment
      tx({ amount: "-60.00", tags: ["Food & Drink / Groceries"], day: "2026-11-08", ...loan }), // loan account
      tx({ amount: "-10.00", tags: ["Food & Drink / Groceries"], pending: true, day: "2026-11-09" }), // pending: counted
      tx({ amount: "-5.00", tags: ["Food & Drink / Groceries", "Food & Drink / Restaurants"], day: "2026-11-10" }), // two lines
      tx({ amount: "-70.00", tags: ["Utilities"], day: "2026-11-10" }), // another line
      tx({ amount: "-11.00", tags: ["Food & Drink / Groceries"], day: "2026-10-31" }), // other month
    ];
    return { lines, txs };
  }
  const nov = { start: "2026-11-01", end: "2026-11-30" };

  it("child tags without a line count under the parent; nested lines roll up; excluded classes are left out", () => {
    const { lines, txs } = fixture();
    // groceries own: 100 - 20 + 10 + 5 = 95
    expect(lineSpendIn(nov, txs, TAGS, lines, "L-groc")).toBe(9_500);
    // food rolled: own (diner 50 + the two-tag row 5) + groceries 95 = 150
    expect(lineSpendIn(nov, txs, TAGS, lines, "L-food")).toBe(15_000);
    expect(lineSpendIn(nov, txs, TAGS, lines, "L-util")).toBe(7_000);
    expect(lineSpendIn({ start: "2026-10-01", end: "2026-10-31" }, txs, TAGS, lines, "L-groc")).toBe(1_100);
  });

  it("the transactions section: groups, sums, chips, counts", () => {
    const { lines, txs } = fixture();
    const s = buildTransactionsSection({
      monthTxs: txs.filter((t) => t.day >= nov.start && t.day <= nov.end),
      tags: DTAGS,
      lines,
      lineId: "L-food",
      nicknameById: new Map(),
      isAllEntities: false,
      lineEntityId: "ent-personal",
    });
    expect(s.groups.map((g) => [g.lineLabel, g.depth, g.subtotalCents, g.includesNested])).toEqual([
      ["Food & Drink", 0, 15_000, true],
      ["Groceries", 1, 9_500, false],
    ]);
    expect(s.totalCents).toBe(15_000);
    expect(s.rowsSumCents).toBe(15_000);
    expect(s.reconciles).toBe(true);
    expect(s.pendingCount).toBe(1);
    expect(s.notCountedCount).toBe(3); // transfer, card payment, loan account
    expect(s.otherEntityNote).toBeNull();
    const groc = s.groups[1]!.rows;
    expect(groc.map((r) => r.day)).toEqual(["2026-11-10", "2026-11-09", "2026-11-06", "2026-11-05"]); // newest first
    expect(groc.find((r) => r.payee === "Market refund")).toMatchObject({ cents: -2_000, refund: true });
    expect(groc.every((r) => r.entity === null)).toBe(true);
    expect(groc[0]!.tagPaths).toEqual(["Food & Drink / Groceries", "Food & Drink / Restaurants"]);
  });

  it("transfer-shaped payees never show account digits", () => {
    resetSeq(200);
    const lines = [line("L-groc", "Food & Drink / Groceries")];
    const t = tx({ amount: "-12.00", tags: ["Food & Drink / Groceries"], payee: "Online Xfer Transfer to CK x1234" });
    const s = buildTransactionsSection({ monthTxs: [t], tags: DTAGS, lines, lineId: "L-groc", nicknameById: new Map(), isAllEntities: false, lineEntityId: "ent-personal" });
    const payee = s.groups[0]!.rows[0]!.payee;
    expect(payee).not.toMatch(/\d{4}/);
    expect(payee).toContain("x****");
  });

  it("All Entities view: rows show their entity and a note names the other entities' share", () => {
    resetSeq(300);
    const lines = [line("L-groc", "Food & Drink / Groceries")];
    const txs = [
      tx({ amount: "-12.00", tags: ["Food & Drink / Groceries"] }),
      tx({ amount: "-8.50", tags: ["Food & Drink / Groceries"], entityId: "ent-sv", entityName: "Sudden Valley" }),
    ];
    const s = buildTransactionsSection({ monthTxs: txs, tags: DTAGS, lines, lineId: "L-groc", nicknameById: new Map(), isAllEntities: true, lineEntityId: "ent-personal" });
    expect(s.totalCents).toBe(2_050);
    expect(s.groups[0]!.rows.map((r) => r.entity).sort()).toEqual(["Personal", "Sudden Valley"]);
    expect(s.otherEntityNote).toBe("Includes $8.50 tagged on Sudden Valley: the All Entities view counts every entity's spending under this category.");
  });

  it("subtree tag ids include every descendant and survive a cycle", () => {
    expect(subtreeTagIds(tid("Food & Drink"), TAGS).sort()).toEqual(
      [tid("Food & Drink"), tid("Food & Drink / Groceries"), tid("Food & Drink / Restaurants"), tid("Food & Drink / Farmers Market")].sort()
    );
    const cyc = [
      { id: "a", name: "A", parentId: "b" },
      { id: "b", name: "B", parentId: "a" },
    ];
    expect(subtreeTagIds("a", cyc).sort()).toEqual(["a", "b"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("equivalence: the subtree-filtered read gives the same Spent as the whole month", () => {
  function check(txs: SpendTx[], tags: typeof TAGS, lines: SpendLineInput[]) {
    const full = buildMonthSpend(txs, tags, lines);
    for (const l of lines) {
      const subtree = new Set(subtreeTagIds(l.tagId, tags));
      const filtered = txs.filter((t) => t.tagIds.some((id) => subtree.has(id)));
      const expected = toCents(full.lines.find((x) => x.id === l.id)!.rolledSpend);
      const day = txs[0]?.day ?? "2026-09-15";
      expect(lineSpendIn({ start: day.slice(0, 8) + "01", end: day.slice(0, 8) + "31" }, filtered, tags, lines, l.id), l.id).toBe(expected);
    }
  }
  it("the September fixture, every line", () => {
    check(septemberTxs(), TAGS, septemberLines());
  });
  it("random worlds, every line", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const w = randomWorld(seed);
      check(w.txs, w.tags, w.lines);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the whole payload", () => {
  function base(over: Partial<DetailAssemblyInput> = {}): DetailAssemblyInput {
    resetSeq(400);
    const lines = [line("L-groc", "Food & Drink / Groceries", "300")];
    const txs = [
      tx({ amount: "-100.00", tags: ["Food & Drink / Groceries"], day: "2026-12-05" }),
      tx({ amount: "-90.00", tags: ["Food & Drink / Groceries"], day: "2026-11-05" }),
      tx({ amount: "-110.00", tags: ["Food & Drink / Groceries"], day: "2026-10-05" }),
      tx({ amount: "-40.00", tags: ["Food & Drink / Groceries"], day: "2025-12-03" }),
    ];
    return {
      today: "2026-12-11",
      period: "2026-12",
      line: {
        lineId: "L-groc",
        entityId: "ent-personal",
        tagId: tid("Food & Drink / Groceries"),
        accountName: "Checking",
        entityName: "Personal",
        isAllEntities: false,
        frequency: "monthly",
        resolvedCents: 30_000,
        rawCents: 30_000,
        recurring: null,
        carriedFrom: null,
        carriedNote: null,
      },
      lines,
      tags: DTAGS,
      nicknameById: new Map(),
      txs,
      history: { start: "2025-01-01", accountFirstDay: new Map([["acc-checking", "2025-01-01"]]) },
      seasonal: null,
      setAside: null,
      lumpSumMissingSchedule: false,
      ...over,
    };
  }

  it("all four sections from one read", () => {
    const d = buildBudgetLineDetail(base());
    expect(d.line).toMatchObject({ label: "Food & Drink / Groceries", shortName: "Groceries", periodLabel: "December 2026", hasChildren: false, recurringLinked: false });
    expect(d.transactions.status === "ok" && d.transactions.data.totalCents).toBe(10_000);
    // 90 days Sep 13 - Dec 11: 100 + 90 + 110 = 300
    expect(d.average.status === "ok" && !("none" in d.average.data) && d.average.data.totalCents).toBe(30_000);
    expect(d.yearOverYear.status === "ok" && d.yearOverYear.data).toMatchObject({
      kind: "available",
      currentLabel: "December 2026 through Dec 11",
      currentCents: 10_000,
      priorLabel: "December 2025 through Dec 11",
      priorCents: 4_000,
      pct: 150,
    });
    expect(d.monthsChecked.map((m) => m.cents)).toEqual([0, 0, 0, 0, 11_000, 9_000]);
    expect(d.suggestion.status).toBe("ok");
  });

  it("a failed transaction read makes sections 1-3 Unavailable while a recurring suggestion still shows", () => {
    const d = buildBudgetLineDetail(base({ txs: null, line: { ...base().line, recurring: { count: 1, monthlyCents: 5_000 } } }));
    expect(d.transactions).toEqual({ status: "unavailable", message: "Unavailable: transactions could not be read." });
    expect(d.average.status).toBe("unavailable");
    expect(d.yearOverYear.status).toBe("unavailable");
    expect(d.monthsChecked).toEqual([]);
    expect(d.suggestion.status === "ok" && d.suggestion.data.kind).toBe("recurring");
  });

  it("a failed history-start read: sections 2-3 Unavailable, transactions still shown, history suggestion unavailable", () => {
    const d = buildBudgetLineDetail(base({ history: null }));
    expect(d.transactions.status).toBe("ok");
    expect(d.average.status).toBe("unavailable");
    expect(d.suggestion.status === "ok" && d.suggestion.data.kind).toBe("unavailable");
  });

  it("no history at all: no $0, a plain message", () => {
    const d = buildBudgetLineDetail(base({ txs: [], history: { start: null } }));
    expect(d.average).toEqual({ status: "ok", data: { none: true, message: "No tracked transactions yet." } });
    expect(d.yearOverYear).toEqual({ status: "ok", data: { kind: "not_yet", message: "Available once a year of history exists (no tracked transactions yet)" } });
    expect(d.monthsChecked.every((m) => m.cents === null)).toBe(true);
  });

  it("YoY not yet when last year is not tracked", () => {
    const d = buildBudgetLineDetail(base({ history: { start: "2026-03-04", accountFirstDay: new Map([["acc-checking", "2026-03-04"]]) } }));
    expect(d.yearOverYear).toEqual({ status: "ok", data: { kind: "not_yet", message: "Available once a year of history exists (from April 2027)" } });
  });

  it("an available YoY carries the history start for the 'Tracked since' line", () => {
    const d = buildBudgetLineDetail(base());
    expect(d.yearOverYear.status === "ok" && d.yearOverYear.data).toMatchObject({ kind: "available", historyStartDay: "2025-01-01" });
  });

  it("no per-account map: the prior-year windows fail closed (never a made-up comparison)", () => {
    const d = buildBudgetLineDetail(base({ history: { start: "2025-01-01" } }));
    expect(d.yearOverYear.status === "ok" && d.yearOverYear.data.kind).toBe("not_yet");
  });

  // ---- review B1: the entity's checking starts May 2025, its card April 2026
  describe("per-account coverage of the prior-year windows", () => {
    const FIRST = new Map([
      ["acc-checking", "2025-05-08"],
      ["acc-card", "2026-04-12"],
    ]);
    function world(accountId: string, over: Partial<DetailAssemblyInput> = {}): DetailAssemblyInput {
      resetSeq(700);
      const on = (amount: string, day: string) => tx({ amount, tags: ["Food & Drink / Groceries"], day, accountId, accountNickname: accountId === "acc-card" ? "Card" : "Checking" });
      return base({
        txs: [
          on("-60.00", "2026-12-04"),
          on("-55.00", "2026-11-04"),
          on("-50.00", "2026-10-04"),
          on("-45.00", "2026-09-20"),
          on("-40.00", "2026-08-04"),
          on("-35.00", "2026-07-04"),
          on("-30.00", "2026-06-04"),
        ],
        history: { start: "2025-05-08", accountFirstDay: FIRST },
        ...over,
      });
    }

    it("the line's later rows on the card: not_yet from May 2027, no same-month-last-year input, no last-90 comparison", () => {
      const w = computeWindows({
        today: "2026-12-11",
        period: "2026-12",
        historyStart: "2025-05-08",
        accountCoverage: { firstDay: FIRST, rows: [{ accountId: "acc-card", day: "2026-12-04" }] },
      });
      expect(w.yoy).toEqual({ kind: "not_yet", availableFrom: "May 2027", accountsStart: "2026-04-12" });
      expect(w.yoyFullPrior).toBeNull();
      expect(w.last90).toBeNull();
      // the entity rule alone (D3) is unchanged for the average and the six months
      expect(w.avg90).toEqual({ start: "2026-09-13", end: "2026-12-11", days: 90, shortHistory: false });
      expect(w.sixMonths.every((m) => m.covered)).toBe(true);

      const d = buildBudgetLineDetail(world("acc-card"));
      expect(d.yearOverYear).toEqual({
        status: "ok",
        data: {
          kind: "not_yet",
          message: "Available once a year of history exists (from May 2027)",
          note: "Some of this line's spending is on an account first tracked on Apr 12, 2026.",
        },
      });
      const s = d.suggestion.status === "ok" ? d.suggestion.data : null;
      expect(s && "basis" in s && s.basis).toContain("Same month last year: not available yet.");
      expect(d.monthsChecked.every((m) => m.cents !== null)).toBe(true);
      expect(JSON.stringify(d.yearOverYear)).not.toMatch(/\$|Cents/);
      expect(JSON.stringify(d)).not.toMatch(/acc-card/);
    });

    it("the same world with the line's rows only on the checking account: available", () => {
      const d = buildBudgetLineDetail(world("acc-checking"));
      expect(d.yearOverYear.status === "ok" && d.yearOverYear.data).toMatchObject({ kind: "available", historyStartDay: "2025-05-08", priorCents: 0 });
      const w = computeWindows({
        today: "2026-12-11",
        period: "2026-12",
        historyStart: "2025-05-08",
        accountCoverage: { firstDay: FIRST, rows: [{ accountId: "acc-checking", day: "2026-12-04" }] },
      });
      expect(w.yoyFullPrior).toEqual({ start: "2025-12-01", end: "2025-12-31" });
      expect(w.last90).toEqual({ current: { start: "2026-09-13", end: "2026-12-11" }, prior: { start: "2025-09-13", end: "2025-12-11" } });
    });

    it("a newly opened account with no rows for the line does not block", () => {
      const first = new Map([...FIRST, ["acc-new", "2026-12-07"]]);
      const d = buildBudgetLineDetail(world("acc-checking", { history: { start: "2025-05-08", accountFirstDay: first } }));
      expect(d.yearOverYear.status === "ok" && d.yearOverYear.data.kind).toBe("available");
    });

    it("an account missing from the map is never covered", () => {
      const w = computeWindows({
        today: "2026-12-11",
        period: "2026-11",
        historyStart: "2020-01-01",
        accountCoverage: { firstDay: new Map(), rows: [{ accountId: "acc-x", day: "2026-02-03" }] },
      });
      expect(w.yoy).toEqual({ kind: "not_yet", availableFrom: "March 2027", accountsStart: "2026-02-03" });
      expect(w.yoyFullPrior).toBeNull();
    });

    it("every YoY mode is gated, and only by rows dated after the prior window", () => {
      const cov = (rows: { accountId: string; day: string }[]) => ({ firstDay: FIRST, rows });
      // full mode (a past month): card rows in 2026 block November 2025
      const full = computeWindows({ today: "2026-12-11", period: "2026-11", historyStart: "2025-05-08", accountCoverage: cov([{ accountId: "acc-card", day: "2026-11-04" }]) });
      expect(full.yoy).toMatchObject({ kind: "not_yet", availableFrom: "May 2027" });
      // future mode
      const future = computeWindows({ today: "2026-12-11", period: "2027-02", historyStart: "2025-05-08", accountCoverage: cov([{ accountId: "acc-card", day: "2026-12-04" }]) });
      expect(future.yoy.kind).toBe("not_yet");
      // a prior window AFTER the card's first day (Feb 2027 vs Feb 2026 is not; May 2027 vs May 2026 is)
      const later = computeWindows({ today: "2027-05-20", period: "2027-05", historyStart: "2025-05-08", accountCoverage: cov([{ accountId: "acc-card", day: "2027-05-04" }]) });
      expect(later.yoy).toMatchObject({ kind: "available", mode: "mtd", prior: { start: "2026-05-01", end: "2026-05-20" } });
      expect(later.yoyFullPrior).toEqual({ start: "2026-05-01", end: "2026-05-31" });
      // an account first tracked inside the prior window whose rows for the line all fall on or before the window's end
      // does not block it (no later spending of the line can be missing from that window on that account)
      const before = computeWindows({
        today: "2026-12-11",
        period: "2026-12",
        historyStart: "2025-05-08",
        accountCoverage: { firstDay: new Map([["acc-card", "2025-12-03"]]), rows: [{ accountId: "acc-card", day: "2025-12-05" }] },
      });
      expect(before.yoy.kind).toBe("available");
    });

    it("mtd: a card first tracked between the 1st and the prior window's end still blocks", () => {
      const first = new Map([["acc-card", "2025-12-05"]]);
      const w = computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: "2025-05-08", accountCoverage: { firstDay: first, rows: [{ accountId: "acc-card", day: "2026-12-04" }] } });
      expect(w.yoy).toEqual({ kind: "not_yet", availableFrom: "January 2027", accountsStart: "2025-12-05" });
    });

    it("the entity rule still applies when the accounts are covered", () => {
      const w = computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: "2026-03-04", accountCoverage: { firstDay: new Map([["acc-card", "2025-01-01"]]), rows: [{ accountId: "acc-card", day: "2026-12-04" }] } });
      expect(w.yoy).toEqual({ kind: "not_yet", availableFrom: "April 2027" });
    });
  });

  // ---- Round 3 (owner correction 2026-12-11): the real Pet / Doggy Daycare series. Cases 30-38 of 01-plan.md.
  describe("Round 3: the usual charge, the first charge and the restart", () => {
    const PET_NAMES = ["Pet", "Pet / Doggy Daycare", "Pet / Doggy Daycare / Extras"];
    const PET_TAGS: DetailTag[] = [
      ...DTAGS,
      ...PET_NAMES.map((name) => {
        const i = name.lastIndexOf(" / ");
        return { id: tid(name), name, parentId: i < 0 ? null : tid(name.slice(0, i)), shortName: name.split(" / ").pop()! };
      }),
    ];
    const DOG = "Pet / Doggy Daycare";
    const dog = (amount: string, day: string, over: Omit<Partial<SpendTx>, "amount" | "tagIds"> = {}, tags: string[] = [DOG]) => tx({ ...over, amount, tags, day });
    function doggyRows(): SpendTx[] {
      resetSeq(1_000);
      return [
        ...["2025-05-30", "2025-06-17", "2025-07-24", "2025-08-21", "2025-09-23", "2025-10-27", "2025-11-18"].map((d) => dog("-285.02", d)),
        dog("-297.76", "2026-01-05"),
        dog("-285.02", "2026-01-22"),
        dog("-12.76", "2026-02-04"),
        ...["2026-09-10", "2026-09-21", "2026-10-02", "2026-10-09", "2026-10-15"].map((d) => dog("-77.64", d)),
        dog("-155.27", "2026-11-02"),
        ...["2026-11-05", "2026-11-12", "2026-11-19"].map((d) => dog("-77.64", d)),
        dog("-38.82", "2026-11-27"),
        dog("-77.64", "2026-12-07"),
        dog("-77.64", "2026-12-09"),
      ];
    }
    const dogLine = (frequency = "weekly"): DetailAssemblyInput["line"] => ({
      lineId: "L-dog",
      entityId: "ent-personal",
      tagId: tid(DOG),
      accountName: "Primary Checking",
      entityName: "Personal",
      isAllEntities: false,
      frequency,
      resolvedCents: 26_800,
      rawCents: 26_800,
      recurring: null,
      carriedFrom: null,
      carriedNote: null,
    });
    function doggy(over: Partial<DetailAssemblyInput> = {}, extra: SpendTx[] = []): DetailAssemblyInput {
      return {
        today: "2026-12-11",
        period: "2026-12",
        line: dogLine(),
        lines: [line("L-dog", DOG, "268")],
        tags: PET_TAGS,
        nicknameById: new Map(),
        txs: [...doggyRows(), ...extra],
        history: { start: "2025-05-08", accountFirstDay: new Map([["acc-checking", "2025-05-08"]]) },
        seasonal: null,
        setAside: null,
        lumpSumMissingSchedule: false,
        ...over,
      };
    }
    const sugg = (d: ReturnType<typeof buildBudgetLineDetail>) => {
      const s = d.suggestion.status === "ok" ? d.suggestion.data : null;
      if (!s || !("amountCents" in s)) throw new Error(`expected an amount, got ${s?.kind}`);
      return s;
    };
    const avgOf = (d: ReturnType<typeof buildBudgetLineDetail>) => {
      if (d.average.status !== "ok" || "none" in d.average.data) throw new Error("no average");
      return d.average.data;
    };
    const BASIS0 = "Usual weekly charge $77.64 (9 of 11 charges in the last 90 days) × 52 ÷ 12 = $336.44.";

    it("30. the real fixture: $336, high, 9 of 11; Average and Months checked unchanged", () => {
      const d = buildBudgetLineDetail(doggy());
      const s = sugg(d);
      expect(s).toMatchObject({ kind: "history", amountCents: 33_600, confidence: "high" });
      expect(s.basis[0]).toBe(BASIS0);
      expect(s.basis).toContain("The last 90 days averaged about $302 a month (some weeks were skipped or partial).");
      expect(s.basis).toContain("Rounded to the nearest whole dollar.");
      expect(s.comparison).toBe("Current budget: $268.00. The suggestion is $68.00 higher.");
      expect(s.weeklyNote).toBe("The usual charge is $77.64 a week (budgets are stored per month).");
      expect(canApplySuggestion(s, { resolvedCents: 26_800, recurringLinked: false, hasChildren: false, rawCents: 26_800 })).toBe(true);
      expect(avgOf(d)).toMatchObject({ totalCents: 89_285, monthlyCents: 30_196, perCadenceCents: 6_944, days: 90 });
      expect(d.monthsChecked).toEqual([
        { label: "June 2026", cents: 0 },
        { label: "July 2026", cents: 0 },
        { label: "August 2026", cents: 0 },
        { label: "September 2026", cents: 15_528 },
        { label: "October 2026", cents: 23_292 },
        { label: "November 2026", cents: 42_701 },
      ]);
    });

    it("31. the same fixture as a monthly line: restart at September, the December 2025 $0 still used", () => {
      const d = buildBudgetLineDetail(doggy({ line: dogLine("monthly") }));
      const s = sugg(d);
      expect(s.basis).toContain("Months before September 2026 are left out: no charges in the 3 months before the charges started again.");
      expect(s.basis).toContain("Median of the last 3 complete months: $232.92");
      expect(s.basis).toContain("Same month last year (December 2025): $0.00");
      expect(s.amountCents).toBe(roundUpSuggestion(23_292)); // median of [23292, 30196, 0]
      expect(s.amountCents).toBe(23_500);
    });

    it("32. a pending charge is left out of the sample but counted in the average", () => {
      const d = buildBudgetLineDetail(doggy({}, [dog("-77.64", "2026-12-10", { pending: true })]));
      expect(sugg(d).basis[0]).toBe(BASIS0);
      expect(avgOf(d).totalCents).toBe(89_285 + 7_764);
    });

    it("33. a refund is not a charge (n unchanged); it lowers the average", () => {
      const d = buildBudgetLineDetail(doggy({}, [dog("77.64", "2026-12-08")]));
      expect(sugg(d).basis[0]).toBe(BASIS0);
      expect(avgOf(d).totalCents).toBe(89_285 - 7_764);
    });

    it("34. a row tagged Doggy Daycare and Transfer Out is not a charge", () => {
      const d = buildBudgetLineDetail(doggy({}, [dog("-77.64", "2026-12-01", {}, [DOG, "Transfer Out"])]));
      expect(sugg(d).basis[0]).toBe(BASIS0);
    });

    it("35. nested lines are included, a row on both the parent and the child counts once", () => {
      const EXTRAS = "Pet / Doggy Daycare / Extras";
      const d = buildBudgetLineDetail(
        doggy({ lines: [line("L-dog", DOG, "268"), line("L-extra", EXTRAS, "20")] }, [
          dog("-77.64", "2026-12-03", {}, [EXTRAS]),
          dog("-77.64", "2026-12-04", {}, [DOG, EXTRAS]),
        ])
      );
      const s = sugg(d);
      expect(s.basis[0]).toBe("Usual weekly charge $77.64 (11 of 13 charges in the last 90 days) × 52 ÷ 12 = $336.44.");
      expect(s.confidence).toBe("high");
    });

    it("36. another entity's rows are not in the sample (All Entities view)", () => {
      const sv = dog("-77.64", "2026-12-05", { entityId: "ent-sv", entityName: "Sudden Valley" });
      const d = buildBudgetLineDetail(doggy({ line: { ...dogLine(), isAllEntities: true } }, [sv]));
      expect(sugg(d).basis[0]).toBe(BASIS0);
      // the month's transactions (page scope) still list it
      expect(d.transactions.status === "ok" && d.transactions.data.otherEntityNote).toContain("Sudden Valley");
    });

    it("37. lineChargesIn: sorted by day, cents > 0, pending flagged, refunds and transfers excluded", () => {
      resetSeq(1_200);
      const rows = [
        dog("-10.00", "2026-12-05"),
        dog("-20.00", "2026-12-01", { pending: true }),
        dog("5.00", "2026-12-03"),
        dog("-30.00", "2026-12-02", {}, [DOG, "Transfer Out"]),
        dog("-40.00", "2026-11-30"), // outside the window
      ];
      const charges = lineChargesIn({ start: "2026-12-01", end: "2026-12-31" }, rows, PET_TAGS, [line("L-dog", DOG, "268")], "L-dog");
      expect(charges).toEqual([
        { id: rows[1]!.id, day: "2026-12-01", cents: 2_000, pending: true },
        { id: rows[0]!.id, day: "2026-12-05", cents: 1_000, pending: false },
      ]);
    });

    it("38. a monthly line first charged on 2026-10-03: June to September are left out, not counted as $0", () => {
      resetSeq(1_300);
      const g = (day: string) => tx({ amount: "-50.00", tags: ["Food & Drink / Groceries"], day });
      const d = buildBudgetLineDetail(base({ txs: [g("2026-10-03"), g("2026-11-03"), g("2026-12-03")] }));
      const s = sugg(d);
      expect(s.basis).toContain("Months before October 2026 are left out: the line's first charge was in October 2026.");
      expect(s.basis).toContain("Monthly median left out: only 2 complete months since October 2026 (3 are used).");
      expect(s.basis.join(" ")).not.toContain("Median of the last");
      // the Months checked display still shows the real $0 months
      expect(d.monthsChecked.map((m) => m.cents)).toEqual([0, 0, 0, 0, 5_000, 5_000]);
    });
  });

  it("history uses only the line's entity; the month's rows use the page scope", () => {
    resetSeq(500);
    const extra = tx({ amount: "-25.00", tags: ["Food & Drink / Groceries"], day: "2026-11-20", entityId: "ent-sv", entityName: "Sudden Valley" });
    const b = base();
    const d = buildBudgetLineDetail({ ...b, txs: [...(b.txs as SpendTx[]), extra], line: { ...b.line, isAllEntities: true } });
    expect(d.monthsChecked.at(-1)!.cents).toBe(9_000); // the Sudden Valley row is not in Personal's history
  });
});
