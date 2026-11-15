// src/routes/purchases.js — Buying paid quests through RevenueCat
// Flow: storePurchaseService.js.

import { Router }         from 'express';
import { verifyToken }    from '../middleware/auth.js';
import { blockPendingDeletion } from '../middleware/pendingDeletion.js';
import { success, error } from '../utils/response.js';
import {
  startStorePurchase, completeStorePurchase, handleRevenueCatEvent,
} from '../services/storePurchaseService.js';
import { IapVerificationError, webhookAuthorized } from '../services/revenueCatService.js';
import { logError, info as logInfo } from '../utils/logger.js';

const router = Router();

const START_ERRORS = {
  INVALID_PLATFORM:  [400, 'platform must be "ios" or "android"'],
  TASK_NOT_FOUND:    [404, 'Quest not found'],
  TASK_NOT_PAID:     [400, 'This quest is free'],
  TASK_NOT_ON_SALE:  [409, 'This quest is no longer on sale'],
  ALREADY_PURCHASED: [409, 'You already unlocked this quest'],
  ALREADY_COMPLETED: [409, 'You already completed this quest'],
};

// ── POST /api/purchases ───────────────────────────────────
// Opens a checkout for a paid quest; the app then buys `product_id` with
// the RevenueCat SDK, logged in as this user's id.
// Header: Authorization: Bearer <access_token>
// Body: { task_id: string, platform: "ios" | "android" }
// → { purchase_id, task_id, product_id, amount, currency }

router.post('/', verifyToken, blockPendingDeletion, async (req, res, next) => {
  try {
    const { task_id: taskId, platform } = req.body ?? {};
    if (!taskId || !/^\d+$/.test(String(taskId)))
      return error(res, 'task_id is required', 400, 'INVALID_TASK_ID');
    const checkout = await startStorePurchase(req.user.id, taskId, platform);
    return success(res, checkout, 'Checkout started', 201);
  } catch (err) {
    const known = START_ERRORS[err.message];
    if (known) return error(res, known[1], known[0], err.message);
    next(err);
  }
});

const VERIFY_STATUS = {
  INVALID_RECEIPT:          400,
  SANDBOX_NOT_ALLOWED:      403,
  TRANSACTION_ALREADY_USED: 409,
  NO_PENDING_PURCHASE:      409,
  PURCHASE_NOT_FOUND:       409,
  STORE_UNAVAILABLE:        503,
  IAP_NOT_CONFIGURED:       503,
};

// ── POST /api/purchases/verify ────────────────────────────
// The SDK says the user paid; confirm it with RevenueCat and unlock the
// quest. Safe to repeat — and a no-op if the webhook already unlocked it.
// Header: Authorization: Bearer <access_token>
// Body: { product_id, transaction_id, purchase_id? }
//   transaction_id: MakePurchaseResult.transaction.transactionIdentifier
// → { purchase_id, task_id, status: "PAID", access_start, access_end, sandbox }

router.post('/verify', verifyToken, async (req, res, next) => {
  try {
    const { product_id: productId, transaction_id: transactionId, purchase_id: purchaseId } = req.body ?? {};
    const result = await completeStorePurchase(req.user.id, { productId, transactionId, purchaseId });
    return success(res, result, 'Quest unlocked');
  } catch (err) {
    if (err instanceof IapVerificationError) {
      if (err.code === 'IAP_NOT_CONFIGURED') logError(`IAP verify not configured: ${err.message}`);
      return error(res, err.message, VERIFY_STATUS[err.code] ?? (err.retryable ? 503 : 400), err.code);
    }
    // Paid, but the sale ended between checkout and payment — needs a refund.
    if (err.message === 'TASK_NOT_ON_SALE')
      return error(res, 'This quest went off sale before your payment arrived', 409, 'PAID_NOT_GRANTED');
    next(err);
  }
});

// ── POST /api/purchases/revenuecat-webhook ────────────────
// RevenueCat → us. Set the URL and an Authorization header value in
// RevenueCat (Integrations → Webhooks); the same value goes in
// REVENUECAT_WEBHOOK_AUTH. 200 = handled (or deliberately ignored);
// 5xx makes RevenueCat retry with backoff.

router.post('/revenuecat-webhook', async (req, res) => {
  if (!webhookAuthorized(req.get('authorization')))
    return error(res, 'Unauthorized', 401, 'UNAUTHORIZED');
  const event = req.body?.event;
  try {
    const outcome = await handleRevenueCatEvent(event);
    logInfo(`RevenueCat ${event?.type} ${event?.id}: ${outcome}`);
    return success(res, { outcome }, 'ok');
  } catch (err) {
    logError(`RevenueCat webhook ${event?.type} ${event?.id} failed: ${err.message}`);
    return error(res, 'Webhook processing failed', 503, 'RETRY');
  }
});

export default router;
