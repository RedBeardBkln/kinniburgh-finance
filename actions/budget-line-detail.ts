"use server";

import { z } from "zod";
import { auth } from "@/lib/auth";
import { loadBudgetLineDetailData } from "@/lib/budget-line-detail-build";
import type { BudgetLineDetailResult } from "@/lib/budget-line-detail-view";

// The /budgets line detail dialog's on-demand read (READ-ONLY: no writes, no cache revalidation, no AuditLog). Starts
// with requireAuth(); takes the page's bucket and a LOCATOR (entity, tag, month), never a Budget id, and the loader
// re-identifies the line from the effective rows exactly as the page does.

async function requireAuth() {
  const session = await auth();
  if (!session?.user?.id) throw new Error("Unauthorized");
  return session.user;
}

const inputSchema = z.object({
  bucket: z.string().regex(/^[a-z0-9-]{1,64}$/),
  entityId: z.string().uuid(),
  tagId: z.string().uuid(),
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
});

export async function loadBudgetLineDetail(input: { bucket: string; entityId: string; tagId: string; period: string }): Promise<BudgetLineDetailResult> {
  await requireAuth();
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Invalid request" };
  const { bucket, entityId, tagId, period } = parsed.data;
  return loadBudgetLineDetailData({ bucket, locator: { entityId, tagId, period }, now: new Date() });
}
