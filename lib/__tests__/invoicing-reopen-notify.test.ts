// invoice-reopen-edit, plan Addendum A.3: lib/notifications.ts#notifyInvoicePastMonthChange (in-app + push, the existing path).
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  user: { id: "u1", notificationPrefs: null as unknown },
  created: [] as unknown[],
  pushes: [] as unknown[],
}));

vi.mock("@/lib/db", () => ({
  db: {
    user: { findUnique: vi.fn(async () => h.user) },
    notification: {
      create: vi.fn(async (args: unknown) => {
        h.created.push(args);
        return { id: "n1" };
      }),
      update: vi.fn(async () => ({})),
    },
  },
}));
vi.mock("@/lib/web-push", () => ({ sendPushToUser: vi.fn(async (...a: unknown[]) => void h.pushes.push(a)) }));

import { notifyInvoicePastMonthChange } from "@/lib/notifications";

const call = () =>
  notifyInvoicePastMonthChange({ entityId: "e1", userId: "u1", documentId: "d1", revision: 2, title: "Invoice 3105 changed an ended month", body: "Re-issuing invoice 3105 changed the figures for October 2026, ...", months: ["2026-10"], url: "/business/ek-consulting/invoices/d1" });

beforeEach(() => {
  h.user = { id: "u1", notificationPrefs: null };
  h.created = [];
  h.pushes = [];
});

describe("notifyInvoicePastMonthChange", () => {
  it("creates one in-app notification of type invoice_past_month for the owner and pushes the same text", async () => {
    expect(await call()).toBe(true);
    expect(h.created).toHaveLength(1);
    const data = (h.created[0] as { data: { type: string; entityId: string; channel: string; payload: Record<string, unknown>; users: { create: { userId: string }[] } } }).data;
    expect(data.type).toBe("invoice_past_month");
    expect(data.channel).toBe("in_app");
    expect(data.users.create).toEqual([{ userId: "u1" }]);
    expect(data.payload).toMatchObject({ title: "Invoice 3105 changed an ended month", months: ["2026-10"], documentId: "d1", scopeKey: "invoice-past-month:d1:2", url: "/business/ek-consulting/invoices/d1" });
    expect(h.pushes).toHaveLength(1);
  });
  it("honors notificationPrefs.invoice_past_month.enabled === false, and does nothing without months", async () => {
    h.user = { id: "u1", notificationPrefs: { invoice_past_month: { enabled: false } } };
    expect(await call()).toBe(false);
    expect(h.created).toHaveLength(0);
    h.user = { id: "u1", notificationPrefs: null };
    expect(await notifyInvoicePastMonthChange({ entityId: "e1", userId: "u1", documentId: "d1", revision: 1, title: "t", body: "b", months: [], url: "/" })).toBe(false);
    expect(h.created).toHaveLength(0);
  });
});
