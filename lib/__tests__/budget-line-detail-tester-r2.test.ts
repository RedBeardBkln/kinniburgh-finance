// Tester additions, round 2 (budget-line-detail, B1): boundaries of the per-account prior-year coverage rule that the
// Coder's tests leave open (each case kills a mutant that survived round-2 mutation testing).
import { describe, expect, it } from "vitest";
import type { SpendLineInput } from "@/lib/month-spend";
import { buildBudgetLineDetail, computeWindows, type DetailAssemblyInput, type DetailTag } from "@/lib/budget-line-detail";
import { D, TAGS, resetSeq, tid, tx } from "./month-spend-fixtures";

const DTAGS: DetailTag[] = TAGS.map((t) => ({ ...t, shortName: t.name.split(" / ").pop()! }));
const HS = "2025-05-08";
const cov = (first: [string, string][], rows: [string, string][]) => ({
  firstDay: new Map(first),
  rows: rows.map(([accountId, day]) => ({ accountId, day })),
});

describe("per-account prior-year coverage: boundaries", () => {
  it("an account first tracked exactly on the prior window's first day covers it (<=, not <)", () => {
    const w = computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: HS, accountCoverage: cov([["card", "2025-12-01"]], [["card", "2026-12-04"]]) });
    expect(w.yoy).toMatchObject({ kind: "available", mode: "mtd", prior: { start: "2025-12-01", end: "2025-12-11" } });
    expect(w.yoyFullPrior).toEqual({ start: "2025-12-01", end: "2025-12-31" });
  });

  it("a row dated exactly on the prior window's last day does not block; the next day does", () => {
    const onEnd = computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: HS, accountCoverage: cov([["card", "2025-12-05"]], [["card", "2025-12-11"]]) });
    expect(onEnd.yoy.kind).toBe("available");
    const dayAfter = computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: HS, accountCoverage: cov([["card", "2025-12-05"]], [["card", "2025-12-12"]]) });
    expect(dayAfter.yoy).toEqual({ kind: "not_yet", availableFrom: "January 2027", accountsStart: "2025-12-05" });
  });

  it("month-to-date uses its own (shorter) prior window: a card row later that December blocks it", () => {
    // the card was not tracked on Dec 1-4 2025; its only row for the line is Dec 20 2025, after the MTD window (Dec 1-11)
    const w = computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: HS, accountCoverage: cov([["card", "2025-12-05"]], [["card", "2025-12-20"]]) });
    expect(w.yoy.kind).toBe("not_yet");
    // the full prior month (the suggestion's input) is not blocked by a row inside it
    expect(w.yoyFullPrior).toEqual({ start: "2025-12-01", end: "2025-12-31" });
  });

  it("a row a few days after the window blocks (no grace period)", () => {
    const w = computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: HS, accountCoverage: cov([["card", "2026-01-02"]], [["card", "2026-01-02"]]) });
    expect(w.yoy).toEqual({ kind: "not_yet", availableFrom: "February 2027", accountsStart: "2026-01-02" });
    expect(w.yoyFullPrior).toBeNull();
  });

  it("several blocking accounts: the LATEST first day sets the from-month and the note date", () => {
    const w = computeWindows({
      today: "2026-12-11",
      period: "2026-12",
      historyStart: HS,
      accountCoverage: cov(
        [["checking", "2025-05-08"], ["barclay", "2026-03-30"], ["amex", "2026-04-27"]],
        [["barclay", "2026-11-03"], ["amex", "2026-12-02"], ["checking", "2026-12-05"]]
      ),
    });
    expect(w.yoy).toEqual({ kind: "not_yet", availableFrom: "May 2027", accountsStart: "2026-04-27" });
  });

  it("the six complete months stay on the entity rule: a card opened inside them with the line's rows drops no month", () => {
    const w = computeWindows({ today: "2026-12-11", period: "2026-12", historyStart: HS, accountCoverage: cov([["card", "2026-09-15"]], [["card", "2026-10-04"], ["card", "2026-12-01"]]) });
    expect(w.sixMonths.map((m) => m.period)).toEqual(["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    expect(w.sixMonths.every((m) => m.covered)).toBe(true);
    expect(w.avg90).toMatchObject({ days: 90, shortHistory: false });
    expect(w.yoy.kind).toBe("not_yet");
  });

  it("All Entities view: another entity's rows on an account this entity never used do not block this entity's comparison", () => {
    resetSeq(900);
    const lines: SpendLineInput[] = [
      { id: "L-groc", tagId: tid("Food & Drink / Groceries"), accountId: "acc-checking", resolved: D("300"), explicit: D("300"), rollover: D(0) },
    ];
    const txs = [
      tx({ amount: "-100.00", tags: ["Food & Drink / Groceries"], day: "2026-12-05" }),
      tx({ amount: "-40.00", tags: ["Food & Drink / Groceries"], day: "2025-12-03" }),
      // Sudden Valley, on its own account (absent from Personal's first-day map, so it would count as uncovered)
      tx({ amount: "-25.00", tags: ["Food & Drink / Groceries"], day: "2026-12-06", entityId: "ent-sv", entityName: "Sudden Valley", accountId: "acc-sv", accountNickname: "SV" }),
    ];
    const input: DetailAssemblyInput = {
      today: "2026-12-11",
      period: "2026-12",
      line: {
        lineId: "L-groc",
        entityId: "ent-personal",
        tagId: tid("Food & Drink / Groceries"),
        accountName: "Checking",
        entityName: "Personal",
        isAllEntities: true,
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
    };
    const d = buildBudgetLineDetail(input);
    expect(d.yearOverYear.status === "ok" && d.yearOverYear.data).toMatchObject({ kind: "available", priorCents: 4_000, historyStartDay: "2025-01-01" });
  });
});
