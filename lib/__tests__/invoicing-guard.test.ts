import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Source-reading guard for the invoicing feature (plan 01-plan.md sections 8, 12, 13, 17). Pins, by reading the source:
//  1. only the store writes the invoicing tables; only the store + the read-only loaders reference them; nothing deletes or upserts
//     (the single exception: the lines of a DRAFT, after a same-transaction draft check); the timeline is append-only;
//  2. the pure modules stay pure (no DB, no next/*, no clock);
//  3. only lib/invoicing/tin-store.ts selects an encrypted column;
//  4. the tax engine, the AI reviewer, the ledger P&L and the advisor never import invoicing code, and the invoicing code imports
//     almost nothing from the tax side (the owner rule, the PDF text helpers, the ledger P&L);
//  5. the migration is purely additive (new tables only);
//  6. every server action starts with `await requireAuth()`, owner-only ones go through the owner rule;
//  7. the string "income" is never used as a GlCode type in the new code.

const root = process.cwd();
const cache = new Map<string, string>();
const read = (rel: string) => {
  let src = cache.get(rel);
  if (src === undefined) {
    src = readFileSync(join(root, rel), "utf8");
    cache.set(rel, src);
  }
  return src;
};
function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(join(root, dir))) return out;
  for (const ent of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === ".next" || ent.name === "__tests__") continue;
    const rel = `${dir}/${ent.name}`;
    if (ent.isDirectory()) walk(rel, out);
    else if (/\.(ts|tsx)$/.test(ent.name)) out.push(rel);
  }
  return out;
}
const SOURCE_FILES = ["app", "lib", "actions", "components"].flatMap((d) => walk(d));
const noComments = (src: string) =>
  src
    .split("\n")
    .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*"))
    .join("\n");

const PURE_FILES = [
  "lib/invoicing/constants.ts",
  "lib/invoicing/money.ts",
  "lib/invoicing/state.ts",
  "lib/invoicing/numbering.ts",
  "lib/invoicing/validate.ts",
  "lib/invoicing/tin.ts",
  "lib/invoicing/ar.ts",
  "lib/invoicing/ledger.ts",
  "lib/invoicing/accrual-pl.ts",
  "lib/invoicing/cash-basis.ts",
  "lib/invoicing/deposit-match.ts",
  "lib/invoicing/owner.ts",
  "lib/invoicing/entity-gate.ts",
  "lib/invoicing/items.ts",
  "lib/invoicing/gl-map.ts",
  "lib/invoicing/events.ts",
  "lib/invoicing/email.ts",
  "lib/invoicing/errors.ts",
  "lib/invoicing/cents.ts",
  "lib/invoicing/draft-input.ts",
  "lib/invoicing/pdf/model.ts",
  "lib/invoicing/pdf/filename.ts",
  // Phase 2
  "lib/invoicing/access-token.ts",
  "lib/invoicing/public-view.ts",
  "lib/invoicing/stripe/preflight.ts",
  "lib/invoicing/stripe/eligibility.ts",
  "lib/invoicing/stripe/checkout-params.ts",
  "lib/invoicing/stripe/apply-event.ts",
  "lib/invoicing/stripe/flags.ts",
  // Benchtop time import
  "lib/invoicing/benchtop/time-lines.ts",
  // Invoice reopen and re-issue
  "lib/invoicing/revision.ts",
];
const BUILD_FILES = [
  "lib/invoicing/gate-build.ts",
  "lib/invoicing/clients-build.ts",
  "lib/invoicing/catalog-build.ts",
  "lib/invoicing/documents-build.ts",
  "lib/invoicing/payments-build.ts",
  "lib/invoicing/pdf-build.ts",
  "lib/invoicing/pay-build.ts",
  "lib/invoicing/benchtop-build.ts",
  "lib/invoicing/revisions-build.ts",
];
const STORE_FILES = ["lib/invoicing/store.ts", "lib/invoicing/tin-store.ts"];
/** Phase 2 public surface (client view link, Stripe webhook, the token-gated public actions): in scope of the import and vocabulary guards. */
const PHASE2_PUBLIC_FILES = (f: string): boolean => f.startsWith("app/i/") || f === "app/api/stripe/webhook/route.ts" || f === "actions/public-invoice.ts";

const ACTION_FILES = [
  "actions/invoicing-setup.ts",
  "actions/clients.ts",
  "actions/reimbursable-items.ts",
  "actions/invoices.ts",
  "actions/billing-payments.ts",
  "actions/invoice-links.ts",
  "actions/benchtop-time.ts",
];
const MODEL_ACCESS = /\b(?:db|tx)\.(invoicingProfile|client|clientContact|reimbursableItem|billingDocument|billingLine|billingPayment|billingAllocation|billingEvent|billingAccessToken|stripeEvent|billingDocumentRevision)\b/;

describe("the files exist", () => {
  it.each([...PURE_FILES, ...BUILD_FILES, ...STORE_FILES, ...ACTION_FILES, "prisma/migrations/20261014000000_invoicing_core/migration.sql"])("%s", (f) => {
    expect(existsSync(join(root, f))).toBe(true);
  });
});

describe("only the store and the read-only loaders touch the invoicing tables", () => {
  it("db.<model> / tx.<model> appears only in the store, tin-store and the build files", () => {
    const users = SOURCE_FILES.filter((f) => MODEL_ACCESS.test(noComments(read(f)))).sort();
    for (const f of users) expect([...STORE_FILES, ...BUILD_FILES]).toContain(f);
  });
  it("no page, component, action or API route accesses the models directly", () => {
    const outside = SOURCE_FILES.filter((f) => /^(app|components|actions)\//.test(f));
    for (const f of outside) expect(MODEL_ACCESS.test(noComments(read(f))), f).toBe(false);
  });
  it("the loaders are read-only, select explicitly and carry no auth or cache calls", () => {
    for (const f of BUILD_FILES) {
      const src = noComments(read(f));
      expect(src, f).not.toMatch(/\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(|\$executeRaw|\$queryRaw|\$transaction/);
      expect(src, f).not.toMatch(/\binclude:/);
      expect(src, f).not.toMatch(/next\/cache|revalidatePath|requireAuth|next-auth/);
      expect(src, f).not.toMatch(/^"use server"/m);
    }
  });
  it("every loader that reads Transaction rows excludes archived ones", () => {
    for (const f of BUILD_FILES) {
      const src = noComments(read(f));
      const reads = [...src.matchAll(/db\.transaction\.findMany\(\{[\s\S]*?\}\)/g)].map((m) => m[0]);
      for (const r of reads) expect(r, f).toMatch(/archivedAt:\s*null/);
    }
  });
});

describe("the store keeps its promises", () => {
  const store = () => noComments(read("lib/invoicing/store.ts"));
  it("never upserts or deletes (single-row), and deleteMany is only the draft lines", () => {
    expect(store()).not.toMatch(/\.(delete|upsert)\(/);
    const deletes = [...store().matchAll(/(\w+)\.deleteMany\(/g)].map((m) => m[0]);
    expect(deletes).toEqual(["billingLine.deleteMany("]);
    expect(store()).not.toMatch(/\.billingDocument\.(delete|deleteMany)|\.billingPayment\.(delete|deleteMany)/);
  });
  it("the draft-lines function checks status = draft (or reopened, via its typed parameter) before it deletes, in the same transaction", () => {
    const src = store();
    const i = src.indexOf("async function replaceDraftLines");
    expect(i).toBeGreaterThan(-1);
    const body = src.slice(i, src.indexOf("\n}\n", i));
    // invoice-reopen-edit (deliberate update): the editable state is a parameter typed to exactly "draft" | "reopened", never issued / void
    expect(body).toMatch(/editable: "draft" \| "reopened"\)/);
    expect(body.indexOf("status: editable")).toBeGreaterThan(-1);
    expect(body.indexOf("status: editable")).toBeLessThan(body.indexOf("deleteMany"));
    expect(body).not.toMatch(/"issued"|"void"/);
  });
  it("BillingDocumentRevision is insert-only: no update, delete or upsert on it anywhere", () => {
    for (const f of SOURCE_FILES) expect(noComments(read(f)), f).not.toMatch(/billingDocumentRevision\.(update|updateMany|delete|deleteMany|upsert)\(/);
    expect([...store().matchAll(/billingDocumentRevision\.create\(/g)]).toHaveLength(1);
  });
  it("reopen saves the issued version and revokes every client link BEFORE the status flip, in ONE locked transaction", () => {
    const src = store();
    const i = src.indexOf("export async function reopenInvoice");
    expect(i).toBeGreaterThan(-1);
    const body = src.slice(i, src.indexOf("\n}\n", i));
    expect(body).toMatch(/\$transaction\(/);
    expect(body).toMatch(/FOR UPDATE/);
    const flip = body.indexOf("billingDocument.updateMany");
    expect(flip).toBeGreaterThan(-1);
    expect(body.indexOf("billingDocumentRevision.create")).toBeGreaterThan(-1);
    expect(body.indexOf("billingDocumentRevision.create")).toBeLessThan(flip);
    expect(body.indexOf("billingAccessToken.updateMany")).toBeGreaterThan(-1);
    expect(body.indexOf("billingAccessToken.updateMany")).toBeLessThan(flip);
    expect(body.indexOf("FOR UPDATE")).toBeLessThan(body.indexOf("billingDocumentRevision.create"));
  });
  it("discard changes (restoreIssuedVersion) locks the row, never touches the counter / number, and adds no revision row", () => {
    const src = store();
    const i = src.indexOf("export async function restoreIssuedVersion");
    expect(i).toBeGreaterThan(-1);
    const body = src.slice(i, src.indexOf("\n}\n", i));
    expect(body).toMatch(/FOR UPDATE/);
    expect(body).toMatch(/\$transaction\(/);
    expect(body).not.toMatch(/nextInvoiceNumber|InvoicingProfile|invoicingProfile|billingDocumentRevision\.create/);
    expect(body).not.toMatch(/\bnumber:|displayNumber:|issuedAt:|sentAt:|sendCount:/);
    const apply = src.slice(src.indexOf("async function applySnapshot"), src.indexOf("\n}\n", src.indexOf("async function applySnapshot")));
    expect(apply).toMatch(/replaceDraftLines\(tx, entityId, documentId, lines, "reopened"\)/);
    expect(apply).toMatch(/status: "reopened"/);
  });
  it("re-issue keeps the number: no counter, no number / displayNumber / issuedAt written, only a reopened invoice", () => {
    const src = store();
    const i = src.indexOf("export async function reissueInvoice");
    expect(i).toBeGreaterThan(-1);
    const body = src.slice(i, src.indexOf("\n}\n", i));
    expect(body).toMatch(/FOR UPDATE/);
    expect(body).not.toMatch(/nextInvoiceNumber|InvoicingProfile|invoicingProfile/);
    const upd = body.slice(body.indexOf("billingDocument.updateMany"));
    const call = upd.slice(0, upd.indexOf("});") + 3);
    expect(call).toMatch(/status: "reopened"/);
    const data = call.slice(call.indexOf("data:"));
    expect(data).toMatch(/status: "issued"/);
    expect(data).not.toMatch(/\bnumber:|displayNumber:|issuedAt:/);
  });
  it("BillingEvent is append-only: only create exists", () => {
    const src = store();
    expect(src).not.toMatch(/billingEvent\.(update|updateMany|delete|deleteMany|upsert)/);
    expect([...src.matchAll(/billingEvent\.create\(/g)]).toHaveLength(1);
  });
  it("the issue number is taken and the status flipped in ONE transaction, under the counter's row lock", () => {
    const src = store();
    const i = src.indexOf("export async function issueInvoice");
    const body = src.slice(i, src.indexOf("\n}\n", i));
    expect(body).toMatch(/\$transaction\(/);
    expect(body).toMatch(/UPDATE "InvoicingProfile" SET "nextInvoiceNumber" = "nextInvoiceNumber" \+ 1/);
    expect(body.indexOf("UPDATE \"InvoicingProfile\"")).toBeLessThan(body.indexOf("billingDocument.updateMany"));
    expect(body).toMatch(/status: "draft"/);
  });
  it("allocation writes lock the invoice (and payment) rows before they compute the sums", () => {
    const src = store();
    for (const fn of ["recordPayment", "allocateExisting", "deallocate", "voidInvoice"]) {
      const i = src.indexOf(`export async function ${fn}`);
      const body = src.slice(i, src.indexOf("\n}\n", i));
      expect(body, fn).toMatch(/FOR UPDATE/);
    }
  });
  it("never writes a bank Transaction (read and lock only)", () => {
    expect(store()).not.toMatch(/\.transaction\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/);
  });
  it("all the events pass the safe-payload guard", () => {
    expect(store()).toMatch(/assertSafeEventData\(/);
  });
});

describe("encrypted columns", () => {
  it("only tin-store.ts selects an encrypted column", () => {
    for (const f of SOURCE_FILES) {
      const src = noComments(read(f));
      if (f === "lib/invoicing/tin-store.ts") continue;
      expect(src, f).not.toMatch(/\b(einEncrypted|remitToEncrypted|benchtopKeyEncrypted)\s*:\s*true/);
    }
  });
  it("tin-store.ts is the only file that imports decrypt for invoicing columns", () => {
    for (const f of SOURCE_FILES.filter((x) => x.startsWith("lib/invoicing/") || x.startsWith("actions/") || x.startsWith("components/invoicing/"))) {
      if (f === "lib/invoicing/tin-store.ts") continue;
      if (!/invoic|clients\.ts|reimbursable|billing-payments/.test(f)) continue;
      expect(noComments(read(f)), f).not.toMatch(/\bdecrypt\b/);
    }
  });
});

describe("pure modules stay pure", () => {
  it.each(PURE_FILES.filter((f) => existsSync(join(root, f))))("%s has no DB, next/*, auth or clock", (f) => {
    const src = noComments(read(f));
    expect(src).not.toMatch(/from "@\/lib\/db"|from "next\/|from "@\/lib\/auth"|from "@prisma\/client"/);
    expect(src).not.toMatch(/Date\.now\(\)|new Date\(\)/);
    expect(src).not.toMatch(/^"use server"/m);
  });
});

describe("import direction", () => {
  const FORBIDDEN_TARGET = /["']@\/(lib\/invoicing|lib\/contractors|actions\/(invoicing-setup|clients|reimbursable-items|invoices|quotes|billing-payments|public-invoice|contractors|benchtop-time)|components\/(invoicing|contractors))/;
  it("the tax engine, the AI reviewer, tax computation, the ledger P&L and the advisor never import invoicing code", () => {
    const guarded = SOURCE_FILES.filter(
      (f) =>
        f.startsWith("lib/tax2025/") ||
        f.startsWith("lib/tax-review/") ||
        f.startsWith("lib/advisor/") ||
        f.startsWith("components/advisor/") ||
        /^lib\/tax-compute/.test(f) ||
        /^lib\/tax2025-/.test(f) ||
        /^actions\/tax-/.test(f) ||
        /^actions\/advisor/.test(f) ||
        f === "lib/reports.ts"
    );
    expect(guarded.length).toBeGreaterThan(20);
    for (const f of guarded) expect(FORBIDDEN_TARGET.test(noComments(read(f))), f).toBe(false);
  });
  it("the invoicing code imports from the tax side only the owner rule, the PDF text helpers and (Phase 1.12) the ledger P&L", () => {
    const mine = SOURCE_FILES.filter((f) => f.startsWith("lib/invoicing/") || f.startsWith("components/invoicing/") || ACTION_FILES.includes(f) || /^app\/business\/\[slug\]\/(invoices|clients|items|invoicing)\//.test(f) || f.startsWith("app/api/invoicing/") || PHASE2_PUBLIC_FILES(f));
    expect(mine.length).toBeGreaterThan(10);
    for (const f of ["app/i/[token]/page.tsx", "app/i/[token]/pdf/route.ts", "app/i/paid/page.tsx", "app/i/cancelled/page.tsx", "app/api/stripe/webhook/route.ts", "actions/public-invoice.ts"]) expect(mine, f).toContain(f);
    const ALLOWED = new Set(["@/lib/tax-year-close/closer", "@/lib/tax2025/pdf/safe-text", "@/lib/tax2025/pdf/winansi", "@/lib/tax-extraction-schema", "@/lib/reports"]);
    for (const f of mine) {
      const imports = [...noComments(read(f)).matchAll(/from "(@\/lib\/(?:tax[^"]*|reports))"/g)].map((m) => m[1]!);
      for (const imp of imports) expect(ALLOWED.has(imp), `${f} imports ${imp}`).toBe(true);
    }
  });
  it("the advisor tool count test is untouched: no invoicing tool is registered", () => {
    const registry = read("lib/advisor/tools/all-tools.ts");
    expect(registry).not.toMatch(/invoic|billing|contractor/i);
  });
});

describe("migration is additive", () => {
  const sql = () => read("prisma/migrations/20261014000000_invoicing_core/migration.sql");
  // Comments and the referential actions of foreign keys ("ON UPDATE CASCADE") are not statements.
  const code = () =>
    sql()
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n")
      .replace(/ON (DELETE|UPDATE) (CASCADE|RESTRICT|SET NULL)/g, "");
  it("contains only CREATE TABLE / CREATE INDEX / ALTER TABLE ADD CONSTRAINT for tables created in the same file", () => {
    expect(code()).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|INSERT)\b/i);
    const created = new Set([...code().matchAll(/CREATE TABLE "(\w+)"/g)].map((m) => m[1]));
    expect(created.size).toBe(9);
    for (const m of code().matchAll(/ALTER TABLE "(\w+)" (\w+)/g)) {
      expect(created.has(m[1]!), `ALTER of ${m[1]}`).toBe(true);
      expect(m[2]).toBe("ADD");
    }
    for (const m of code().matchAll(/CREATE (?:UNIQUE )?INDEX "[^"]+" ON "(\w+)"/g)) expect(created.has(m[1]!)).toBe(true);
  });
  it("has exactly the three hand-written CHECK constraints (positive amounts and a non-negative fee); no credit-memo source check remains", () => {
    expect([...code().matchAll(/ADD CONSTRAINT "(\w+_chk)"/g)].map((m) => m[1]).sort()).toEqual([
      "BillingAllocation_amount_positive_chk",
      "BillingPayment_amount_positive_chk",
      "BillingPayment_fee_nonnegative_chk",
    ]);
    expect(code()).not.toMatch(/one_source/);
  });
  it("has no credit-memo or estimate column, index or key anywhere, and BillingAllocation.paymentId is NOT NULL", () => {
    expect(code()).not.toMatch(/credit.?memo|creditMemo|appliesTo|[Ee]stimate/);
    expect(code()).toMatch(/"quotePrefix" TEXT NOT NULL DEFAULT 'Q-'/);
    expect(code()).toMatch(/"nextQuoteNumber" INTEGER NOT NULL/);
    expect(code()).toMatch(/"sourceQuoteId" TEXT/);
    const alloc = code().match(/CREATE TABLE "BillingAllocation" \(([\s\S]*?)\n\);/)![1]!;
    expect(alloc).toMatch(/"paymentId" TEXT NOT NULL/);
  });
  it("stores no secret column other than the encrypted ones, and nothing Stripe", () => {
    expect(code()).not.toMatch(/stripe/i);
    expect(code()).not.toMatch(/"(password|secret|apiKey)\w*"/i);
  });
});

describe("Phase 2 migration is additive (ek-consulting-stripe-pay-link)", () => {
  const sql = () => read("prisma/migrations/20261023000000_invoicing_stripe/migration.sql");
  const code = () =>
    sql()
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n")
      .replace(/ON (DELETE|UPDATE) (CASCADE|RESTRICT|SET NULL)/g, "");
  const statements = () =>
    code()
      .split(";")
      .map((x) => x.trim())
      .filter((x) => x !== "");
  it("has no DROP / DELETE / UPDATE / TRUNCATE / INSERT", () => {
    expect(code()).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|INSERT)\b/i);
  });
  it("creates exactly the two new tables", () => {
    expect([...code().matchAll(/CREATE TABLE "(\w+)"/g)].map((m) => m[1]).sort()).toEqual(["BillingAccessToken", "StripeEvent"]);
  });
  it("every ALTER targets a new table, or ADDs nullable / defaulted columns to InvoicingProfile or BillingPayment", () => {
    const created = new Set(["BillingAccessToken", "StripeEvent"]);
    for (const st of statements().filter((x) => x.startsWith("ALTER TABLE"))) {
      const m = /^ALTER TABLE "(\w+)" (\w+)/.exec(st)!;
      expect(m, st).not.toBeNull();
      if (created.has(m[1]!)) {
        expect(m[2]).toBe("ADD");
        continue;
      }
      expect(["InvoicingProfile", "BillingPayment"]).toContain(m[1]);
      const cols = st.split(/ADD COLUMN\s+/).slice(1).map((c) => c.replace(/,\s*$/, "").trim());
      expect(cols.length, st).toBeGreaterThan(0);
      expect(st.replace(/^ALTER TABLE "\w+" /, "").split(/,\s*\n?\s*/).every((part) => part.trim().startsWith("ADD COLUMN")), st).toBe(true);
      for (const c of cols) expect(/NOT NULL/.test(c) ? /DEFAULT/.test(c) : true, c).toBe(true);
    }
  });
  it("indexes only the new tables and the new BillingPayment column", () => {
    for (const m of code().matchAll(/CREATE (?:UNIQUE )?INDEX "[^"]+" ON "(\w+)"\(([^)]*)\)/g)) {
      if (m[1] === "BillingPayment") expect(m[2]).toBe('"stripePaymentIntentId"');
      else expect(["BillingAccessToken", "StripeEvent"]).toContain(m[1]);
    }
    expect(code()).toMatch(/CREATE UNIQUE INDEX "\w+" ON "BillingPayment"\("stripePaymentIntentId"\)/);
  });
  it("adds zero CHECK constraints, no secret-like column, and the two profile defaults", () => {
    expect(code()).not.toMatch(/_chk|CHECK \(/);
    const cols = [...code().matchAll(/"(\w+)" (?:TEXT|BOOLEAN|INTEGER|TIMESTAMP)/g)].map((m) => m[1]!);
    // A column that could hold a raw credential (a secret, an API key, a password or a raw token): only the token HASH is stored.
    for (const c of cols) expect(c, c).not.toMatch(/secret|apiKey|password|token$/i);
    expect(cols).toContain("tokenHash");
    expect(code()).toMatch(/"stripePayEnabled" BOOLEAN NOT NULL DEFAULT false/);
    expect(code()).toMatch(/"publicTokenTtlDays" INTEGER NOT NULL DEFAULT 90/);
  });
  it("is not applied by the coder (the header says so) and the core migration is not touched", () => {
    expect(sql()).toMatch(/NOT applied by the coder/);
    const core = read("prisma/migrations/20261014000000_invoicing_core/migration.sql")
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n");
    expect(core).not.toMatch(/stripe/i);
  });
});

describe("invoice revisions migration is additive (invoice-reopen-edit)", () => {
  const sql = () => read("prisma/migrations/20261207000000_invoice_revisions/migration.sql");
  const code = () =>
    sql()
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n")
      .replace(/ON (DELETE|UPDATE) (CASCADE|RESTRICT|SET NULL)/g, "");
  it("creates exactly one table, BillingDocumentRevision, and indexes / constrains only it", () => {
    expect([...code().matchAll(/CREATE TABLE "(\w+)"/g)].map((m) => m[1])).toEqual(["BillingDocumentRevision"]);
    for (const m of code().matchAll(/CREATE (?:UNIQUE )?INDEX "[^"]+" ON "(\w+)"/g)) expect(m[1]).toBe("BillingDocumentRevision");
    for (const m of code().matchAll(/ALTER TABLE "(\w+)" (\w+)/g)) {
      expect(m[1]).toBe("BillingDocumentRevision");
      expect(m[2]).toBe("ADD");
    }
    expect([...code().matchAll(/ADD CONSTRAINT "(\w+)" FOREIGN KEY/g)].map((m) => m[1]).sort()).toEqual([
      "BillingDocumentRevision_documentId_fkey",
      "BillingDocumentRevision_entityId_fkey",
      "BillingDocumentRevision_reopenedById_fkey",
    ]);
  });
  it("has no DROP / DELETE / UPDATE / TRUNCATE / INSERT and no CHECK", () => {
    expect(code()).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|INSERT)\b/i);
    expect(code()).not.toMatch(/_chk|CHECK \(/);
  });
  it("is not applied by the coder (the header says so) and the earlier invoicing migrations do not mention it", () => {
    expect(sql()).toMatch(/NOT applied by the coder/);
    for (const f of ["20261014000000_invoicing_core", "20261023000000_invoicing_stripe", "20261031000000_benchtop_time"]) {
      expect(read(`prisma/migrations/${f}/migration.sql`), f).not.toMatch(/BillingDocumentRevision/);
    }
  });
});

describe("no credit memos and no estimates (owner decisions 2026-10-16: quotes instead of estimates; credits are deposits applied to open invoices)", () => {
  const mine = () => SOURCE_FILES.filter((f) => f.startsWith("lib/invoicing/") || f.startsWith("components/invoicing/") || ACTION_FILES.includes(f) || /^app\/(business\/\[slug\]\/(invoices|clients|items|invoicing)|api\/invoicing)\//.test(f) || PHASE2_PUBLIC_FILES(f));
  it("the invoicing code (comments aside) never mentions a credit memo or an estimate", () => {
    expect(mine().length).toBeGreaterThan(20);
    for (const f of ["app/i/[token]/page.tsx", "app/api/stripe/webhook/route.ts", "actions/public-invoice.ts"]) expect(mine(), f).toContain(f);
    for (const f of mine()) expect(noComments(read(f)), f).not.toMatch(/credit[ _-]?memo|creditMemo|CreditMemo|estimate/i);
  });
  it("the invoicing models in schema.prisma have no credit-memo or estimate field, relation or index, and an allocation belongs to a payment only", () => {
    const schema = read("prisma/schema.prisma");
    const start = schema.indexOf("model InvoicingProfile {");
    const end = schema.indexOf("model BillingEvent {");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const models = schema
      .slice(start, schema.indexOf("\n}", end) + 2)
      .split("\n")
      .filter((l) => !l.trim().startsWith("//"))
      .join("\n");
    expect(models).not.toMatch(/credit[ _-]?memo|creditMemo|CreditMemo|appliesTo|estimate/i);
    expect(models).toMatch(/quotePrefix\s+String\s+@default\("Q-"\)/);
    expect(models).toMatch(/nextQuoteNumber\s+Int\s/);
    const alloc = /model BillingAllocation \{([\s\S]*?)\r?\n\}/.exec(models)![1]!;
    expect(alloc).toMatch(/paymentId\s+String\s/); // required, not String?
    expect(alloc).not.toMatch(/paymentId\s+String\?/);
  });
  it("the only document kinds are invoice and quote", () => {
    expect(noComments(read("lib/invoicing/constants.ts"))).toMatch(/DOCUMENT_KINDS = \["invoice", "quote"\] as const/);
  });
});

describe("real-PDF-render test files carry an explicit generous timeout (S3: the default 5 s flaked under load)", () => {
  const LISTED = ["lib/__tests__/invoicing-pdf-template.test.ts", "lib/__tests__/invoicing-pdf.test.ts", "lib/__tests__/invoicing-stripe-pdf.test.ts", "lib/__tests__/invoicing-tester-pdf.test.ts", "lib/__tests__/invoicing-tester-r2-pdf.test.ts", "lib/__tests__/invoicing-tester-r3-pdf.test.ts"];
  it.each(LISTED)("%s", (f) => {
    const m = read(f).match(/vi\.setConfig\(\{ testTimeout: ([\d_]+) \}\)/);
    expect(m, `${f} must call vi.setConfig({ testTimeout: ... })`).not.toBeNull();
    expect(Number(m![1]!.replace(/_/g, ""))).toBeGreaterThanOrEqual(30_000);
  });
  it("any other test file that renders a real invoice PDF is on the list above", () => {
    const files = readdirSync(join(root, "lib/__tests__"))
      .filter((n) => /\.test\.tsx?$/.test(n))
      .map((n) => `lib/__tests__/${n}`)
      .filter((f) => /renderInvoicePdf\(/.test(readFileSync(join(root, f), "utf8")));
    expect(files.sort()).toEqual(LISTED);
  });
});

describe("the string income is never a GlCode type in the new code", () => {
  it('no "income" literal in the invoicing files', () => {
    const mine = SOURCE_FILES.filter((f) => f.startsWith("lib/invoicing/") || f.startsWith("components/invoicing/") || ACTION_FILES.includes(f));
    for (const f of mine) expect(noComments(read(f)), f).not.toMatch(/["'`]income["'`]/);
  });
});

describe("middleware", () => {
  // Phase 2 (ek-consulting-stripe-pay-link) deliberately made EXACTLY two invoicing paths public: the client's link "/i" (gated by its
  // token on every request) and the Stripe webhook (gated by the signature). Anything else added to the list fails here.
  it("PUBLIC_PATHS is exactly the nine pre-Phase-2 entries plus /i and /api/stripe/webhook", () => {
    const mw = read("middleware.ts");
    const list = /const PUBLIC_PATHS = \[([^\]]*)\]/.exec(mw)?.[1] ?? "";
    const entries = [...list.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    expect(entries).toEqual(["/login", "/forgot-password", "/reset-password", "/privacy", "/terms", "/offline", "/queue", "/api/logo", "/api/favicon", "/api/cron", "/i", "/api/stripe/webhook"]);
  });
});

describe("server actions", () => {
  it.each(ACTION_FILES)("%s: 'use server' and every export starts with await requireAuth()", (f) => {
    const src = read(f);
    expect(src.trimStart().startsWith('"use server"')).toBe(true);
    // The body opens at the first line that ends with "{": signatures are kept on one line.
    const exports = [...src.matchAll(/export async function (\w+)[^\n]*\{\n\s*([^\n]*)/g)];
    expect(exports.length).toBeGreaterThan(0);
    for (const m of exports) expect(m[2], `${f}: ${m[1]}`).toMatch(/await requireAuth\(\)/);
    // No model access in an action; no hard delete anywhere.
    expect(noComments(src)).not.toMatch(MODEL_ACCESS);
    expect(noComments(src)).not.toMatch(/\.(delete|deleteMany|upsert)\(/);
  });
  // Owner decision 2026-10-16: Eva (and any other signed-in non-owner) has READ-ONLY access to the invoicing suite. EVERY exported action
  // must therefore call the owner rule before it does any work. The allow-list of exports that may skip it is deliberately empty today:
  // an entry would have to be a pure read that returns no secret, and adding one is a reviewed change to this test.
  const READ_ONLY_EXPORTS: string[] = [];
  const exportedBodies = (file: string): { name: string; body: string }[] => {
    const src = noComments(read(file));
    const out: { name: string; body: string }[] = [];
    const re = /export async function (\w+)/g;
    for (const m of src.matchAll(re)) {
      const start = m.index!;
      const next = src.indexOf("\nexport ", start + 10);
      out.push({ name: m[1]!, body: src.slice(start, next === -1 ? undefined : next) });
    }
    return out;
  };
  it("the read-only allow-list is tiny", () => {
    expect(READ_ONLY_EXPORTS.length).toBeLessThanOrEqual(2);
  });
  it.each(ACTION_FILES)("%s: EVERY export calls the owner rule before it reads or writes anything (non-owners are read-only)", (f) => {
    const fns = exportedBodies(f);
    expect(fns.length).toBeGreaterThan(0);
    for (const { name, body } of fns) {
      if (READ_ONLY_EXPORTS.includes(`${f}:${name}`)) continue;
      const gate = body.indexOf("requireInvoicingOwner(");
      expect(gate, `${f}: ${name} must call requireInvoicingOwner`).toBeGreaterThan(-1);
      for (const work of [/\bstore\./, /await load\w+\(/, /await read\w+\(/, /await uploadLogoFile\(/, /\.arrayBuffer\(/]) {
        const w = body.search(work);
        if (w !== -1) expect(gate, `${f}: ${name} reaches ${work} before the owner gate`).toBeLessThan(w);
      }
    }
  });
  it("every allow-listed read-only export exists and writes nothing", () => {
    for (const entry of READ_ONLY_EXPORTS) {
      const [f, name] = entry.split(":") as [string, string];
      const fn = exportedBodies(f).find((x) => x.name === name);
      expect(fn, entry).toBeDefined();
      expect(fn!.body, entry).not.toMatch(/\bstore\./);
    }
  });
  it("the owner rule is fail-closed: an unidentifiable owner means nobody, and the refusal text says non-owners can only view", () => {
    const src = noComments(read("lib/invoicing/gate-build.ts"));
    expect(src).toMatch(/throw new InvoicingRefusal\(r\.reason \?\? "Only the owner can do this\."\)/);
    expect(read("lib/invoicing/owner.ts")).toMatch(/can only VIEW/);
  });
  it("every action resolves the entity through the gate (slug allow-list + profile row)", () => {
    for (const f of ACTION_FILES) {
      expect(noComments(read(f)), f).toMatch(/requireInvoicingEntity(?:ForSetup)?\(/);
    }
  });
});

describe("the PDF route", () => {
  it("starts with auth() -> 401 before anything else, is gated and never cached", () => {
    const f = "app/api/invoicing/[id]/pdf/route.ts";
    expect(existsSync(join(root, f))).toBe(true);
    const src = noComments(read(f));
    const g = src.indexOf("export async function GET");
    const body = src.slice(g);
    expect(body.indexOf("await auth()")).toBeGreaterThan(-1);
    expect(body.indexOf("await auth()")).toBeLessThan(body.indexOf("loadInvoicePdfSource"));
    expect(body).toMatch(/401/);
    expect(src).toMatch(/private, no-store/);
  });
});

describe("the scoped text exceptions", () => {
  it("sanitizeWinAnsi (the safeText bypass) is used in exactly one place in the invoicing code: the bank-text line cleaner", () => {
    const mine = SOURCE_FILES.filter((f) => f.startsWith("lib/invoicing/") || ACTION_FILES.includes(f) || f.startsWith("components/invoicing/"));
    const users = mine.filter((f) => /\bsanitizeWinAnsi\(/.test(noComments(read(f))));
    expect(users).toEqual(["lib/invoicing/pdf/render.ts"]);
    const src = noComments(read("lib/invoicing/pdf/render.ts"));
    expect([...src.matchAll(/sanitizeWinAnsi\(/g)]).toHaveLength(1);
    expect(src).toMatch(/function sanitizeBankLine\(raw: string\): string \{\s*return sanitizeWinAnsi\(raw\);/);
    expect(src).toMatch(/bankLines: input\.remit\.bankLines\.map\(sanitizeBankLine\)/);
  });
  it("safeText and the TY2025 PDF helpers are untouched by this feature (still refuse SSN-like text)", () => {
    const src = noComments(read("lib/tax2025/pdf/safe-text.ts"));
    expect(src).toMatch(/containsSsnLikeText\(raw\)/);
    expect(src).not.toMatch(/invoic/i);
  });
});

describe("W-9 documents are never extracted", () => {
  it("the explicit never-extract list contains w9 and isExtractableDocType refuses it", () => {
    const src = read("lib/document-extraction-state.ts");
    expect(src).toMatch(/NEVER_EXTRACT_DOC_TYPES = \["w9"\]/);
    expect(src).toMatch(/NEVER_EXTRACT_DOC_TYPES as readonly string\[\]\)\.includes\(docType\)\) return false/);
    expect(read("actions/documents.ts")).toMatch(/isExtractableDocType\(doc\.docType\)/);
  });
});

describe("client components import only client-safe modules", () => {
  // A "use client" component pulls in everything it imports (except server actions, which become RPC stubs). A value import of the DB,
  // auth, encryption, Prisma or a node built-in anywhere in that graph breaks `next build` for the browser bundle.
  const FORBIDDEN = /^(@\/lib\/db|@\/lib\/auth|@\/lib\/encrypt|@prisma\/client|next\/headers|next\/cache|pdf-lib|node:.*|fs|crypto|path)$/;
  const resolve = (spec: string): string | null => {
    if (!spec.startsWith("@/")) return null;
    for (const ext of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
      const rel = spec.slice(2) + ext;
      if (existsSync(join(root, rel))) return rel;
    }
    return null;
  };
  const valueImports = (src: string): string[] =>
    [...src.matchAll(/^import\s+(?!type\b)([^;]*?)\sfrom\s+"([^"]+)";/gm)].map((m) => m[2]!).concat([...src.matchAll(/^import\s+"([^"]+)";/gm)].map((m) => m[1]!));
  const clientFiles = SOURCE_FILES.filter((f) => f.startsWith("components/invoicing/") && /^["']use client["']/.test(read(f).trimStart()));
  it("there are client components to check", () => expect(clientFiles.length).toBeGreaterThanOrEqual(6));
  it.each(clientFiles)("%s: no server-only module in its value-import graph", (f) => {
    const seen = new Set<string>();
    const walkGraph = (file: string, via: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const spec of valueImports(noComments(read(file)))) {
        expect(FORBIDDEN.test(spec), `${via} -> ${spec}`).toBe(false);
        if (spec.startsWith("@/actions/")) continue; // a server action is an RPC stub on the client
        const next = resolve(spec);
        if (next) walkGraph(next, `${via} -> ${next}`);
      }
    };
    walkGraph(f, f);
  });
});
