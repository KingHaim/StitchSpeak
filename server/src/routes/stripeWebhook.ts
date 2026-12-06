import { Router, type Request, type Response } from 'express';
import express from 'express';
import type Stripe from 'stripe';
import {
  applyOrderRefund,
  clearUnappliedOrder,
  hasPaymentOrder,
  isUniqueConstraintError,
  recordPaymentAnomaly,
  recordPurchaseAndGrantCredits,
  saveUnappliedOrder,
} from '../services/creditStore.js';
import { getCreditPack } from '../services/pricing.js';
import {
  constructStripeEvent,
  isStripeWebhookConfigured,
  snapshotFromStripeSession,
} from '../services/stripeCheckout.js';
import {
  checkoutOrderId,
  evaluateCheckoutSession,
  STITCHSPEAK_APP,
  type CheckoutSessionSnapshot,
} from '../services/stripeFulfillment.js';

const router = Router();

const FULFILLMENT_EVENTS = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
]);

function numberFromUnknown(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function persist(snapshot: CheckoutSessionSnapshot, reason: string, status: string | null): { created: boolean } {
  const orderId = checkoutOrderId(snapshot);
  const pack = getCreditPack(snapshot.metadata.packId || '');
  return saveUnappliedOrder({
    orderId,
    reason,
    status,
    payload: snapshot,
    sub: snapshot.metadata.sub || null,
    packId: snapshot.metadata.packId || null,
    credits: pack?.credits ?? numberFromUnknown(snapshot.metadata.credits),
  });
}

function peekOrderId(raw: Buffer): string | undefined {
  try {
    const body = JSON.parse(raw.toString('utf8')) as {
      data?: { object?: { id?: unknown; payment_intent?: unknown } };
    };
    const paymentIntent = body.data?.object?.payment_intent;
    if (typeof paymentIntent === 'string' && paymentIntent) return paymentIntent;
    const id = body.data?.object?.id;
    return typeof id === 'string' && id ? id : undefined;
  } catch {
    return undefined;
  }
}

function asCheckoutSession(event: Stripe.Event): Stripe.Checkout.Session | null {
  return event.data.object.object === 'checkout.session'
    ? event.data.object as Stripe.Checkout.Session
    : null;
}

function asCharge(event: Stripe.Event): Stripe.Charge | null {
  return event.data.object.object === 'charge'
    ? event.data.object as Stripe.Charge
    : null;
}

/**
 * Stripe webhook for StitchSpeak Managed Payments. Mounted with a raw body
 * parser because signature verification must use the exact bytes Stripe sent.
 *
 * Credits are granted only after `checkout.session.completed` or
 * `checkout.session.async_payment_succeeded` verifies, and only when
 * `payment_status` is paid. The browser never mutates its own balance.
 * Sessions for other products on this Stripe account are acknowledged and ignored.
 */
router.post(
  '/',
  express.raw({ type: 'application/json' }),
  (req: Request, res: Response) => {
    if (!isStripeWebhookConfigured()) {
      res.status(503).json({ error: 'Webhook not configured.' });
      return;
    }
    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: 'Invalid body.' });
      return;
    }

    let event: Stripe.Event;
    try {
      event = constructStripeEvent(req.body, req.headers['stripe-signature']);
    } catch {
      const orderId = peekOrderId(req.body);
      console.error('[stripe/webhook] Signature verification failed', { orderId });
      recordPaymentAnomaly('signature_mismatch', orderId);
      res.status(400).json({ error: 'Invalid signature.' });
      return;
    }

    if (event.type === 'charge.refunded') {
      const charge = asCharge(event);
      if (!charge) {
        res.json({ received: true, ignored: true });
        return;
      }
      const app = charge.metadata?.app;
      if (app && app !== STITCHSPEAK_APP) {
        res.json({ received: true, ignored: true });
        return;
      }
      const paymentIntent = typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : charge.payment_intent?.id ?? '';
      const refundedAmount = charge.amount_refunded;
      if (!paymentIntent || !Number.isFinite(refundedAmount) || refundedAmount <= 0) {
        if (app === STITCHSPEAK_APP) {
          recordPaymentAnomaly('invalid_refund_payload', paymentIntent || undefined);
          console.error('[stripe/webhook] Invalid refund payload', { paymentIntent, refundedAmount });
          res.status(400).json({ error: 'Invalid refund payload.' });
          return;
        }
        res.json({ received: true, ignored: true });
        return;
      }
      const known = hasPaymentOrder(paymentIntent);
      if (app !== STITCHSPEAK_APP && !known) {
        res.json({ received: true, ignored: true });
        return;
      }
      const refundEventId = `charge.refunded:${charge.id}:${Math.round(refundedAmount)}`;
      const result = applyOrderRefund(refundEventId, paymentIntent, refundedAmount);
      if (!result.applied && result.reason === 'unknown_order') {
        recordPaymentAnomaly('refund_unknown_order', paymentIntent);
        console.error('[stripe/webhook] Refund references an unknown order', { paymentIntent });
        res.status(409).json({ error: 'Purchase has not been recorded yet.' });
        return;
      }
      console.log('[stripe/webhook] charge.refunded', {
        paymentIntent,
        applied: result.applied,
        revoked: 'revoked' in result ? result.revoked : 0,
      });
      res.json({ received: true, applied: result.applied });
      return;
    }

    if (event.type === 'checkout.session.async_payment_failed') {
      const session = asCheckoutSession(event);
      if (!session) {
        res.json({ received: true, ignored: true });
        return;
      }
      const snapshot = snapshotFromStripeSession(session);
      if (snapshot.metadata.app !== STITCHSPEAK_APP) {
        res.json({ received: true, ignored: true });
        return;
      }
      const orderId = checkoutOrderId(snapshot);
      const { created } = persist(snapshot, 'async_payment_failed', 'failed');
      if (created) recordPaymentAnomaly('async_payment_failed', orderId);
      res.json({ received: true, applied: false, reason: 'async_payment_failed' });
      return;
    }

    if (!FULFILLMENT_EVENTS.has(event.type)) {
      res.json({ received: true, ignored: true });
      return;
    }

    const session = asCheckoutSession(event);
    if (!session) {
      res.json({ received: true, ignored: true });
      return;
    }
    const snapshot = snapshotFromStripeSession(session);
    const decision = evaluateCheckoutSession(snapshot);

    if (decision.action === 'ignore') {
      res.json({ received: true, ignored: true });
      return;
    }

    if (decision.action === 'pending') {
      persist(snapshot, decision.reason, 'unpaid');
      console.warn('[stripe/webhook] Payment not settled yet; waiting for async success', {
        orderId: decision.orderId,
      });
      res.json({ received: true, applied: false, reason: decision.reason });
      return;
    }

    if (decision.action === 'reject') {
      const { created } = persist(snapshot, decision.reason, 'paid');
      if (created) recordPaymentAnomaly(decision.reason, decision.orderId);
      console.warn('[stripe/webhook] Paid session could not be applied', {
        orderId: decision.orderId,
        reason: decision.reason,
      });
      res.json({ received: true, applied: false, reason: decision.reason });
      return;
    }

    try {
      const { applied, balance } = recordPurchaseAndGrantCredits({
        eventId: `stripe_paid:${decision.orderId}`,
        orderId: decision.orderId,
        sub: decision.sub,
        credits: decision.credits,
        amountPaidCents: decision.amountPaidCents,
        email: decision.email,
      });
      if (applied || hasPaymentOrder(decision.orderId)) {
        clearUnappliedOrder(decision.orderId);
      }
      console.log(
        `[stripe/webhook] ${event.type} sub=${decision.sub} credits=${decision.credits} applied=${applied} balance=${balance}`,
      );
      res.json({ received: true, applied });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        console.log('[stripe/webhook] concurrent duplicate ignored', { orderId: decision.orderId });
        res.json({ received: true, applied: false });
        return;
      }
      console.error('[stripe/webhook] Temporary failure applying session', { orderId: decision.orderId, err });
      try {
        persist(snapshot, 'temporary_failure', 'paid');
        recordPaymentAnomaly('temporary_failure', decision.orderId);
      } catch (persistErr) {
        console.error('[stripe/webhook] Failed to persist unapplied session', persistErr);
      }
      res.status(500).json({ error: 'Could not apply order.' });
    }
  },
);

export default router;
