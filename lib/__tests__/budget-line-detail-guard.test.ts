// Source-reading guards for the /budgets line detail dialog: the action is authenticated and read-only and takes a
// locator, the loader is read-only with explicit selects, the pure modules stay pure, the client-safe ones stay
// client-safe, and the dialog uses the shared modal frame and the locator write path.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8").replace(/\r\n/g, "\n");
const code = (src: string) =>
  src
    .split("\n")
    .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*"))
    .join("\n");

describe("actions/budget-line-detail.ts", () => {
  const src = read("actions/budget-line-detail.ts");
  it("is a 'use server' file whose every export starts with requireAuth()", () => {
    expect(src.startsWith('"use server";')).toBe(true);
    const exported = src.split(/\nexport async function /).slice(1);
    expect(exported.length).toBe(1);
    for (const block of exported) {
      const body = block.slice(block.indexOf("{\n", block.indexOf(")")) + 2);
      expect(body.trimStart()).toMatch(/^await requireAuth\(\);/);
      const params = block.slice(block.indexOf("(") + 1, block.indexOf("{\n"));
      expect(params).not.toMatch(/\bbudgetId\b|\bid\s*:\s*string/);
    }
    for (const line of src.split("\n").filter((l) => l.startsWith("export "))) expect(line).toMatch(/^export async function /);
  });
  it("writes nothing and does not name the carry-forward or materialize modules", () => {
    expect(src).not.toMatch(/budget-carry-forward|budget-materialize/);
    expect(src).not.toMatch(/\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(|revalidatePath|auditLog/);
    expect(src).not.toMatch(/from "@\/lib\/db"/);
  });
});

describe("lib/budget-line-detail-build.ts", () => {
  const src = code(read("lib/budget-line-detail-build.ts"));
  it("is read-only with explicit selects and no auth", () => {
    expect(src).not.toMatch(/\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(|\$transaction|\$queryRaw|\$executeRaw/);
    expect(src).not.toMatch(/\binclude:/);
    expect(src).not.toMatch(/^"use server"/m);
    expect(src).not.toMatch(/requireAuth|next-auth|next\/cache|revalidatePath/);
    const calls = src.match(/\.(findMany|findFirst)\(\{[\s\S]*?\}\)/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const c of src.split(/\.(?:findMany|findFirst)\(/).slice(1)) expect(c.slice(0, 600), c.slice(0, 60)).toMatch(/select:/);
    expect(src).toMatch(/archivedAt: null/);
  });
  it("the per-account first-day read is one groupBy on non-archived rows of the line's entity, reading accountId / postedAt only", () => {
    const groups = src.split(/\.groupBy\(/).slice(1);
    expect(groups.length).toBe(1);
    const call = groups[0]!.slice(0, groups[0]!.indexOf("});"));
    expect(call).toMatch(/by: \["accountId"\]/);
    expect(call).toMatch(/where: \{ archivedAt: null, entityId: locator\.entityId \}/);
    expect(call).toMatch(/_min: \{ postedAt: true \}/);
    // no other aggregate and no other column
    expect(call).not.toMatch(/_max|_sum|_avg|_count|having|orderBy/);
    expect(call.replace(/accountId|postedAt|archivedAt|entityId|locator/g, "")).not.toMatch(/\b[a-z][A-Za-z]*Id\b|\bamount\b|\bpayee\b/);
  });
  it("never reads the Budget table itself and names no free-text, mask or secret column", () => {
    expect(src).not.toMatch(/\b(?:db|tx|prisma)\s*\.\s*budget\b/);
    expect(src).not.toMatch(/\bdescription\b|\bnotes\b|\bmask\b|plaidTransactionId|accessToken/);
    expect(src).toMatch(/loadEffectiveBudgetRows\(\{ periods: \[locator\.period\] \}\)/);
  });
  it("logs the error name only", () => {
    expect(src).not.toMatch(/err\.message|err\.stack/);
  });
});

describe("the pure modules", () => {
  it.each(["lib/budget-line-detail.ts", "lib/budget-suggestion.ts"])("%s has no database, auth, Next, clock or env", (f) => {
    const src = code(read(f));
    expect(src).not.toMatch(/from "@\/lib\/db"|from "@\/lib\/auth"|next\/|next-auth|server-only|"use server"/);
    expect(src).not.toMatch(/\bnew Date\(\)|Date\.now\(|process\.env|Math\.random/);
    expect(src).not.toMatch(/\.(findMany|findFirst|create|update|delete)\(/);
  });
});

describe("the client-safe modules", () => {
  it.each(["lib/budget-suggestion.ts", "lib/budget-line-detail-view.ts"])("%s has no runtime Prisma import and no server-only lib", (f) => {
    const src = read(f);
    expect(src).not.toMatch(/^import\s+(?!type\b)[^;]*from "@prisma\/client[^"]*"/m);
    expect(src).not.toMatch(/from "@\/lib\/(month-spend|month-spend-build|dashboard-drill-build|budget-line-detail|budget-line-detail-build|budget-effective|db)"/);
  });
  it("the view module imports only types", () => {
    const imports = [...read("lib/budget-line-detail-view.ts").matchAll(/^import (type )?[^;]*from "([^"]+)";/gm)];
    for (const [, isType, mod] of imports) expect(isType, mod).toBe("type ");
  });
});

describe("components/budgets/budget-line-detail-dialog.tsx", () => {
  const src = read("components/budgets/budget-line-detail-dialog.tsx");
  it("is a client component using the shared modal frame", () => {
    expect(src.startsWith('"use client";')).toBe(true);
    expect(src).toMatch(/className=\{MODAL_OVERLAY\}/);
    expect(src).toMatch(/modalPanelClass\(/);
  });
  it("applies a suggestion through the existing locator write path, never a Budget id", () => {
    // the amount applies to this month and every later month (owner request 2026-12-11)
    expect(src.replace(/\s+/g, " ")).toContain("updateBudgetLine( { entityId: locator.entityId, tagId: locator.tagId, period: locator.period }, centsToAmountString(suggestion.amountCents), { alsoLaterMonths: true } )");
    expect(src).not.toMatch(/budgetId|\bb\.id\b/);
  });
  it("does not import server-only modules or name the carry-forward / seasonal modules", () => {
    expect(src).not.toMatch(/seasonal-energy|budget-carry-forward|budget-materialize/);
    expect(src).not.toMatch(/from "@\/lib\/(month-spend|month-spend-build|dashboard-drill-build|budget-line-detail|budget-line-detail-build|budget-effective|db)"/);
    expect(src).not.toMatch(/parseFloat\(|\.toFixed\(/);
  });
});

describe("the /budgets wiring", () => {
  const client = read("components/budgets/budget-page-client.tsx");
  it("every line opens the dialog by its locator (entity + tag + the page's month)", () => {
    expect(client).toContain("locator={{ entityId: detail.entityId, tagId: detail.tagId, period }}");
    expect(client).toContain("bucket={bucket}");
    expect((client.match(/openDetail\(b, e\.currentTarget\)/g) ?? []).length).toBe(2);
    // the line NAME is the link (owner request 2026-12-11); there is no separate Details button
    expect(client).toMatch(/onClick=\{\(e\) => openDetail\(b, e\.currentTarget\)\}[^>]*>\s*\{depth > 0 \? \(tagShortNameById\.get\(b\.tagId\) \?\? b\.tagName\) : b\.tagName\}/);
    expect(client).not.toMatch(/>\s*Details\s*</);
    // the Spent button keeps its amount in the accessible name (screen readers hear the figure, not just "Details")
    expect(client).toMatch(/aria-label=\{`Details for \$\{b\.tagName\}: spent \$\{formatUSD\(Math\.abs\(b\.actualSpend\)\)\}`\}/);
  });
  it("the page passes the bucket and nothing else new", () => {
    expect(read("app/budgets/page.tsx")).toMatch(/bucket=\{bucket\}\n\s+\/>/);
  });
  it("InlineTagCell calls onSaved after the save and refresh", () => {
    const cell = read("components/transactions/inline-tag-cell.tsx");
    expect(cell).toMatch(/await updateTransactionTags\(transactionId, ids\);\n\s+router\.refresh\(\);\n\s+onSaved\?\.\(\);/);
  });
});
