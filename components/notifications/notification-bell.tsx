"use client";

import { useState, useEffect, useRef } from "react";
import {
  Bell,
  AlertTriangle,
  TrendingDown,
  TrendingUp,
  PiggyBank,
  Calendar,
  BarChart2,
  CreditCard,
  ShieldAlert,
  Banknote,
  Wallet,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { getNotifications, markRead, markAllRead, approveNotification } from "@/actions/notifications";
import { isApprovableNotificationType } from "@/lib/notification-types";

type NotifRow = Awaited<ReturnType<typeof getNotifications>>[number];

const TYPE_ICONS: Record<string, React.ReactNode> = {
  overspend: <BarChart2 className="h-4 w-4 text-orange-500 shrink-0" />,
  low_balance: <TrendingDown className="h-4 w-4 text-red-500 shrink-0" />,
  accrual_shortfall: <PiggyBank className="h-4 w-4 text-yellow-500 shrink-0" />,
  bill_due: <Calendar className="h-4 w-4 text-blue-500 shrink-0" />,
  anomaly: <AlertTriangle className="h-4 w-4 text-purple-500 shrink-0" />,
  budget_pace: <TrendingUp className="h-4 w-4 text-amber-500 shrink-0" />,
  cc_payment_due: <CreditCard className="h-4 w-4 text-indigo-500 shrink-0" />,
  cc_payment_overdue: <CreditCard className="h-4 w-4 text-red-600 shrink-0" />,
  cc_funding_shortfall: <Wallet className="h-4 w-4 text-orange-600 shrink-0" />,
  policy_expiry: <ShieldAlert className="h-4 w-4 text-cyan-600 shrink-0" />,
  large_spend: <Banknote className="h-4 w-4 text-fuchsia-500 shrink-0" />,
  invoice_past_month: <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />,
};

function relativeTime(date: Date): string {
  const diff = Date.now() - new Date(date).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

interface Props {
  initialUnreadCount: number;
}

export function NotificationBell({ initialUnreadCount }: Props) {
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(initialUnreadCount);
  const [items, setItems] = useState<NotifRow[]>([]);
  const [loading, setLoading] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Register service worker on mount
  useEffect(() => {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
  }, []);

  // Close on outside click
  useEffect(() => {
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  async function openDropdown() {
    setOpen((v) => !v);
    if (!open) {
      setLoading(true);
      const rows = await getNotifications();
      setItems(rows);
      setUnread(rows.filter((r) => !r.readAt).length);
      setLoading(false);
    }
  }

  async function handleMarkRead(nuId: string) {
    await markRead(nuId);
    setItems((prev) => prev.map((i) => (i.id === nuId ? { ...i, readAt: new Date() } : i)));
    setUnread((n) => Math.max(0, n - 1));
  }

  async function handleMarkAllRead() {
    await markAllRead();
    setItems((prev) => prev.map((i) => ({ ...i, readAt: new Date() })));
    setUnread(0);
  }

  async function handleApprove(notificationId: string) {
    await approveNotification(notificationId);
    const rows = await getNotifications();
    setItems(rows);
  }

  return (
    <div className="relative max-md:static" ref={ref}>
      <button
        onClick={openDropdown}
        aria-label="Notifications"
        className="relative rounded-md p-2 text-muted-foreground hover:bg-accent"
      >
        <Bell className="h-4 w-4" />
        {unread > 0 && (
          <span className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-red-500 text-[10px] font-bold text-white">
            {unread > 9 ? "9+" : unread}
          </span>
        )}
      </button>

      {open && (
        // Phones: the wrapper above is `max-md:static`, so this `max-md:absolute` panel is positioned against the nearest
        // positioned ancestor, the sticky <header> (nothing in between is positioned). top-full and inset-x-2 are then
        // measured from the whole two-row phone header in every browser, without relying on backdrop-filter creating a
        // containing block for fixed children (iOS Safari). md+ keeps the w-80 box under the bell.
        <div className="absolute right-0 top-full z-50 mt-1 w-80 rounded-lg border bg-background shadow-lg max-md:absolute max-md:inset-x-2 max-md:mt-0 max-md:max-h-[70dvh] max-md:w-auto max-md:overflow-y-auto">
          <div className="flex items-center justify-between border-b px-4 py-2">
            <span className="text-sm font-semibold">Notifications</span>
            <div className="flex items-center gap-2">
              {unread > 0 && (
                <button onClick={handleMarkAllRead} className="text-xs text-primary hover:underline">
                  Mark all read
                </button>
              )}
              <button onClick={() => setOpen(false)} className="text-muted-foreground hover:text-foreground">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="max-h-96 overflow-y-auto">
            {loading && (
              <div className="px-4 py-6 text-center text-sm text-muted-foreground">Loading…</div>
            )}
            {!loading && items.length === 0 && (
              <div className="px-4 py-6 text-center text-sm text-muted-foreground">
                No notifications yet.
              </div>
            )}
            {!loading &&
              items.slice(0, 10).map((item) => {
                const payload = item.notification.payload as Record<string, unknown>;
                const body = (payload["body"] as string) ?? "";
                const type = item.notification.type;
                const isUnread = !item.readAt;
                const isApprovable = isApprovableNotificationType(type);
                const approvedBy = item.notification.approvedBy;
                return (
                  <div
                    key={item.id}
                    className={cn(
                      "flex items-start gap-3 border-b px-4 py-3 last:border-0",
                      isUnread ? "bg-accent/30" : "opacity-70"
                    )}
                  >
                    <div className="mt-0.5">{TYPE_ICONS[type] ?? <Bell className="h-4 w-4 shrink-0" />}</div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs leading-relaxed">{body}</p>
                      <p className="mt-1 text-[10px] text-muted-foreground">
                        {relativeTime(item.notification.createdAt)}
                      </p>
                      {isApprovable && approvedBy && item.notification.approvedAt && (
                        <p className="mt-1 text-[10px] text-muted-foreground">
                          Approved by {approvedBy.name} · {relativeTime(item.notification.approvedAt)}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1">
                      {isUnread && (
                        <button
                          onClick={() => handleMarkRead(item.id)}
                          className="text-[10px] text-primary hover:underline"
                        >
                          Read
                        </button>
                      )}
                      {isApprovable && !approvedBy && (
                        <button
                          onClick={() => handleApprove(item.notification.id)}
                          className="text-[10px] text-primary hover:underline"
                        >
                          Approve
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>

          <div className="border-t px-4 py-2">
            <a href="/notifications" className="text-xs text-primary hover:underline">
              View all notifications →
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
