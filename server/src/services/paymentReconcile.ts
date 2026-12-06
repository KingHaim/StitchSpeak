import {
  clearUnappliedOrder,
  dismissPaymentOrder,
  getUnappliedOrder,
  hasPaymentOrder,
  listPaymentOrderIds,
  listUnappliedOrders,
  recordPurchaseAndGrantCredits,
  type UnappliedOrderRow,
} from './creditStore.js';
import { isStripeConfigured, listStripeCheckoutsSince, type StripeListedCheckout } from './stripeCheckout.js';
import { adminGrantFromStripeSnapshot, snapshotFromStoredPayload } from './stripeFulfillment.js';

export const PAYMENT_RECONCILE_WINDOW_DAYS = 7;

export function applyUnappliedOrder(orderId: string): {
  applied: boolean;
  reason?: string;
  balance?: number;
} {
  if (hasPaymentOrder(orderId)) {
    clearUnappliedOrder(orderId);
    return { applied: false, reason: 'already_credited' };
  }

  const row = getUnappliedOrder(orderId);
  if (!row) {
    return { applied: false, reason: 'not_found' };
  }

  let payload: unknown = {};
  try {
    payload = JSON.parse(row.payloadJson);
  } catch {
    return { applied: false, reason: 'invalid_payload' };
  }

  const snapshot = snapshotFromStoredPayload(payload);
  if (!snapshot) return { applied: false, reason: 'not_stripe' };

  const grant = adminGrantFromStripeSnapshot(snapshot);
  if (!grant.ok) return { applied: false, reason: grant.reason };

  const result = recordPurchaseAndGrantCredits({
    eventId: `stripe_paid:${orderId}`,
    orderId,
    sub: grant.sub,
    credits: grant.credits,
    amountPaidCents: grant.amountPaidCents,
    email: grant.email,
  });
  if (result.applied || hasPaymentOrder(orderId)) {
    clearUnappliedOrder(orderId);
  }
  return { ...result, reason: result.applied ? undefined : 'already_credited' };
}

export function dismissUnappliedOrder(orderId: string, dismissedBy: string): { dismissed: boolean } {
  if (!orderId) return { dismissed: false };
  dismissPaymentOrder(orderId, dismissedBy);
  return { dismissed: true };
}

export interface ReconcileGap {
  orderId: string;
  status: string;
  userEmail: string | null;
  total: number | null;
  createdAt: string | null;
  credited: boolean;
  unapplied: UnappliedOrderRow | null;
  source: 'stripe' | 'unapplied_only';
}

export async function reconcileRecentPayments(now = Date.now()): Promise<{
  since: string;
  stripeOrders: StripeListedCheckout[];
  missingCredits: ReconcileGap[];
  unapplied: UnappliedOrderRow[];
  stripeError?: string;
}> {
  const since = new Date(now - PAYMENT_RECONCILE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  let stripeOrders: StripeListedCheckout[] = [];
  let stripeError: string | undefined;
  if (isStripeConfigured()) {
    try {
      stripeOrders = await listStripeCheckoutsSince(since);
    } catch (error) {
      stripeError = error instanceof Error ? error.message : 'Stripe checkout list failed.';
    }
  }
  const credited = new Set(listPaymentOrderIds());
  const unapplied = listUnappliedOrders();
  const unappliedById = new Map(unapplied.map((row) => [row.orderId, row]));

  const missingCredits: ReconcileGap[] = [];
  const seen = new Set<string>();

  for (const order of stripeOrders) {
    if (order.status !== 'paid') continue;
    if (credited.has(order.id)) continue;
    seen.add(order.id);
    missingCredits.push({
      orderId: order.id,
      status: order.status,
      userEmail: order.userEmail,
      total: order.total,
      createdAt: order.createdAt,
      credited: false,
      unapplied: unappliedById.get(order.id) ?? null,
      source: 'stripe',
    });
  }

  for (const row of unapplied) {
    if (seen.has(row.orderId) || credited.has(row.orderId)) continue;
    if ((row.status || 'paid') !== 'paid') continue;
    missingCredits.push({
      orderId: row.orderId,
      status: row.status || 'paid',
      userEmail: null,
      total: null,
      createdAt: new Date(row.createdAt).toISOString(),
      credited: false,
      unapplied: row,
      source: 'unapplied_only',
    });
  }

  return {
    since: since.toISOString(),
    stripeOrders,
    missingCredits,
    unapplied,
    stripeError,
  };
}
