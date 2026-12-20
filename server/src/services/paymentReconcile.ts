import { getCreditPack } from './pricing.js';
import { orderPaymentCoversDiscountedTotal } from './paymentValidation.js';
import {
  clearUnappliedOrder,
  dismissPaymentOrder,
  getUnappliedOrder,
  hasPaymentOrder,
  isCreditAccountDeleted,
  isPaymentOrderDismissed,
  listPaymentOrderIds,
  listUnappliedOrders,
  recordPurchaseAndGrantCredits,
  type UnappliedOrderRow,
} from './creditStore.js';
import {
  listLemonSqueezyOrdersSince,
  type LemonSqueezyListedOrder,
} from './lemonSqueezy.js';

export const PAYMENT_RECONCILE_WINDOW_DAYS = 7;

interface StoredWebhookPayload {
  meta?: {
    custom_data?: {
      sub?: unknown;
      packId?: unknown;
      credits?: unknown;
    };
  };
  data?: {
    attributes?: {
      user_email?: unknown;
      subtotal?: unknown;
      total?: unknown;
      discount_total?: unknown;
      first_order_item?: {
        variant_id?: unknown;
        product_name?: unknown;
      };
    };
  };
}

function numberFromUnknown(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function configuredCreditVariantId(): number | null {
  return numberFromUnknown(process.env.LEMON_SQUEEZY_VARIANT_ID);
}

function payloadPackId(payload: StoredWebhookPayload): string {
  return typeof payload.meta?.custom_data?.packId === 'string' ? payload.meta.custom_data.packId : '';
}

function payloadVariantId(payload: StoredWebhookPayload): number | null {
  return numberFromUnknown(payload.data?.attributes?.first_order_item?.variant_id);
}

function payloadProductName(payload: StoredWebhookPayload): string {
  const name = payload.data?.attributes?.first_order_item?.product_name;
  return typeof name === 'string' ? name : '';
}

/**
 * True when a Lemon Squeezy order belongs to StitchSpeak credit checkout.
 * Other products on the same store (and their refunds) must not enter the
 * unapplied-order ledger or keep /health/payments red.
 */
export function isStitchSpeakCreditOrder(input: {
  packId?: string | null;
  variantId?: number | null;
  payload?: unknown;
}): boolean {
  const payload = (input.payload ?? {}) as StoredWebhookPayload;
  const packId = (typeof input.packId === 'string' && input.packId) || payloadPackId(payload);
  if (packId && getCreditPack(packId)) return true;
  const productName = payloadProductName(payload);
  if (productName && !/stitchspeak/i.test(productName)) return false;
  const variantId = input.variantId ?? payloadVariantId(payload);
  const expected = configuredCreditVariantId();
  return expected != null && variantId === expected;
}

export function parseStoredWebhookPayload(payloadJson: string): StoredWebhookPayload {
  try {
    return JSON.parse(payloadJson) as StoredWebhookPayload;
  } catch {
    return {};
  }
}

/**
 * True when stored checkout data positively identifies another store product.
 * Empty or incomplete StitchSpeak payloads stay unresolved so a real paid
 * credit order is never auto-dismissed.
 */
export function isUnrelatedStoreOrder(input: {
  packId?: string | null;
  variantId?: number | null;
  payload?: unknown;
}): boolean {
  const payload = (input.payload ?? {}) as StoredWebhookPayload;
  const packId = (typeof input.packId === 'string' && input.packId) || payloadPackId(payload);
  if (packId && getCreditPack(packId)) return false;
  const productName = payloadProductName(payload);
  if (productName && !/stitchspeak/i.test(productName)) return true;
  const variantId = input.variantId ?? payloadVariantId(payload);
  const expected = configuredCreditVariantId();
  return expected != null && variantId != null && variantId !== expected;
}

/**
 * Drop leftover unapplied rows that are not StitchSpeak credit purchases.
 * Used at startup so a previous store-wide webhook delivery cannot keep
 * production health red after the ignore rule ships.
 */
export function dismissUnrelatedStoreOrders(dismissedBy = 'system:unrelated-store-order'): number {
  let dismissed = 0;
  for (const row of listUnappliedOrders()) {
    if (hasPaymentOrder(row.orderId) || isPaymentOrderDismissed(row.orderId)) continue;
    const payload = parseStoredWebhookPayload(row.payloadJson);
    if (!isUnrelatedStoreOrder({ packId: row.packId, payload })) continue;
    dismissPaymentOrder(row.orderId, dismissedBy);
    dismissed += 1;
  }
  return dismissed;
}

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

  let payload: StoredWebhookPayload = {};
  try {
    payload = JSON.parse(row.payloadJson) as StoredWebhookPayload;
  } catch {
    return { applied: false, reason: 'invalid_payload' };
  }

  const custom = payload.meta?.custom_data;
  const sub = (typeof custom?.sub === 'string' && custom.sub) || row.sub || '';
  const packId = (typeof custom?.packId === 'string' && custom.packId) || row.packId || '';
  const pack = getCreditPack(packId);
  const credits = pack?.credits ?? row.credits ?? numberFromUnknown(custom?.credits);
  if (!sub) return { applied: false, reason: 'missing_sub' };
  if (isCreditAccountDeleted(sub)) return { applied: false, reason: 'deleted_account' };
  if (!pack || credits == null) return { applied: false, reason: 'unknown_pack' };

  const attrs = payload.data?.attributes;
  const payment = orderPaymentCoversDiscountedTotal({
    subtotal: numberFromUnknown(attrs?.subtotal),
    total: numberFromUnknown(attrs?.total),
    discountTotal: numberFromUnknown(attrs?.discount_total),
  });
  const amountPaidCents = payment.ok && payment.amountPaidCents != null
    ? payment.amountPaidCents
    : 0;

  const email = typeof attrs?.user_email === 'string' ? attrs.user_email : undefined;
  const result = recordPurchaseAndGrantCredits({
    eventId: `order_created:${orderId}`,
    orderId,
    sub,
    credits,
    amountPaidCents,
    email,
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
  source: 'lemon_squeezy' | 'unapplied_only';
}

export async function reconcileRecentPayments(now = Date.now()): Promise<{
  since: string;
  lemonSqueezyOrders: LemonSqueezyListedOrder[];
  missingCredits: ReconcileGap[];
  unapplied: UnappliedOrderRow[];
  lemonSqueezyError?: string;
}> {
  const since = new Date(now - PAYMENT_RECONCILE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  let lemonSqueezyOrders: LemonSqueezyListedOrder[] = [];
  let lemonSqueezyError: string | undefined;
  try {
    lemonSqueezyOrders = await listLemonSqueezyOrdersSince(since);
  } catch (error) {
    lemonSqueezyError = error instanceof Error ? error.message : 'Lemon Squeezy order list failed.';
  }
  const credited = new Set(listPaymentOrderIds());
  const unapplied = listUnappliedOrders();
  const unappliedById = new Map(unapplied.map((row) => [row.orderId, row]));

  const missingCredits: ReconcileGap[] = [];
  const seen = new Set<string>();

  for (const order of lemonSqueezyOrders) {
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
      source: 'lemon_squeezy',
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
    lemonSqueezyOrders,
    missingCredits,
    unapplied,
    lemonSqueezyError,
  };
}
