// The line detail loader, mocked at the function boundary (no database): fail-soft per section, the view check, the
// stale-line refusal, the All Entities scope and the select it reads.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Decimal } from "@prisma/client/runtime/library";

const m = vi.hoisted(() => ({
  entity: null as null | { id: string; name: string; slug: string | null; navLabel: string | null; type: string },
  rows: [] as unknown[],
  tags: [] as unknown[],
  recurring: [] as unknown[],
  txFindMany: vi.fn(),
  txFindFirst: vi.fn(),
  txGroupBy: vi.fn(),
  seasonal: vi.fn(),
  firstEdit: vi.fn(),
}));

vi.mock("@/lib/entity", () => ({ getEntityBySlug: async () => m.entity }));
vi.mock("@/lib/budget-carry-forward-build", () => ({
  loadEffectiveBudgetRows: async () => m.rows,
  loadFirstEditContextSafe: (...a: unknown[]) => m.firstEdit(...a),
}));
vi.mock("@/lib/own-account-masks-build", () => ({ loadOwnAccountByMask: async () => new Map() }));
vi.mock("@/lib/seasonal-energy-build", () => ({ loadSeasonalPlansSafe: (...a: unknown[]) => m.seasonal(...a) }));
vi.mock("@/lib/db", () => ({
  db: {
    tag: { findMany: async () => m.tags },
    recurringExpense: { findMany: async () => m.recurring },
    account: { findMany: async () => [{ id: "acc-1", nickname: "Checking" }] },
    transaction: {
      findMany: (...a: unknown[]) => m.txFindMany(...a),
      findFirst: (...a: unknown[]) => m.txFindFirst(...a),
      groupBy: (...a: unknown[]) => m.txGroupBy(...a),
    },
  },
}));

import { loadBudgetLineDetailData, MAX_DETAIL_ROWS, NOT_IN_VIEW_MESSAGE, STALE_DETAIL_MESSAGE, TOO_MANY_MESSAGE } from "@/lib/budget-line-detail-build";

const PERSONAL = { id: "ent-p", name: "Personal", slug: "personal", navLabel: "Personal", type: "personal" };
const TAG_ROWS = [
  { id: "t-util", name: "Utilities", shortName: "Utilities", parentId: null },
  { id: "t-elec", name: "Utilities / Electric (Eversource)", shortName: "Electric (Eversource)", parentId: "t-util" },
  { id: "t-ins", name: "Insurance", shortName: "Insurance", parentId: null },
  { id: "t-groc", name: "Groceries", shortName: "Groceries", parentId: null },
];
const tagById = new Map(TAG_ROWS.map((t) => [t.id, t]));

function budgetRow(tagId: string, over: Record<string, unknown> = {}) {
  return {
    id: `b-${tagId}`,
    entityId: "ent-p",
    tagId,
    accountId: "acc-1",
    period: "2026-12",
    budgeted: new Decimal("150"),
    additionalAmountCents: new Decimal(0),
    payDay: null,
    frequency: "monthly",
    payDayOfWeek: null,
    biweeklyAnchorDate: null,
    payMonth: null,
    annualAmountDue: null,
    rolloverEnabled: false,
    rolloverAmount: null,
    tag: tagById.get(tagId),
    entity: { id: "ent-p", name: "Personal", slug: "personal" },
    account: { nickname: "Checking", entity: { name: "Personal" } },
    source: "own",
    carriedFrom: null,
    variable: false,
    ...over,
  };
}

function txRow(id: string, day: string, amount: string, tagId: string, entityId = "ent-p", entityName = "Personal", accountId = "acc-1") {
  return {
    id,
    postedAt: new Date(`${day}T00:00:00.000Z`),
    amount: new Decimal(amount),
    payeeRaw: `Payee ${id}`,
    payeeNormalized: null,
    pending: false,
    transferPairId: null,
    accountId,
    entityId,
    account: { nickname: "Checking", accountType: "checking" },
    entity: { name: entityName },
    tags: [{ tagId }],
  };
}

const NOW = new Date("2026-12-11T17:00:00.000Z");
const call = (tagId: string, bucket = "personal", entityId = "ent-p") =>
  loadBudgetLineDetailData({ bucket, locator: { entityId, tagId, period: "2026-12" }, now: NOW });

beforeEach(() => {
  m.entity = PERSONAL;
  m.tags = TAG_ROWS;
  m.recurring = [];
  m.rows = [budgetRow("t-groc"), budgetRow("t-elec"), budgetRow("t-ins", { frequency: "annual", payMonth: 6, payDay: 15, annualAmountDue: new Decimal("1200"), budgeted: new Decimal("90") })];
  m.txFindMany.mockReset();
  m.txFindFirst.mockReset();
  m.txGroupBy.mockReset();
  m.seasonal.mockReset();
  m.firstEdit.mockReset();
  m.txFindMany.mockResolvedValue([
    txRow("x1", "2026-12-02", "-60.00", "t-groc"),
    txRow("x2", "2026-11-02", "-55.00", "t-groc"),
    txRow("x3", "2026-10-02", "-50.00", "t-groc"),
    txRow("x4", "2026-09-20", "-45.00", "t-groc"),
  ]);
  m.txFindFirst.mockResolvedValue({ postedAt: new Date("2026-01-01T00:00:00.000Z") });
  m.txGroupBy.mockResolvedValue([{ accountId: "acc-1", _min: { postedAt: new Date("2026-01-01T00:00:00.000Z") } }]);
  m.seasonal.mockResolvedValue({ plans: [], failed: false });
  m.firstEdit.mockResolvedValue({ saveMonths: { "ent-p": ["2026-12"] }, laterSavedMonths: {} });
});

describe("the line detail loader", () => {
  it("loads all four sections for a line", async () => {
    const r = await call("t-groc");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.detail.transactions.status === "ok" && r.detail.transactions.data.totalCents).toBe(6_000);
    expect(r.detail.suggestion.status === "ok" && r.detail.suggestion.data.kind).toBe("history");
    expect(r.detail.line).toMatchObject({ entityId: "ent-p", tagId: "t-groc", resolvedCents: 15_000, rawCents: 15_000, isAllEntities: false });
  });

  it("a transaction read that throws: sections 1-3 Unavailable, a set-aside suggestion still shows", async () => {
    m.txFindMany.mockRejectedValue(Object.assign(new Error("boom"), { name: "PrismaClientKnownRequestError" }));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await call("t-ins");
    expect(spy).toHaveBeenCalledWith("Budget line detail unavailable", "PrismaClientKnownRequestError");
    spy.mockRestore();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.detail.transactions.status).toBe("unavailable");
    expect(r.detail.average.status).toBe("unavailable");
    expect(r.detail.yearOverYear.status).toBe("unavailable");
    const s = r.detail.suggestion.status === "ok" ? r.detail.suggestion.data : null;
    expect(s?.kind).toBe("set_aside");
    expect(s && "amountCents" in s && s.amountCents).toBe(10_000);
    expect(JSON.stringify(r.detail)).not.toContain("$0.00");
  });

  it("more rows than the cap counts as a failed read, never a partial one", async () => {
    m.txFindMany.mockResolvedValue(Array.from({ length: MAX_DETAIL_ROWS + 1 }, (_, i) => txRow(`y${i}`, "2026-12-01", "-1.00", "t-groc")));
    const r = await call("t-groc");
    expect(r.ok && r.detail.transactions).toEqual({ status: "unavailable", message: TOO_MANY_MESSAGE });
    expect(m.txFindMany.mock.calls[0]![0].take).toBe(MAX_DETAIL_ROWS + 1);
    // the suggestion says why too, not "could not be read"
    expect(r.ok && r.detail.suggestion).toEqual({ status: "ok", data: { kind: "unavailable", message: TOO_MANY_MESSAGE, historyNote: null } });
  });

  // ---- per-account coverage of the prior-year windows (review B1)
  describe("per-account history coverage", () => {
    const D = (day: string) => new Date(`${day}T00:00:00.000Z`);
    beforeEach(() => {
      // the entity's checking starts May 2025; its card starts Apr 2026 and carries the line's recent rows
      m.txFindFirst.mockResolvedValue({ postedAt: D("2025-05-08") });
      m.txFindMany.mockResolvedValue([
        txRow("c1", "2026-12-02", "-60.00", "t-groc", "ent-p", "Personal", "acc-card"),
        txRow("c2", "2026-11-02", "-55.00", "t-groc", "ent-p", "Personal", "acc-card"),
        txRow("c3", "2026-10-02", "-50.00", "t-groc", "ent-p", "Personal", "acc-card"),
        txRow("c4", "2026-09-20", "-45.00", "t-groc", "ent-p", "Personal", "acc-card"),
      ]);
    });

    it("reads each account's first day for the line's entity and passes it to the model", async () => {
      m.txGroupBy.mockResolvedValue([
        { accountId: "acc-1", _min: { postedAt: D("2025-05-08") } },
        { accountId: "acc-card", _min: { postedAt: D("2026-04-12") } },
      ]);
      const r = await call("t-groc");
      expect(m.txGroupBy.mock.calls[0]![0]).toEqual({ by: ["accountId"], where: { archivedAt: null, entityId: "ent-p" }, _min: { postedAt: true } });
      expect(r.ok && r.detail.yearOverYear).toEqual({
        status: "ok",
        data: {
          kind: "not_yet",
          message: "Available once a year of history exists (from May 2027)",
          note: "Some of this line's spending is on an account first tracked on Apr 12, 2026.",
        },
      });
      const s = r.ok && r.detail.suggestion.status === "ok" ? r.detail.suggestion.data : null;
      expect(s && "basis" in s && s.basis).toContain("Same month last year: not available yet.");
      expect(JSON.stringify(r.ok && r.detail.yearOverYear)).not.toMatch(/\$/);
    });

    it("the same rows with the card tracked a year ago: the comparison is available", async () => {
      m.txGroupBy.mockResolvedValue([
        { accountId: "acc-1", _min: { postedAt: D("2025-05-08") } },
        { accountId: "acc-card", _min: { postedAt: D("2025-05-20") } },
      ]);
      const r = await call("t-groc");
      expect(r.ok && r.detail.yearOverYear.status === "ok" && r.detail.yearOverYear.data).toMatchObject({ kind: "available", historyStartDay: "2025-05-08" });
    });

    it("the All Entities view reads the first days of the line's own entity", async () => {
      m.entity = null;
      m.txGroupBy.mockResolvedValue([]);
      await call("t-groc", "taxes");
      expect(m.txGroupBy.mock.calls[0]![0].where).toEqual({ archivedAt: null, entityId: "ent-p" });
    });

    it("a failed per-account read makes sections 2-3 Unavailable; transactions still shown", async () => {
      m.txGroupBy.mockRejectedValue(Object.assign(new Error("boom"), { name: "PrismaClientUnknownRequestError" }));
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const r = await call("t-groc");
      expect(spy).toHaveBeenCalledWith("Budget line detail unavailable", "PrismaClientUnknownRequestError");
      spy.mockRestore();
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.detail.transactions.status).toBe("ok");
      expect(r.detail.average).toEqual({ status: "unavailable", message: "Unavailable: the start of the tracked history could not be read." });
      expect(r.detail.yearOverYear.status).toBe("unavailable");
      expect(r.detail.suggestion).toEqual({
        status: "ok",
        data: { kind: "unavailable", message: "Unavailable: the start of the tracked history could not be read.", historyNote: null },
      });
    });
  });

  it("a failed seasonal read falls back to history with the note", async () => {
    m.seasonal.mockResolvedValue({ plans: [], failed: true });
    const r = await call("t-elec");
    expect(m.seasonal).toHaveBeenCalledTimes(1);
    const s = r.ok && r.detail.suggestion.status === "ok" ? r.detail.suggestion.data : null;
    expect(s?.kind).toBe("none"); // no electric history in the fixture
    m.txFindMany.mockResolvedValue([txRow("e1", "2026-11-02", "-120.00", "t-elec"), txRow("e2", "2026-10-02", "-100.00", "t-elec"), txRow("e3", "2026-09-14", "-80.00", "t-elec")]);
    const r2 = await call("t-elec");
    const s2 = r2.ok && r2.detail.suggestion.status === "ok" ? r2.detail.suggestion.data : null;
    expect(s2?.kind).toBe("history");
    expect(s2 && "basis" in s2 && s2.basis.at(-1)).toContain("No seasonal estimate is available");
    expect(s2 && "confidence" in s2 && s2.confidence).toBe("low");
  });

  it("a seasonal estimate for the month is used (December = index 11)", async () => {
    const monthly = Array.from({ length: 12 }, (_, i) => (i === 11 ? new Decimal("212.34") : null));
    m.seasonal.mockResolvedValue({
      plans: [{ kind: "electric", entityId: "ent-p", lineKey: "ent-p|t-elec", lineLabel: "x", monthly, confidence: "high", basis: "b", shortBasis: "From 3 years of bills.", replaceDraws: false }],
      failed: false,
    });
    const r = await call("t-elec");
    const s = r.ok && r.detail.suggestion.status === "ok" ? r.detail.suggestion.data : null;
    expect(s).toMatchObject({ kind: "seasonal", amountCents: 21_500, confidence: "high" });
  });

  it("the seasonal plans are not read for a line that is not seasonal", async () => {
    await call("t-groc");
    expect(m.seasonal).not.toHaveBeenCalled();
  });

  it("a line of another entity than the view is refused", async () => {
    const r = await call("t-groc", "personal", "ent-sv");
    expect(r).toEqual({ ok: false, error: NOT_IN_VIEW_MESSAGE });
    expect(m.txFindMany).not.toHaveBeenCalled();
  });

  it("a line no longer on the month's budget gets the stale message", async () => {
    expect(await call("t-util")).toEqual({ ok: false, error: STALE_DETAIL_MESSAGE });
  });

  it("All Entities view: the month read has no entity filter, the history start uses the line's entity", async () => {
    m.entity = null;
    m.txFindMany.mockResolvedValue([txRow("x1", "2026-12-02", "-60.00", "t-groc"), txRow("s1", "2026-12-03", "-7.00", "t-groc", "ent-sv", "Sudden Valley")]);
    const r = await call("t-groc", "taxes");
    expect(m.txFindMany.mock.calls[0]![0].where.entityId).toBeUndefined();
    expect(m.txFindFirst.mock.calls[0]![0].where).toEqual({ archivedAt: null, entityId: "ent-p" });
    expect(r.ok && r.detail.line.isAllEntities).toBe(true);
    const t = r.ok && r.detail.transactions.status === "ok" ? r.detail.transactions.data : null;
    expect(t?.totalCents).toBe(6_700);
    expect(t?.otherEntityNote).toContain("Sudden Valley");
  });

  it("All Entities view: lines are ordered as on the page (account nickname, then tag), so the first-wins owner of a shared tag matches", async () => {
    m.entity = null;
    // given in the opposite order: the page sorts "Alpha" (Sudden Valley) before "Zeta" (Personal), so Alpha owns t-groc
    m.rows = [
      budgetRow("t-groc", { id: "b-p", account: { nickname: "Zeta", entity: { name: "Personal" } } }),
      budgetRow("t-groc", { id: "b-sv", entityId: "ent-sv", accountId: "acc-sv", entity: { id: "ent-sv", name: "Sudden Valley", slug: "sudden-valley" }, account: { nickname: "Alpha", entity: { name: "Sudden Valley" } } }),
    ];
    m.txFindMany.mockResolvedValue([txRow("x1", "2026-12-02", "-60.00", "t-groc")]);
    const own = await call("t-groc", "taxes", "ent-p");
    expect(own.ok && own.detail.transactions.status === "ok" && own.detail.transactions.data.totalCents).toBe(0);
    const sv = await call("t-groc", "taxes", "ent-sv");
    expect(sv.ok && sv.detail.transactions.status === "ok" && sv.detail.transactions.data.totalCents).toBe(6_000);
  });

  it("an entity view filters the read by the entity and by the line's tag subtree, in the read window", async () => {
    await call("t-groc");
    const where = m.txFindMany.mock.calls[0]![0].where;
    expect(where.entityId).toBe("ent-p");
    expect(where.archivedAt).toBeNull();
    expect(where.tags).toEqual({ some: { tagId: { in: ["t-groc"] } } });
    expect(where.postedAt.gte.toISOString()).toBe("2025-09-13T00:00:00.000Z");
    expect(where.postedAt.lt.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("the transaction read selects no free text, mask or secret column", async () => {
    await call("t-groc");
    const select = JSON.stringify(m.txFindMany.mock.calls[0]![0].select);
    expect(select).not.toMatch(/description|notes|mask|plaidTransactionId|accessToken/);
  });

  it("a carried line gets the first-edit note from the planner's months", async () => {
    m.rows = [budgetRow("t-groc", { source: "carried", carriedFrom: "2026-10" })];
    m.firstEdit.mockResolvedValue({ saveMonths: { "ent-p": ["2026-11", "2026-12"] }, laterSavedMonths: {} });
    const r = await call("t-groc");
    expect(r.ok && r.detail.line.carriedFromLabel).toBe("October 2026");
    expect(r.ok && r.detail.line.carriedNote).toContain("saves the carried budget for 2 months (November 2026 to December 2026)");
  });

  it("linked recurring expenses: the suggestion names them and the line is recurring-linked", async () => {
    m.recurring = [{ tagId: "t-groc", amountCents: 2_000, frequency: "monthly" }, { tagId: "t-groc", amountCents: 500, frequency: "monthly" }];
    const r = await call("t-groc");
    expect(r.ok && r.detail.line.recurringLinked).toBe(true);
    expect(r.ok && r.detail.line.resolvedCents).toBe(2_500);
    const s = r.ok && r.detail.suggestion.status === "ok" ? r.detail.suggestion.data : null;
    expect(s && "message" in s && s.message).toContain("its 2 linked recurring expenses, $25.00 a month");
  });
});
