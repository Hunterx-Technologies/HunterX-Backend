// src/services/storePurchaseService.js — Paid quests bought through RevenueCat
//
//   1. POST /api/purchases          → startStorePurchase: a PENDING task_purchases
//      row (taskPurchaseService.createPendingPurchase) and the product to buy.
//   2. The app buys it with the RevenueCat SDK (app user id = users.id).
//   3. POST /api/purchases/verify   → completeStorePurchase: RevenueCat
//      confirms the transaction, markPurchasePaid unlocks the quest.
//   4. RevenueCat's NON_RENEWING_PURCHASE webhook does the same thing
//      server-side, so a payment still unlocks the quest if the app was
//      killed before step 3. Whichever arrives second is a no-op.
//      A refund (CANCELLATION) marks the row REFUNDED, which ends access.
//
// Each quest period + price is one consumable product —
// `quest_unlock_weekly_499` for a ₹499 WEEKLY quest, `quest_unlock_monthly_1199`
// for a ₹1199 MONTHLY one (IAP_PRODUCT_PREFIX changes the prefix) — created
// in RevenueCat (and, for real stores, App Store Connect / Play Console) with
// the matching price.

import prisma from '../config/prisma.js';
import { createPendingPurchase, markPurchasePaid } from './taskPurchaseService.js';
import {
  verifyRevenueCatPurchase, paymentRefFor, sandboxAllowed, IapVerificationError,
  appUserIdFor, userIdFromAppUserId,
} from './revenueCatService.js';
import { logError, info as logInfo } from '../utils/logger.js';

export const PLATFORMS = ['ios', 'android'];

// The period a purchase buys (taskPurchaseService ACCESS_DAYS) names the product.
const PRODUCT_PERIOD = { DAILY_FIXED: 'daily', DAILY_ADMIN: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly' };

export function iapProductIdFor(amount, taskType) {
  const prefix = process.env.IAP_PRODUCT_PREFIX || 'quest_unlock_';
  const period = PRODUCT_PERIOD[taskType];
  if (!period) throw new Error(`No IAP product period for task type ${taskType}`);
  return `${prefix}${period}_${String(Number(amount)).replace('.', '_')}`;
}

export async function startStorePurchase(userId, taskId, platform) {
  if (!PLATFORMS.includes(platform)) throw new Error('INVALID_PLATFORM');
  const purchase = await createPendingPurchase(userId, taskId, { provider: 'revenuecat' });
  const task = await prisma.tasks.findUnique({ where: { id: purchase.task_id }, select: { task_type: true } });
  return {
    purchase_id: String(purchase.id),
    task_id:     String(purchase.task_id),
    product_id:  iapProductIdFor(purchase.amount, task?.task_type),
    // The RevenueCat customer the app must be logged in as to buy it.
    app_user_id: appUserIdFor(userId),
    amount:      Number(purchase.amount),
    currency:    purchase.currency,
  };
}

function serialize(purchase, sandbox) {
  return {
    purchase_id:  String(purchase.id),
    task_id:      String(purchase.task_id),
    status:       purchase.status,
    access_start: purchase.access_start?.toISOString().slice(0, 10) ?? null,
    access_end:   purchase.access_end?.toISOString().slice(0, 10) ?? null,
    sandbox,
  };
}

// The payment already unlocked something: fine if it's this user's
// (a resend, or the webhook got there first), refused if someone else's.
async function alreadyUsed(bUserId, paymentRef, sandbox) {
  const used = await prisma.task_purchases.findUnique({ where: { payment_ref: paymentRef } });
  if (!used) return null;
  if (used.user_id !== bUserId) throw new IapVerificationError('TRANSACTION_ALREADY_USED', 'This payment was already used');
  return serialize(used, sandbox);
}

// Unlocks the user's open checkout for `productId` with a confirmed payment.
// purchaseId picks the row when the app knows it; otherwise the newest.
async function grant(bUserId, { productId, paymentRef, purchaseId, sandbox }) {
  const done = await alreadyUsed(bUserId, paymentRef, sandbox);
  if (done) return done;

  const pending = await prisma.task_purchases.findMany({
    where:   { user_id: bUserId, status: 'PENDING' },
    orderBy: { created_at: 'desc' },
    include: { tasks: { select: { task_type: true } } },
  });
  const forProduct = pending.filter((p) => PRODUCT_PERIOD[p.tasks?.task_type]
    && iapProductIdFor(p.amount, p.tasks.task_type) === productId);
  const target = (purchaseId && forProduct.find((p) => String(p.id) === String(purchaseId))) || forProduct[0];
  if (!target) throw new IapVerificationError('NO_PENDING_PURCHASE', 'No open checkout matches this payment');

  try {
    return serialize(await markPurchasePaid(target.id, { paymentRef }), sandbox);
  } catch (err) {
    // Unique payment_ref: the webhook and the app verified at the same time.
    if (err?.code === 'P2002') {
      const raced = await alreadyUsed(bUserId, paymentRef, sandbox);
      if (raced) return raced;
    }
    throw err;
  }
}

// { productId, transactionId, purchaseId? } from the app after the SDK purchase.
export async function completeStorePurchase(userId, { productId, transactionId, purchaseId }) {
  const bUserId = BigInt(userId);
  const verified = await verifyRevenueCatPurchase(userId, productId, transactionId);
  return grant(bUserId, { ...verified, purchaseId });
}

// RevenueCat app user ids we set are <prefix><users.id>; anonymous
// ($RCAnonymousID:…) and other environments' ids don't map. aliases covers
// a later logIn to our id.
function userIdFromEvent(event) {
  const ids = [event.app_user_id, event.original_app_user_id, ...(event.aliases ?? [])];
  for (const id of ids) {
    const userId = userIdFromAppUserId(id);
    if (userId !== null) return userId;
  }
  return null;
}

// Webhook body: { api_version, event: { type, id, app_user_id, product_id,
// transaction_id, environment, store, cancel_reason, … } }.
// Returns a short outcome for the log; throws only for retryable failures
// (so RevenueCat retries with backoff).
export async function handleRevenueCatEvent(event) {
  if (!event?.type) return 'ignored: no event';
  if (event.type === 'TEST') return 'test event';
  const prefix = process.env.IAP_PRODUCT_PREFIX || 'quest_unlock_';
  if (!event.product_id?.startsWith(prefix)) return `ignored: product ${event.product_id}`;

  const bUserId = userIdFromEvent(event);
  if (!bUserId) return `ignored: no HunterX user id (${event.app_user_id})`;
  const sandbox = event.environment === 'SANDBOX';
  const paymentRef = paymentRefFor(event.transaction_id);

  if (event.type === 'NON_RENEWING_PURCHASE') {
    if (sandbox && !sandboxAllowed()) return 'ignored: sandbox purchase';
    try {
      const r = await grant(bUserId, { productId: event.product_id, paymentRef, sandbox });
      return `unlocked purchase ${r.purchase_id}`;
    } catch (err) {
      if (err instanceof IapVerificationError && !err.retryable) return `not granted: ${err.code}`;
      if (err.message === 'TASK_NOT_ON_SALE') {
        logError(`RevenueCat payment ${paymentRef} for user ${bUserId} arrived after the sale ended — refund it`);
        return 'not granted: off sale';
      }
      throw err;
    }
  }

  if (event.type === 'CANCELLATION' && event.cancel_reason === 'CUSTOMER_SUPPORT') {
    // A refund: access ends (access checks only count PAID rows).
    const { count } = await prisma.task_purchases.updateMany({
      where: { payment_ref: paymentRef, user_id: bUserId, status: 'PAID' },
      data:  { status: 'REFUNDED', updated_at: new Date() },
    });
    if (count) logInfo(`Purchase ${paymentRef} refunded — quest access revoked`);
    return count ? 'refunded' : 'ignored: refund for unknown payment';
  }

  return `ignored: ${event.type}`;
}
