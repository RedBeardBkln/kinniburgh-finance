"use server";

import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { isLumpSumFrequency, isValidAnnualDay } from "@/lib/annual-bill";
import { currentPeriodNY } from "@/lib/month-spend";
import {
  addChangesEarlierMonth,
  effectiveLineAt,
  formatPeriodLabel,
  isTooFarAhead,
  planAddToLaterMonths,
  toLaterCreateRows,
} from "@/lib/budget-materialize";
import {
  BUDGET_TX_OPTIONS,
  BudgetRefusal,
  STALE_LINE_MESSAGE,
  TOO_FAR_AHEAD_MESSAGE,
  endLine,
  entitiesHoldingTag,
  lineIsInView,
  lockBudgetWrites,
  materializeForEdit,
  readBudgetRowsForWrite,
  saveLaterAdds,
  type BudgetWriteRow,
} from "@/lib/budget-materialize-build";

// Every Budget action names a line by a LOCATOR { entityId, tagId, period } and never by a Budget id: a month with no
// row of its own shows carried lines (the carry-forward view) whose ids are synthetic, and the first change in such a
// month saves the whole carried set as real rows in the SAME transaction as the change (copy-on-first-edit,
// lib/budget-materialize*.ts). Each write runs in one interactive transaction that takes a global advisory lock first,
// so a double click or two tabs cannot create or overwrite anything twice.

async function requireAuth(): Promise<{ id: string }> {
  const session = await auth();
  const id = session?.user?.id;
  if (!id) throw new Error("Unauthorized");
  return { id };
}

const PERIOD_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

const LocatorSchema = z.object({
  entityId: z.string().uuid(),
  tagId: z.string().uuid(),
  period: z.string().regex(PERIOD_PATTERN),
});

export type BudgetLineLocator = z.infer<typeof LocatorSchema>;

const UpdateSchema = z.object({
  budgeted: z
    .string()
    .trim()
    .regex(/^(\d+(\.\d{1,2})?)?$/, "Must be blank (to auto-sum nested lines) or a positive dollar amount (e.g. 217.00)")
    .optional(),
});

/** Runs the body inside one interactive transaction, lock first. A BudgetRefusal rolls everything back as a plain error. */
async function inBudgetTransaction<T>(
  body: (tx: Prisma.TransactionClient, rows: BudgetWriteRow[]) => Promise<T>
): Promise<T | { error: string }> {
  try {
    return await db.$transaction(async (tx) => {
      await lockBudgetWrites(tx);
      const rows = await readBudgetRowsForWrite(tx);
      return body(tx, rows);
    }, BUDGET_TX_OPTIONS);
  } catch (err) {
    if (err instanceof BudgetRefusal) return { error: err.message };
    throw err;
  }
}

function tooFarAhead(period: string): boolean {
  return isTooFarAhead(period, currentPeriodNY(new Date()));
}

const UpdateLineOptionsSchema = z
  .object({
    /**
     * Also set the same amount on this line's rows in every LATER month that has one (the server finds them inside the
     * lock; the client never names months). Months after the latest saved one and empty in-between months already
     * follow the edited month through carry-forward; a later month where the line was ended has no row and stays ended.
     */
    alsoLaterMonths: z.boolean().optional(),
  })
  .strict();

export async function updateBudgetLine(
  locator: BudgetLineLocator,
  budgeted: string,
  options?: { alsoLaterMonths?: boolean }
): Promise<{ success: true; laterMonthsUpdated?: number } | { error: string }> {
  const user = await requireAuth();

  const loc = LocatorSchema.safeParse(locator);
  if (!loc.success) return { error: "Invalid budget line" };
  const parsed = UpdateSchema.safeParse({ budgeted });
  if (!parsed.success) {
    return { error: parsed.error.errors[0]?.message ?? "Invalid amount" };
  }
  const opts = UpdateLineOptionsSchema.safeParse(options ?? {});
  if (!opts.success) return { error: "Invalid options" };
  const alsoLaterMonths = opts.data.alsoLaterMonths === true;
  if (tooFarAhead(loc.data.period)) return { error: TOO_FAR_AHEAD_MESSAGE };

  const budgetedDecimal = parsed.data.budgeted ? new Prisma.Decimal(parsed.data.budgeted) : null;

  const result = await inBudgetTransaction(async (tx, rows) => {
    if (!lineIsInView(rows, loc.data)) throw new BudgetRefusal(STALE_LINE_MESSAGE);
    await materializeForEdit(tx, user.id, rows, loc.data.entityId, loc.data.period);
    const current = await tx.budget.findUnique({
      where: { tagId_entityId_period: { tagId: loc.data.tagId, entityId: loc.data.entityId, period: loc.data.period } },
      select: { id: true },
    });
    if (!current) throw new BudgetRefusal(STALE_LINE_MESSAGE);
    await tx.budget.update({ where: { id: current.id }, data: { budgeted: budgetedDecimal } });
    if (!alsoLaterMonths) return { success: true as const };
    // Same line, same entity, every later saved month (rows only: a month without the line keeps it ended).
    const later = await tx.budget.updateMany({
      where: { entityId: loc.data.entityId, tagId: loc.data.tagId, period: { gt: loc.data.period } },
      data: { budgeted: budgetedDecimal },
    });
    return { success: true as const, laterMonthsUpdated: later.count };
  });

  if ("success" in result) revalidateAll();
  return result;
}

// ── Annual-frequency validation ───────────────────────────────────────────────

const AMOUNT_DUE_REGEX = /^\d+(\.\d{1,2})?$/;

/**
 * An annual, semi-annual or quarterly line needs a due month + day, the amount due, and a monthly set-aside
 * (the budget amount) — without the set-aside there is nothing accruing to check.
 * Returns an error message, or null when valid. Callers pass the EFFECTIVE values
 * (after merging with what's already stored on an update).
 */
function annualScheduleError(v: {
  payMonth: number | null | undefined;
  payDay: number | null | undefined;
  annualAmountDue: string | null | undefined;
  budgeted: string | null | undefined;
}): string | null {
  if (v.payMonth == null || v.payDay == null) return "Due month and day are required for an annual, semi-annual or quarterly budget line";
  if (!isValidAnnualDay(v.payMonth, v.payDay)) return "That day does not exist in the selected month";
  if (!v.annualAmountDue || !AMOUNT_DUE_REGEX.test(v.annualAmountDue) || new Prisma.Decimal(v.annualAmountDue).lte(0)) {
    return "Amount due is required for an annual, semi-annual or quarterly budget line (e.g. 4200.00)";
  }
  if (!v.budgeted || new Prisma.Decimal(v.budgeted).lte(0)) {
    return "A monthly budget amount is required for an annual, semi-annual or quarterly line — it is the amount set aside each month";
  }
  return null;
}

// ── Internal helper ───────────────────────────────────────────────────────────

async function upsertBudgetBill(
  tx: Prisma.TransactionClient,
  tagId: string,
  entityId: string,
  accountId: string,
  budgeted: string | null,
  payDay: number | null,
  frequency: string,
  payDayOfWeek: number | null,
  biweeklyAnchorDate: Date | null,
  payMonth: number | null,
  annualAmountDue: string | null
) {
  const tag = await tx.tag.findUnique({ where: { id: tagId } });
  if (!tag) return;

  const expectedAmount = budgeted ? new Prisma.Decimal(budgeted) : null;
  const isLumpSum = isLumpSumFrequency(frequency);
  // For an annual bill, expectedAmount stays the MONTHLY set-aside (same
  // convention as every other frequency) and annualBudget holds the total due.
  const annualBudget = isLumpSum && annualAmountDue ? new Prisma.Decimal(annualAmountDue) : undefined;

  await tx.scheduledBill.upsert({
    where: { budgetTagId_budgetEntityId: { budgetTagId: tagId, budgetEntityId: entityId } },
    create: {
      accountId,
      entityId,
      payee: tag.shortName,
      amountType: "static",
      expectedAmount,
      autopayDay: payDay,
      frequency,
      payDayOfWeek,
      biweeklyAnchorDate,
      payMonth: isLumpSum ? payMonth : null,
      ...(annualBudget && { annualBudget }),
      budgetTagId: tagId,
      budgetEntityId: entityId,
      active: true,
    },
    update: {
      accountId,
      expectedAmount,
      autopayDay: payDay,
      frequency,
      payDayOfWeek,
      biweeklyAnchorDate,
      payMonth: isLumpSum ? payMonth : null,
      ...(annualBudget && { annualBudget }),
      // An annual/semi-annual/quarterly bill is paid in one lump on its due date; an accrued-type
      // bill would ignore that schedule, so the line's choice wins.
      ...(isLumpSum && { amountType: "static" }),
      active: true,
    },
  });
}

function revalidateAll() {
  revalidatePath("/budgets");
  revalidatePath("/envelope");
  revalidatePath("/forecast");
  // The dashboard reads the same effective rows.
  revalidatePath("/");
}

// ── Create ────────────────────────────────────────────────────────────────────

const CreateSchema = z.object({
  tagId: z.string().uuid(),
  entityId: z.string().uuid(),
  accountId: z.string().uuid(),
  period: z.string().regex(PERIOD_PATTERN),
  budgeted: z
    .string()
    .trim()
    .regex(/^(\d+(\.\d{1,2})?)?$/, "Must be blank (to auto-sum nested lines) or a positive dollar amount (e.g. 217.00)")
    .optional(),
  payDay: z.number().int().min(1).max(31).optional(),
  frequency: z.enum(["monthly", "weekly", "biweekly", "annual", "semiannual", "quarterly"]).optional(),
  payDayOfWeek: z.number().int().min(0).max(6).nullable().optional(),
  biweeklyAnchorDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  payMonth: z.number().int().min(1).max(12).nullable().optional(),
  annualAmountDue: z.string().trim().nullable().optional(),
  /**
   * Also create the line in every later month that has rows and lacks it (the server re-derives the months inside the
   * lock; the client never sends them). Absent or false = only the chosen month.
   */
  alsoAddToLaterMonths: z.boolean().optional(),
})
  .refine((data) => data.frequency !== "weekly" || data.payDayOfWeek != null, {
    message: "Day of week is required for a weekly budget line",
    path: ["payDayOfWeek"],
  })
  .refine(
    (data) =>
      data.frequency !== "biweekly" ||
      (data.payDayOfWeek != null && data.biweeklyAnchorDate != null),
    {
      message: "Day of week and anchor date are required for a biweekly budget line",
      path: ["biweeklyAnchorDate"],
    }
  )
  .superRefine((data, ctx) => {
    if (!isLumpSumFrequency(data.frequency)) return;
    const message = annualScheduleError({
      payMonth: data.payMonth,
      payDay: data.payDay,
      annualAmountDue: data.annualAmountDue,
      budgeted: data.budgeted,
    });
    if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  });

export async function createBudget(
  input: z.infer<typeof CreateSchema>
): Promise<{ success: true; laterMonthsAdded?: number } | { error: string }> {
  const user = await requireAuth();

  const parsed = CreateSchema.safeParse(input);
  if (!parsed.success) {
    return { error: parsed.error.errors[0]?.message ?? "Invalid input" };
  }

  const {
    tagId,
    entityId,
    accountId,
    period,
    budgeted,
    payDay,
    frequency,
    payDayOfWeek,
    biweeklyAnchorDate,
    payMonth,
    annualAmountDue,
    alsoAddToLaterMonths,
  } = parsed.data;
  if (tooFarAhead(period)) return { error: TOO_FAR_AHEAD_MESSAGE };

  const budgetedDecimal = budgeted ? new Prisma.Decimal(budgeted) : null;
  const effectiveFrequency = frequency ?? "monthly";
  const effectivePayDayOfWeek = payDayOfWeek ?? null;
  const effectiveBiweeklyAnchorDate = biweeklyAnchorDate ? new Date(biweeklyAnchorDate) : null;
  const isLumpSum = isLumpSumFrequency(effectiveFrequency);
  const effectivePayMonth = isLumpSum ? payMonth ?? null : null;
  const effectiveAnnualAmountDue = isLumpSum && annualAmountDue ? new Prisma.Decimal(annualAmountDue) : null;

  const result = await inBudgetTransaction(async (tx, rows) => {
    // A tag can only be budgeted by one entity per period, household-wide — the UI's Add Budget Line dropdown already
    // hides tags used by ANY entity this period, but that's just a filtered list; enforce it here too so a stale
    // dropdown or a direct call can't create a cross-entity duplicate. The check reads the EFFECTIVE view (a carried
    // line counts, exactly like on the screen), inside the lock.
    const holders = entitiesHoldingTag(rows, tagId, period);
    if (holders.length > 0) {
      if (holders.includes(entityId)) throw new BudgetRefusal("This tag already has a budget line this period.");
      const other = await tx.entity.findUnique({ where: { id: holders[0] as string }, select: { name: true } });
      throw new BudgetRefusal(`This tag already has a budget line under ${other?.name ?? "another entity"} this period.`);
    }

    // Adding (or re-adding) a line must change nothing but its own month onward.
    const loc = { entityId, tagId, period };
    const touched = addChangesEarlierMonth(rows, loc);
    if (touched) {
      throw new BudgetRefusal(
        `Adding this line here would also make it appear in ${formatPeriodLabel(touched)}, an earlier month that has no budget lines. Add it to that month first, or choose that month instead.`
      );
    }

    // "Also add to later saved months": the target months are derived here, from the rows read inside the lock, with
    // the same planner as the /budgets preview. The line then also lands on those rows, so the earlier-month rule is
    // checked again with them.
    const later = alsoAddToLaterMonths ? planAddToLaterMonths(rows, loc) : null;
    if (later && later.months.length > 0) {
      const touchedWithLater = addChangesEarlierMonth(rows, loc, later.months);
      if (touchedWithLater) {
        throw new BudgetRefusal(
          `Adding this line here would also make it appear in ${formatPeriodLabel(touchedWithLater)}, an earlier month that has no budget lines. Add it to that month first, choose that month instead, or untick 'Also add to later saved months'.`
        );
      }
    }

    await materializeForEdit(tx, user.id, rows, entityId, period);

    await tx.budget.create({
      data: {
        tagId,
        entityId,
        accountId,
        period,
        budgeted: budgetedDecimal,
        payDay: payDay ?? null,
        frequency: effectiveFrequency,
        payDayOfWeek: effectivePayDayOfWeek,
        biweeklyAnchorDate: effectiveBiweeklyAnchorDate,
        payMonth: effectivePayMonth,
        annualAmountDue: effectiveAnnualAmountDue,
      },
    });

    let laterMonthsAdded = 0;
    if (later && later.months.length > 0) {
      const saved = await saveLaterAdds(
        tx,
        user.id,
        loc,
        toLaterCreateRows(loc, later.months, {
          accountId,
          budgeted: budgetedDecimal,
          payDay: payDay ?? null,
          frequency: effectiveFrequency,
          payDayOfWeek: effectivePayDayOfWeek,
          biweeklyAnchorDate: effectiveBiweeklyAnchorDate,
          payMonth: effectivePayMonth,
          annualAmountDue: effectiveAnnualAmountDue,
        })
      );
      laterMonthsAdded = saved.created;
    }

    if (
      payDay !== undefined ||
      effectiveFrequency === "weekly" ||
      effectiveFrequency === "biweekly" ||
      isLumpSum
    ) {
      await upsertBudgetBill(
        tx,
        tagId,
        entityId,
        accountId,
        budgeted ?? null,
        payDay ?? null,
        effectiveFrequency,
        effectivePayDayOfWeek,
        effectiveBiweeklyAnchorDate,
        effectivePayMonth,
        annualAmountDue ?? null
      );
    }
    return alsoAddToLaterMonths ? { success: true as const, laterMonthsAdded } : { success: true as const };
  });

  if ("success" in result) revalidateAll();
  return result;
}

// ── Update ────────────────────────────────────────────────────────────────────

const UpdateBudgetSchema = z.object({
  budgeted: z
    .string()
    .trim()
    .regex(/^(\d+(\.\d{1,2})?)?$/, "Must be blank (to auto-sum nested lines) or a positive dollar amount (e.g. 217.00)")
    .optional(),
  payDay: z.number().int().min(1).max(31).nullable().optional(),
  accountId: z.string().uuid().optional(),
  applyToFuture: z.boolean().optional(),
  frequency: z.enum(["monthly", "weekly", "biweekly", "annual", "semiannual", "quarterly"]).optional(),
  payDayOfWeek: z.number().int().min(0).max(6).nullable().optional(),
  biweeklyAnchorDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  payMonth: z.number().int().min(1).max(12).nullable().optional(),
  annualAmountDue: z.string().trim().nullable().optional(),
})
  .refine((data) => data.frequency !== "weekly" || data.payDayOfWeek != null, {
    message: "Day of week is required for a weekly budget line",
    path: ["payDayOfWeek"],
  })
  .refine(
    (data) =>
      data.frequency !== "biweekly" ||
      (data.payDayOfWeek != null && data.biweeklyAnchorDate != null),
    {
      message: "Day of week and anchor date are required for a biweekly budget line",
      path: ["biweeklyAnchorDate"],
    }
  );

export async function updateBudget(
  locator: BudgetLineLocator,
  input: z.infer<typeof UpdateBudgetSchema>
): Promise<{ success: true } | { error: string }> {
  const user = await requireAuth();

  const loc = LocatorSchema.safeParse(locator);
  if (!loc.success) return { error: "Invalid budget line" };
  const parsed = UpdateBudgetSchema.safeParse(input);
  if (!parsed.success) {
    return { error: parsed.error.errors[0]?.message ?? "Invalid input" };
  }
  if (tooFarAhead(loc.data.period)) return { error: TOO_FAR_AHEAD_MESSAGE };

  const {
    budgeted,
    payDay,
    accountId,
    applyToFuture,
    frequency,
    payDayOfWeek,
    biweeklyAnchorDate,
    payMonth,
    annualAmountDue,
  } = parsed.data;

  const result = await inBudgetTransaction(async (tx, rows) => {
    if (!lineIsInView(rows, loc.data)) throw new BudgetRefusal(STALE_LINE_MESSAGE);
    await materializeForEdit(tx, user.id, rows, loc.data.entityId, loc.data.period);

    const current = await tx.budget.findUnique({
      where: { tagId_entityId_period: { tagId: loc.data.tagId, entityId: loc.data.entityId, period: loc.data.period } },
    });
    if (!current) throw new BudgetRefusal(STALE_LINE_MESSAGE);

    const effectiveFrequency = frequency !== undefined ? frequency : current.frequency;
    const isLumpSum = isLumpSumFrequency(effectiveFrequency);
    // Leaving annual clears the annual-only fields; staying annual keeps what's stored
    // unless the caller supplied a new value.
    const effectivePayMonth = isLumpSum ? (payMonth !== undefined ? payMonth : current.payMonth) : null;
    const effectiveAnnualAmountDue = isLumpSum
      ? annualAmountDue !== undefined
        ? annualAmountDue
        : current.annualAmountDue !== null
          ? current.annualAmountDue.toString()
          : null
      : null;

    // Three distinguishable states: omitted (undefined — no change), explicit
    // blank ("" — clear to auto-sum), explicit value.
    const newBudgetedRaw = budgeted !== undefined ? (budgeted === "" ? null : budgeted) : undefined;
    const newBiweeklyAnchorDate =
      biweeklyAnchorDate !== undefined ? (biweeklyAnchorDate ? new Date(biweeklyAnchorDate) : null) : undefined;

    if (isLumpSum) {
      const message = annualScheduleError({
        payMonth: effectivePayMonth,
        payDay: payDay !== undefined ? payDay : current.payDay,
        annualAmountDue: effectiveAnnualAmountDue,
        budgeted:
          newBudgetedRaw !== undefined ? newBudgetedRaw : current.budgeted !== null ? current.budgeted.toString() : null,
      });
      if (message) throw new BudgetRefusal(message);
    }

    const updateData: Prisma.BudgetUpdateInput = {};
    if (newBudgetedRaw !== undefined) {
      updateData.budgeted = newBudgetedRaw ? new Prisma.Decimal(newBudgetedRaw) : null;
    }
    if (payDay !== undefined) updateData.payDay = payDay;
    if (accountId !== undefined) updateData.account = { connect: { id: accountId } };
    if (frequency !== undefined) updateData.frequency = frequency;
    if (payDayOfWeek !== undefined) updateData.payDayOfWeek = payDayOfWeek;
    if (newBiweeklyAnchorDate !== undefined) updateData.biweeklyAnchorDate = newBiweeklyAnchorDate;
    // Only touch the annual-only columns when frequency is being set or they're supplied.
    if (frequency !== undefined || payMonth !== undefined || annualAmountDue !== undefined) {
      updateData.payMonth = effectivePayMonth;
      updateData.annualAmountDue = effectiveAnnualAmountDue ? new Prisma.Decimal(effectiveAnnualAmountDue) : null;
    }

    await tx.budget.update({ where: { id: current.id }, data: updateData });

    if (
      applyToFuture &&
      (payDay !== undefined ||
        accountId !== undefined ||
        frequency !== undefined ||
        payDayOfWeek !== undefined ||
        newBiweeklyAnchorDate !== undefined ||
        payMonth !== undefined ||
        annualAmountDue !== undefined)
    ) {
      // Only EXISTING later rows of this line are pushed. A later month that is still only carried follows by itself
      // (it carries from the latest row), and the months before this one are never touched.
      const futureBudgets = await tx.budget.findMany({
        where: {
          tagId: current.tagId,
          entityId: current.entityId,
          period: { gt: current.period },
        },
      });
      for (const fb of futureBudgets) {
        const fbData: Prisma.BudgetUpdateInput = {};
        if (payDay !== undefined) fbData.payDay = payDay;
        // accountId requires a relation update — update per record for the future periods
        if (accountId !== undefined) fbData.account = { connect: { id: accountId } };
        if (frequency !== undefined) fbData.frequency = frequency;
        if (payDayOfWeek !== undefined) fbData.payDayOfWeek = payDayOfWeek;
        if (newBiweeklyAnchorDate !== undefined) fbData.biweeklyAnchorDate = newBiweeklyAnchorDate;
        if (frequency !== undefined || payMonth !== undefined || annualAmountDue !== undefined) {
          fbData.payMonth = effectivePayMonth;
          fbData.annualAmountDue = effectiveAnnualAmountDue ? new Prisma.Decimal(effectiveAnnualAmountDue) : null;
        }
        await tx.budget.update({ where: { id: fb.id }, data: fbData });
      }
    }

    const effectivePayDay = payDay !== undefined ? payDay : current.payDay;
    const effectiveAccountId = accountId ?? current.accountId;
    const effectiveBudgeted =
      newBudgetedRaw !== undefined ? newBudgetedRaw : current.budgeted !== null ? current.budgeted.toString() : null;
    const effectivePayDayOfWeek = payDayOfWeek !== undefined ? payDayOfWeek : current.payDayOfWeek;
    const effectiveBiweeklyAnchorDate =
      newBiweeklyAnchorDate !== undefined ? newBiweeklyAnchorDate : current.biweeklyAnchorDate;

    if (
      (effectivePayDay !== null && effectivePayDay !== undefined) ||
      effectiveFrequency === "weekly" ||
      effectiveFrequency === "biweekly" ||
      isLumpSum
    ) {
      await upsertBudgetBill(
        tx,
        current.tagId,
        current.entityId,
        effectiveAccountId,
        effectiveBudgeted,
        effectivePayDay ?? null,
        effectiveFrequency,
        effectivePayDayOfWeek,
        effectiveBiweeklyAnchorDate,
        effectivePayMonth,
        effectiveAnnualAmountDue
      );
    } else if (payDay === null) {
      await tx.scheduledBill.updateMany({
        where: { budgetTagId: current.tagId, budgetEntityId: current.entityId },
        data: { active: false },
      });
    }
    return { success: true as const };
  });

  if ("success" in result) revalidateAll();
  return result;
}

// ── Additional recurring buffer ────────────────────────────────────────────────

export async function updateBudgetAdditionalAmount(
  locator: BudgetLineLocator,
  amountCents: number
): Promise<{ success: true } | { error: string }> {
  const user = await requireAuth();
  const loc = LocatorSchema.safeParse(locator);
  if (!loc.success) return { error: "Invalid budget line" };
  if (!Number.isInteger(amountCents) || amountCents < 0)
    return { error: "Amount must be a non-negative integer (cents)" };
  if (tooFarAhead(loc.data.period)) return { error: TOO_FAR_AHEAD_MESSAGE };

  const result = await inBudgetTransaction(async (tx, rows) => {
    if (!lineIsInView(rows, loc.data)) throw new BudgetRefusal(STALE_LINE_MESSAGE);
    await materializeForEdit(tx, user.id, rows, loc.data.entityId, loc.data.period);
    const current = await tx.budget.findUnique({
      where: { tagId_entityId_period: { tagId: loc.data.tagId, entityId: loc.data.entityId, period: loc.data.period } },
      select: { id: true },
    });
    if (!current) throw new BudgetRefusal(STALE_LINE_MESSAGE);
    // The additional amount is a per-month top-up: it is set on this month's row only and is never carried forward.
    await tx.budget.update({
      where: { id: current.id },
      data: { additionalAmountCents: new Prisma.Decimal(amountCents) },
    });
    return { success: true as const };
  });

  if ("success" in result) revalidateAll();
  return result;
}

// ── Delete = end the line from this month on ──────────────────────────────────

export async function deleteBudget(
  locator: BudgetLineLocator
): Promise<{ success: true; removedMonths: number } | { error: string }> {
  const user = await requireAuth();
  const loc = LocatorSchema.safeParse(locator);
  if (!loc.success) return { error: "Invalid budget line" };
  if (tooFarAhead(loc.data.period)) return { error: TOO_FAR_AHEAD_MESSAGE };

  const result = await inBudgetTransaction(async (tx, rows) => {
    const ended = await endLine(tx, user.id, rows, loc.data);
    if (!ended.ok) {
      // Already gone (a second click, or another tab got there first): the end state is what was asked for.
      if (ended.reason === "not_in_view") return { success: true as const, removedMonths: 0 };
      throw new BudgetRefusal(
        `This is the only line left in ${formatPeriodLabel(ended.frontier)}; add another line or remove it from the earlier month.`
      );
    }

    await tx.scheduledBill.updateMany({
      where: { budgetTagId: loc.data.tagId, budgetEntityId: loc.data.entityId },
      data: { active: false },
    });
    return { success: true as const, removedMonths: ended.removedMonths };
  });

  if ("success" in result) revalidateAll();
  return result;
}

// ── Convert a line into a recurring expense under a parent tag ────────────────

const ConvertSchema = z.object({ parentTagId: z.string().uuid() });

/** Same comparison as the duplicate check: case and spacing do not make a different expense. */
function sameExpenseName(a: string, b: string): boolean {
  return a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Turns a MONTHLY line with a set amount into a recurring expense linked to one of its ANCESTOR tags, then ends the
 * line from this month on (the same end as deleteBudget). The recurring expense is named after the line's tag and
 * takes the line's amount and pay day. When the entity already has a recurring expense of that name under the parent
 * (e.g. one added from a "looks recurring" suggestion) nothing new is created and only the line is ended. One locked
 * transaction: a refusal to end the line rolls the new recurring expense back too.
 */
export async function convertBudgetLineToRecurring(
  locator: BudgetLineLocator,
  options: z.infer<typeof ConvertSchema>
): Promise<{ success: true; created: boolean; removedMonths: number } | { error: string }> {
  const user = await requireAuth();
  const loc = LocatorSchema.safeParse(locator);
  if (!loc.success) return { error: "Invalid budget line" };
  const opt = ConvertSchema.safeParse(options);
  if (!opt.success) return { error: "Choose a parent category" };
  if (tooFarAhead(loc.data.period)) return { error: TOO_FAR_AHEAD_MESSAGE };
  const { entityId, tagId, period } = loc.data;
  const parentTagId = opt.data.parentTagId;

  const result = await inBudgetTransaction(async (tx, rows) => {
    const line = effectiveLineAt(rows, loc.data);
    if (!line) throw new BudgetRefusal(STALE_LINE_MESSAGE);
    if ((line.frequency ?? "monthly") !== "monthly") {
      throw new BudgetRefusal("Only a monthly line can be converted to a recurring expense.");
    }
    if (line.budgeted === null || !line.budgeted.greaterThan(0)) {
      throw new BudgetRefusal("Set an amount on this line before converting it.");
    }
    const cents = line.budgeted.times(100);
    if (!cents.isInteger()) throw new BudgetRefusal("The line's amount must be whole cents.");

    const tag = await tx.tag.findUnique({ where: { id: tagId }, select: { shortName: true, parentId: true } });
    if (!tag) throw new BudgetRefusal(STALE_LINE_MESSAGE);
    // The target must be an ancestor of the line's tag (so the line's transactions roll up to it once the line ends).
    let ancestor = tag.parentId;
    for (let depth = 0; ancestor && ancestor !== parentTagId && depth < 20; depth += 1) {
      const next = await tx.tag.findUnique({ where: { id: ancestor }, select: { parentId: true } });
      ancestor = next?.parentId ?? null;
    }
    if (ancestor !== parentTagId) throw new BudgetRefusal("Choose a parent category of this line.");

    const linkedToLine = await tx.recurringExpense.findMany({ where: { entityId, tagId }, select: { id: true } });
    if (linkedToLine.length > 0) {
      throw new BudgetRefusal(
        "This line already takes its amount from recurring expenses. Move them to another budget line first."
      );
    }

    const underParent = await tx.recurringExpense.findMany({
      where: { entityId, tagId: parentTagId },
      select: { name: true },
    });
    const exists = underParent.some((r) => sameExpenseName(r.name, tag.shortName));
    if (!exists) {
      await tx.recurringExpense.create({
        data: {
          entityId,
          name: tag.shortName,
          amountCents: cents.toNumber(),
          frequency: "monthly",
          dueDay: line.payDay ?? null,
          tagId: parentTagId,
          notes: null,
        },
      });
    }

    const ended = await endLine(tx, user.id, rows, { entityId, tagId, period });
    if (!ended.ok) {
      if (ended.reason === "not_in_view") throw new BudgetRefusal(STALE_LINE_MESSAGE);
      throw new BudgetRefusal(
        `This is the only line left in ${formatPeriodLabel(ended.frontier)}; add another line or remove it from the earlier month.`
      );
    }
    await tx.scheduledBill.updateMany({
      where: { budgetTagId: tagId, budgetEntityId: entityId },
      data: { active: false },
    });
    return { success: true as const, created: !exists, removedMonths: ended.removedMonths };
  });

  if ("success" in result) revalidateAll();
  return result;
}
