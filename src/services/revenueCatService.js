// src/services/revenueCatService.js — Asking RevenueCat whether a purchase is real
//
// Paid quests are bought through RevenueCat (App Store / Google Play in-app
// purchase, or RevenueCat's Test Store in dev builds). The app's RevenueCat
// user id is our users.id, so a customer's purchases can be read back with
// the secret key. This file only answers "did this user buy this product in
// this transaction?" — storePurchaseService.js decides what that unlocks.
//
// Sandbox purchases (Test Store, TestFlight / sandbox Apple IDs, Play
// license testers) are only accepted while IAP_ALLOW_SANDBOX=true. Leave
// it unset in production so test accounts can't unlock quests for free.
//
// Env:
//   REVENUECAT_SECRET_API_KEY   Project settings → API keys → secret key (sk_…)
//   REVENUECAT_WEBHOOK_AUTH     the Authorization header value set on the webhook
//   IAP_ALLOW_SANDBOX           true on local / UAT, unset in production
//   REVENUECAT_APP_USER_PREFIX  per environment when several share one
//                               RevenueCat project: "local_", "uat_", empty in production

import crypto from 'node:crypto';

const API_BASE = 'https://api.revenuecat.com/v1';

export class IapVerificationError extends Error {
  // retryable: RevenueCat couldn't be asked (network, config) or hasn't
  // seen the purchase yet — the app should try again, not give up.
  constructor(code, message, { retryable = false } = {}) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

// One RevenueCat project serves every environment, but each database
// numbers its users from 1 — so the RevenueCat customer is "<prefix><users.id>"
// (e.g. uat_7) and UAT's user 7 never shares purchases with production's.
export function appUserIdFor(userId) {
  return `${process.env.REVENUECAT_APP_USER_PREFIX ?? ''}${userId}`;
}

// The users.id behind a RevenueCat app user id of THIS environment, else null.
export function userIdFromAppUserId(appUserId) {
  if (typeof appUserId !== 'string') return null;
  const prefix = process.env.REVENUECAT_APP_USER_PREFIX ?? '';
  if (!appUserId.startsWith(prefix)) return null;
  const rest = appUserId.slice(prefix.length);
  return /^\d+$/.test(rest) ? BigInt(rest) : null;
}

export function sandboxAllowed() {
  return process.env.IAP_ALLOW_SANDBOX === 'true';
}

// Same key whichever path (app verify / webhook) sees the payment first,
// so one payment can only ever unlock one purchase row.
export function paymentRefFor(transactionId) {
  return `rc:${transactionId}`;
}

async function fetchSubscriber(appUserId) {
  const key = process.env.REVENUECAT_SECRET_API_KEY;
  if (!key) throw new IapVerificationError('IAP_NOT_CONFIGURED', 'REVENUECAT_SECRET_API_KEY is not set', { retryable: true });
  let res;
  try {
    res = await fetch(`${API_BASE}/subscribers/${encodeURIComponent(appUserId)}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new IapVerificationError('STORE_UNAVAILABLE', `RevenueCat could not be reached: ${err.message}`, { retryable: true });
  }
  if (res.status === 401 || res.status === 403)
    throw new IapVerificationError('IAP_NOT_CONFIGURED', 'RevenueCat rejected the secret API key', { retryable: true });
  if (!res.ok)
    throw new IapVerificationError('STORE_UNAVAILABLE', `RevenueCat returned ${res.status}`, { retryable: true });
  return (await res.json())?.subscriber ?? {};
}

// transactionId: what the SDK returned as transaction.transactionIdentifier.
export async function verifyRevenueCatPurchase(userId, productId, transactionId) {
  if (!productId || !transactionId)
    throw new IapVerificationError('INVALID_RECEIPT', 'product_id and transaction_id are required');

  const subscriber = await fetchSubscriber(appUserIdFor(userId));
  const entries = subscriber.non_subscriptions?.[productId] ?? [];
  const entry = entries.find((e) => e.store_transaction_id === transactionId || e.id === transactionId);
  // RevenueCat records the purchase before the SDK returns, but allow for
  // lag: the app keeps retrying, and the webhook unlocks it either way.
  if (!entry)
    throw new IapVerificationError('PURCHASE_NOT_FOUND', 'RevenueCat has no record of this purchase yet', { retryable: true });
  if (entry.is_sandbox && !sandboxAllowed())
    throw new IapVerificationError('SANDBOX_NOT_ALLOWED', 'Sandbox purchases are not accepted on this server');

  return {
    provider:   'revenuecat',
    paymentRef: paymentRefFor(entry.store_transaction_id ?? entry.id),
    productId,
    store:      entry.store ?? null,
    sandbox:    Boolean(entry.is_sandbox),
  };
}

// Webhook auth: the exact Authorization value configured in RevenueCat.
export function webhookAuthorized(header) {
  const expected = process.env.REVENUECAT_WEBHOOK_AUTH;
  if (!expected || typeof header !== 'string') return false;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
