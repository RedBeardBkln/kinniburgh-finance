// The /budgets line detail payload (built on the server by lib/budget-line-detail.ts, loaded on demand by
// actions/budget-line-detail.ts). CLIENT-SAFE: plain strings, integer cents and booleans only; no Decimal, no Date, no
// account number or mask, no database or server import. Small display helpers live here too.
import type { Suggestion } from "@/lib/budget-suggestion";

export type { Suggestion } from "@/lib/budget-suggestion";

/** A section that could not be computed says so ("Unavailable" + why); it never shows a made-up figure. */
export type SectionState<T> = { status: "ok"; data: T } | { status: "unavailable"; message: string };

export interface DetailRow {
  id: string;
  /** YYYY-MM-DD calendar day. */
  day: string;
  /** Transfer labels are already redacted (no account digits). */
  payee: string;
  account: string;
  /** The entity, shown only in the All Entities view; null otherwise. */
  entity: string | null;
  /** Spend sign: positive = spent, negative = refund. */
  cents: number;
  refund: boolean;
  pending: boolean;
  tagIds: string[];
  tagPaths: string[];
}

export interface DetailGroup {
  lineId: string;
  lineLabel: string;
  depth: number;
  /** Own spend for a line without nested lines, own + nested for a parent (as the dashboard shows it). */
  subtotalCents: number;
  includesNested: boolean;
  rows: DetailRow[];
}

export interface DetailTransactions {
  groups: DetailGroup[];
  /** The line's Spent (rolled) for the month. */
  totalCents: number;
  /** The listed rows added up, once per (line, transaction). */
  rowsSumCents: number;
  reconciles: boolean;
  pendingCount: number;
  /** Rows tagged in this category that are not spending (transfers, card payments, loan-account rows, income). */
  notCountedCount: number;
  /** All Entities view: how much of the figure comes from other entities' transactions; null otherwise. */
  otherEntityNote: string | null;
}

export type DetailCadence = "week" | "two_weeks" | "month";

export interface DetailAverage {
  startDay: string;
  endDay: string;
  days: number;
  shortHistory: boolean;
  historyStartDay: string;
  totalCents: number;
  perCadenceCents: number;
  cadence: DetailCadence;
  monthlyCents: number;
  lumpy: boolean;
}

export type DetailAverageSection = DetailAverage | { none: true; message: string };

export interface DetailYoyAvailable {
  kind: "available";
  /** YYYY-MM-DD: the line entity's tracked history start, shown as "Tracked since ..." beside the figures. */
  historyStartDay: string;
  currentLabel: string;
  /** null = the month has not started yet. */
  currentCents: number | null;
  priorLabel: string;
  priorCents: number;
  deltaCents: number | null;
  /** Whole percent; null when last year was zero or a net refund, or there is no current figure. */
  pct: number | null;
  changeText: string;
  last90: { label: string; currentCents: number; priorCents: number; deltaCents: number; pct: number | null; changeText: string } | null;
}

/** `note` (optional, muted): why the comparison waits longer than the entity's history start (no account number). */
export type DetailYoy = DetailYoyAvailable | { kind: "not_yet"; message: string; note?: string };

export interface BudgetLineDetail {
  line: {
    entityId: string;
    tagId: string;
    period: string;
    periodLabel: string;
    /** Full tag path. */
    label: string;
    shortName: string;
    accountName: string;
    entityName: string;
    isAllEntities: boolean;
    frequency: string;
    resolvedCents: number;
    rawCents: number | null;
    hasChildren: boolean;
    recurringLinked: boolean;
    carriedFromLabel: string | null;
    /** What a first change saves, for a carried line (same wording as the dashboard); null otherwise. */
    carriedNote: string | null;
  };
  transactions: SectionState<DetailTransactions>;
  average: SectionState<DetailAverageSection>;
  yearOverYear: SectionState<DetailYoy>;
  suggestion: SectionState<Suggestion>;
  /** The 6 complete months before the current one, oldest first; null cents = not fully tracked. */
  monthsChecked: { label: string; cents: number | null }[];
}

export type BudgetLineDetailResult = { ok: true; detail: BudgetLineDetail } | { ok: false; error: string };

// ---------------------------------------------------------------------------------------------------------------------
// Display helpers

/** "a week" / "every two weeks" / "a month". */
export function cadencePhrase(c: DetailCadence): string {
  return c === "week" ? "a week" : c === "two_weeks" ? "every two weeks" : "a month";
}

/** "+12%" / "-5%" / "0%"; empty for null. */
export function percentText(pct: number | null): string {
  if (pct === null) return "";
  return `${pct > 0 ? "+" : ""}${pct}%`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-03-04" -> "Mar 4, 2026" (plain text parts, no time zone). */
export function longDay(day: string): string {
  const name = MONTHS[Number(day.slice(5, 7)) - 1];
  return name ? `${name} ${Number(day.slice(8, 10))}, ${day.slice(0, 4)}` : day;
}
