// Paid quests through RevenueCat (storePurchaseService.js,
// revenueCatService.js): RevenueCat's REST API is stubbed with fetch.
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

let pendingRows = [];
let usedRow = null;
let paidCalls = [];
let paidError = null;
let refundWhere = null;
const prismaStub = {
  tasks: { findUnique: async () => ({ task_type: 'WEEKLY' }) },
  task_purchases: {
    findUnique: async () => usedRow,
    findMany:   async () => pendingRows,
    updateMany: async ({ where }) => { refundWhere = where; return { count: 1 }; },
  },
};
mock.module(new URL('../src/config/prisma.js', import.meta.url).href, { defaultExport: prismaStub });
mock.module(new URL('../src/services/taskPurchaseService.js', import.meta.url).href, {
  namedExports: {
    createPendingPurchase: async (userId, taskId, { provider }) => ({
      id: 42n, task_id: BigInt(taskId), amount: '499.00', currency: 'INR', payment_provider: provider,
    }),
    markPurchasePaid: async (id, { paymentRef }) => {
      paidCalls.push({ id, paymentRef });
      if (paidError) throw paidError;
      return { id, task_id: 11n, status: 'PAID', access_start: new Date('2026-11-15'), access_end: new Date('2026-11-21') };
    },
  },
});

const { startStorePurchase, completeStorePurchase, handleRevenueCatEvent, iapProductIdFor } =
  await import('../src/services/storePurchaseService.js');
const { webhookAuthorized } = await import('../src/services/revenueCatService.js');

let rcSubscriber;
let rcStatus;
let rcRequests;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  rcRequests.push({ url, auth: opts?.headers?.Authorization });
  return { ok: rcStatus === 200, status: rcStatus, json: async () => ({ subscriber: rcSubscriber }) };
};

const rcEntry = (over = {}) => ({
  id: 'rc_abc', store_transaction_id: '2000000123', store: 'test_store', is_sandbox: true,
  purchase_date: '2026-11-15T10:00:00Z', ...over,
});

beforeEach(() => {
  process.env.IAP_ALLOW_SANDBOX = 'true';
  process.env.REVENUECAT_SECRET_API_KEY = 'sk_test';
  process.env.REVENUECAT_WEBHOOK_AUTH = 'Bearer whsec';
  pendingRows = [{ id: 42n, user_id: 7n, task_id: 11n, amount: '499.00', status: 'PENDING', tasks: { task_type: 'WEEKLY' } }];
  usedRow = null;
  paidCalls = [];
  paidError = null;
  refundWhere = null;
  rcStatus = 200;
  rcRequests = [];
  rcSubscriber = { non_subscriptions: { quest_unlock_weekly_499: [rcEntry()] } };
});

test('checkout returns the product for its period and price', async () => {
  const c = await startStorePurchase(7, 11, 'ios');
  assert.equal(c.product_id, 'quest_unlock_weekly_499');
  assert.equal(c.purchase_id, '42');
  assert.equal(iapProductIdFor('49.50', 'DAILY_ADMIN'), 'quest_unlock_daily_49_5');
  assert.equal(iapProductIdFor('1199.00', 'MONTHLY'), 'quest_unlock_monthly_1199');
  assert.throws(() => iapProductIdFor('499.00', 'BOGUS'));
  await assert.rejects(startStorePurchase(7, 11, 'web'), /INVALID_PLATFORM/);
});

test("a purchase RevenueCat confirms for this user unlocks that user's checkout", async () => {
  pendingRows.unshift({ id: 43n, user_id: 7n, task_id: 12n, amount: '99.00', status: 'PENDING', tasks: { task_type: 'WEEKLY' } });
  const r = await completeStorePurchase(7, { productId: 'quest_unlock_weekly_499', transactionId: '2000000123', purchaseId: '42' });
  assert.equal(rcRequests[0].url, 'https://api.revenuecat.com/v1/subscribers/7');
  assert.equal(rcRequests[0].auth, 'Bearer sk_test');
  assert.deepEqual(paidCalls, [{ id: 42n, paymentRef: 'rc:2000000123' }]);
  assert.equal(r.status, 'PAID');
  assert.equal(r.sandbox, true);
});

test('a transaction RevenueCat has no record of unlocks nothing (retryable)', async () => {
  await assert.rejects(
    completeStorePurchase(7, { productId: 'quest_unlock_weekly_499', transactionId: 'made-up' }),
    { code: 'PURCHASE_NOT_FOUND', retryable: true },
  );
  rcSubscriber = { non_subscriptions: { quest_unlock_weekly_99: [rcEntry()] } };
  await assert.rejects(
    completeStorePurchase(7, { productId: 'quest_unlock_weekly_499', transactionId: '2000000123' }),
    { code: 'PURCHASE_NOT_FOUND' },
  );
  assert.equal(paidCalls.length, 0);
});

test('sandbox purchases are refused unless the server allows them', async () => {
  delete process.env.IAP_ALLOW_SANDBOX;
  await assert.rejects(
    completeStorePurchase(7, { productId: 'quest_unlock_weekly_499', transactionId: '2000000123' }),
    { code: 'SANDBOX_NOT_ALLOWED' },
  );
  rcSubscriber = { non_subscriptions: { quest_unlock_weekly_499: [rcEntry({ is_sandbox: false })] } };
  const r = await completeStorePurchase(7, { productId: 'quest_unlock_weekly_499', transactionId: '2000000123' });
  assert.equal(r.sandbox, false);
});

test("resending is a no-op for the owner; someone else's payment can't be replayed", async () => {
  usedRow = { id: 42n, user_id: 7n, task_id: 11n, status: 'PAID', access_start: null, access_end: null };
  const r = await completeStorePurchase(7, { productId: 'quest_unlock_weekly_499', transactionId: '2000000123' });
  assert.equal(r.status, 'PAID');
  assert.equal(paidCalls.length, 0);
  usedRow = { ...usedRow, user_id: 99n };
  await assert.rejects(
    completeStorePurchase(7, { productId: 'quest_unlock_weekly_499', transactionId: '2000000123' }),
    { code: 'TRANSACTION_ALREADY_USED' },
  );
});

test('a missing or rejected secret key is reported, not treated as a bad receipt', async () => {
  delete process.env.REVENUECAT_SECRET_API_KEY;
  await assert.rejects(
    completeStorePurchase(7, { productId: 'quest_unlock_weekly_499', transactionId: '2000000123' }),
    { code: 'IAP_NOT_CONFIGURED', retryable: true },
  );
  process.env.REVENUECAT_SECRET_API_KEY = 'sk_bad';
  rcStatus = 401;
  await assert.rejects(
    completeStorePurchase(7, { productId: 'quest_unlock_weekly_499', transactionId: '2000000123' }),
    { code: 'IAP_NOT_CONFIGURED' },
  );
});

const event = (over = {}) => ({
  type: 'NON_RENEWING_PURCHASE', id: 'evt1', app_user_id: '7', original_app_user_id: '$RCAnonymousID:x',
  aliases: [], product_id: 'quest_unlock_weekly_499', transaction_id: '2000000123',
  environment: 'SANDBOX', store: 'TEST_STORE', ...over,
});

test('the webhook unlocks the checkout with the same payment key the app uses', async () => {
  assert.equal(await handleRevenueCatEvent(event()), 'unlocked purchase 42');
  assert.deepEqual(paidCalls, [{ id: 42n, paymentRef: 'rc:2000000123' }]);
});

test('the webhook maps users through aliases and skips what is not ours', async () => {
  assert.match(await handleRevenueCatEvent(event({ app_user_id: '$RCAnonymousID:y', aliases: ['$RCAnonymousID:y', '7'] })), /unlocked/);
  assert.match(await handleRevenueCatEvent(event({ app_user_id: '$RCAnonymousID:y', original_app_user_id: '$RCAnonymousID:y' })), /no HunterX user/);
  assert.match(await handleRevenueCatEvent(event({ product_id: 'pro_monthly' })), /ignored: product/);
  assert.equal(await handleRevenueCatEvent({ type: 'TEST' }), 'test event');
  delete process.env.IAP_ALLOW_SANDBOX;
  assert.equal(await handleRevenueCatEvent(event()), 'ignored: sandbox purchase');
});

test('a webhook with no open checkout is acknowledged, not retried forever', async () => {
  pendingRows = [];
  assert.equal(await handleRevenueCatEvent(event()), 'not granted: NO_PENDING_PURCHASE');
});

test('a refund marks the purchase REFUNDED', async () => {
  assert.equal(await handleRevenueCatEvent(event({ type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT' })), 'refunded');
  assert.deepEqual(refundWhere, { payment_ref: 'rc:2000000123', user_id: 7n, status: 'PAID' });
});

test('webhook auth must match exactly', () => {
  assert.equal(webhookAuthorized('Bearer whsec'), true);
  assert.equal(webhookAuthorized('Bearer whsex'), false);
  assert.equal(webhookAuthorized(undefined), false);
  delete process.env.REVENUECAT_WEBHOOK_AUTH;
  assert.equal(webhookAuthorized('Bearer whsec'), false);
});

test.after(() => { globalThis.fetch = realFetch; });

test("each environment has its own RevenueCat customers (one shared project)", async () => {
  process.env.REVENUECAT_APP_USER_PREFIX = 'uat_';
  try {
    const c = await startStorePurchase(7, 11, 'android');
    assert.equal(c.app_user_id, 'uat_7');
    await completeStorePurchase(7, { productId: 'quest_unlock_weekly_499', transactionId: '2000000123' });
    assert.equal(rcRequests.at(-1).url, 'https://api.revenuecat.com/v1/subscribers/uat_7');
    // Production's user 7 (no prefix) and another environment's are not ours.
    assert.match(await handleRevenueCatEvent(event({ app_user_id: '7', original_app_user_id: '7' })), /no HunterX user/);
    assert.match(await handleRevenueCatEvent(event({ app_user_id: 'local_7', original_app_user_id: 'local_7' })), /no HunterX user/);
    assert.match(await handleRevenueCatEvent(event({ app_user_id: 'uat_7' })), /unlocked/);
  } finally {
    delete process.env.REVENUECAT_APP_USER_PREFIX;
  }
});
