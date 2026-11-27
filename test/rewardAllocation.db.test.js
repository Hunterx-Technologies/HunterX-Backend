// Immediate, percentage-based reward allocation (rewardService.js#allocateTriggerCard,
// via streakService.js#bumpDailyStreak) and its admin configuration
// (adminRewardService.js), against a real Postgres: the row lock, the
// unique constraints, the conditional stock claim and the savepoint are
// the point, so none of it is mocked.
//
// Redis is pointed at a port nothing listens on, so every test here also
// shows allocation doesn't depend on it. Only the push queueing
// (notificationService.createNotification) is replaced, to count pushes
// and to make one fail on demand.
//
// Runs only when TEST_DATABASE_URL is set (CI sets it), and refuses any
// database whose name doesn't contain "test" — every test wipes the tables.
//   TEST_DATABASE_URL=postgresql://…/hunterx_test npx prisma migrate deploy
//   TEST_DATABASE_URL=… npm test
import { test, before, beforeEach, after, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const url = process.env.TEST_DATABASE_URL;
const dbName = url ? new URL(url).pathname.slice(1) : '';
const skip = !url ? 'TEST_DATABASE_URL not set' : !/test/i.test(dbName) ? `refusing "${dbName}" (name must contain "test")` : false;

// Push queueing stand-in. failNext makes the next call fail with a real
// database error inside the completion's transaction.
const pushes = [];
let failNextPush = false;
mock.module(new URL('../src/services/notificationService.js', import.meta.url).href, {
  namedExports: {
    createNotification: async (client, userId, type, title, body, data) => {
      if (failNextPush) {
        failNextPush = false;
        await client.$executeRawUnsafe('SELECT * FROM table_that_does_not_exist');
      }
      pushes.push({ userId: String(userId), type, data });
      return null;
    },
  },
});

describe('reward allocation (Postgres)', { skip }, () => {
  let prisma;
  let pool;
  let redis;
  let rewards;
  let streaks;
  let admin;
  let clock;

  const MINUTE = 60_000;
  const ago = (ms) => new Date(Date.now() - ms);

  async function hunter(id, { longest = 0, streak = 0, lastActive = null } = {}) {
    await prisma.users.create({
      data: {
        id: BigInt(id), hunter_id: `HX${String(id).padStart(5, '0')}`, name: `Hunter${id}`,
        referral_code: `R${String(id).padStart(5, '0')}`, onboarding_done: true, role: 'USER',
      },
    });
    await prisma.user_progression.create({
      data: { user_id: BigInt(id), daily_streak: streak, longest_streak: longest, last_active_date: lastActive },
    });
  }
  const hunters = async (from, count, opts) => { for (let i = 0; i < count; i++) await hunter(from + i, opts); };

  async function reward(days, { activatedAt = ago(MINUTE), isActive = true } = {}) {
    return prisma.reward_triggers.create({ data: { kind: 'STREAK', value: days, description: `${days}-day streak`, is_active: isActive, activated_at: activatedAt } });
  }
  let couponSeq = 0;
  async function coupon(trigger, chance, { stock = null, title = null, ...extra } = {}) {
    couponSeq += 1;
    return prisma.reward_coupons.create({
      data: {
        trigger_id: trigger.id, title: title ?? `HunterX ${couponSeq}`, coupon_code: `HX${couponSeq}`,
        discount_type: 'PERCENT', discount_value: 10, chance_percent: chance, total_quantity: stock, ...extra,
      },
    });
  }

  // One streak completion, as setTaskCompletion does it: the hunter's zone
  // is read before the transaction (getTaskPeriod), then the bump runs in it.
  const complete = async (userId) => {
    await clock.getUserTimezone(BigInt(userId));
    return prisma.$transaction((tx) => streaks.bumpDailyStreak(tx, BigInt(userId)));
  };
  // One allocation attempt, on its own transaction.
  const allocate = (userId, days, opts) => prisma.$transaction((tx) => rewards.allocateTriggerCard(tx, BigInt(userId), 'STREAK', days, opts));

  const allocationsOf = (trigger) => prisma.reward_allocations.findMany({ where: { trigger_id: trigger.id }, orderBy: { id: 'asc' } });
  const cardsOf = (userId) => prisma.user_rewards.findMany({ where: { user_id: BigInt(userId) }, orderBy: { id: 'asc' } });
  const awarded = async (c) => (await prisma.reward_coupons.findUnique({ where: { id: c.id } })).awarded_count;
  const assignedTo = async (c) => prisma.reward_allocations.count({ where: { coupon_id: c.id } });

  before(async () => {
    process.env.DATABASE_URL = url;
    process.env.REDIS_URL = 'redis://127.0.0.1:1'; // nothing listens: Redis is down for every test
    ({ default: prisma, pool } = await import('../src/config/prisma.js'));
    ({ default: redis } = await import('../src/config/redis.js'));
    rewards = await import('../src/services/rewardService.js');
    streaks = await import('../src/services/streakService.js');
    admin = await import('../src/services/adminRewardService.js');
    clock = await import('../src/utils/userClock.js');
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE users, reward_triggers, badges RESTART IDENTITY CASCADE');
    // users.dragon_stage references dragon_stages; a fresh database (CI) has none.
    await prisma.$executeRawUnsafe(`INSERT INTO dragon_stages (id, stage_number, name, rank_name, lore, unlock_message, level_range_start, level_range_end, primary_color, glow_color)
      VALUES (1,1,'Egg','DORMANT','x','x',1,10,'#000000','#000000') ON CONFLICT DO NOTHING`);
    pushes.length = 0;
    failNextPush = false;
    couponSeq = 0;
  });

  after(async () => {
    redis?.disconnect();
    await prisma?.$disconnect();
    await pool?.end();
  });

  // ── 1, 13: immediate allocation, Redis down ──────────────────────

  test('Day 1 after activation: the coupon is assigned in the completion itself, Redis down or not', async () => {
    const { isRedisUp } = await import('../src/config/redis.js');
    assert.equal(isRedisUp(), false);
    await hunter(1);
    const day1 = await reward(1);
    const c = await coupon(day1, 100);

    const unlocked = await complete(1);

    assert.equal(unlocked.rewards.length, 1);
    assert.deepEqual(unlocked.reward_allocations, [{
      category: 'STREAK_1', trigger_id: String(day1.id), kind: 'STREAK', value: 1, assigned: true, reward_id: String(unlocked.rewards[0].id),
    }]);
    const [card] = await cardsOf(1);
    assert.equal(card.coupon_id, c.id);
    assert.equal(card.coupon_code, c.coupon_code);
    const [allocation] = await allocationsOf(day1);
    assert.equal(allocation.outcome, 'ASSIGNED');
    assert.equal(allocation.user_reward_id, card.id);
    assert.equal(await awarded(c), 1);
    assert.deepEqual(pushes.map((p) => p.type), ['REWARD_READY']);
  });

  // ── 2, 16: no retroactive rewards ────────────────────────────────

  test('before activation nothing is considered; activating later never reaches back', async () => {
    await hunters(1, 3);
    const day1 = await reward(1, { activatedAt: new Date(Date.now() + 60 * MINUTE) }); // not yet
    await coupon(day1, 100);

    for (const id of [1, 2, 3]) {
      const unlocked = await complete(id);
      assert.deepEqual(unlocked.reward_allocations, []);
    }
    assert.equal((await allocationsOf(day1)).length, 0);

    // The campaign goes live now. Nobody who completed Day 1 earlier is
    // picked up — there is no sweep — and their next Day 1 (after a
    // broken streak) isn't eligible either: they reached it before.
    await prisma.reward_triggers.update({ where: { id: day1.id }, data: { activated_at: ago(1000) } });
    assert.equal((await allocationsOf(day1)).length, 0);
    await prisma.user_progression.update({ where: { user_id: 1n }, data: { daily_streak: 0, last_active_date: ago(5 * 86_400_000) } });
    const again = await complete(1);
    assert.deepEqual(again.reward_allocations, []);
    assert.equal((await cardsOf(1)).length, 0);

    // A newcomer completing Day 1 now is eligible.
    await hunter(4);
    assert.equal((await complete(4)).reward_allocations[0].assigned, true);
    const listed = (await admin.listTriggers('STREAK'))[0];
    assert.equal(listed.eligible_users, 1);
  });

  test('a hunter whose streak already reached N before is not eligible for the N-day reward', async () => {
    await hunter(1, { longest: 30, streak: 6, lastActive: ago(86_400_000) });
    const day7 = await reward(7);
    await coupon(day7, 100);
    const result = await allocate(1, 7, { reachedBefore: true });
    assert.equal(result.outcome, 'NOT_ELIGIBLE');
    assert.equal((await allocationsOf(day7)).length, 0);
  });

  test('a switched-off reward considers nobody', async () => {
    await hunter(1);
    const day1 = await reward(1, { isActive: false });
    await coupon(day1, 100);
    assert.equal((await allocate(1, 1)).outcome, 'NO_CAMPAIGN');
    assert.equal((await allocationsOf(day1)).length, 0);
  });

  // ── 3, 4, 12: one per category, enforced by the database ─────────

  test('one coupon per reward: a second attempt is ALREADY_CONSIDERED, and the database refuses a second row', async () => {
    await hunter(1);
    const day1 = await reward(1);
    await coupon(day1, 100);

    assert.equal((await allocate(1, 1)).outcome, 'ASSIGNED');
    assert.equal((await allocate(1, 1)).outcome, 'ALREADY_CONSIDERED');
    assert.equal((await cardsOf(1)).length, 1);

    await assert.rejects(
      prisma.reward_allocations.create({ data: { trigger_id: day1.id, user_id: 1n, completed_at: new Date(), outcome: 'NO_ALLOCATION_AVAILABLE' } }),
      (err) => err.code === 'P2002',
    );
  });

  test('a separate reward for Day 7 and Day 30', async () => {
    await hunter(1);
    for (const days of [1, 7, 30]) await coupon(await reward(days), 100);
    for (const days of [1, 7, 30]) assert.equal((await allocate(1, days)).outcome, 'ASSIGNED');
    assert.equal((await cardsOf(1)).length, 3);
  });

  test('duplicate concurrent requests from one hunter create exactly one assignment, and none fails', async () => {
    await hunter(1);
    const day1 = await reward(1);
    const c = await coupon(day1, 100);

    const outcomes = (await Promise.all(Array.from({ length: 8 }, () => allocate(1, 1)))).map((r) => r.outcome);
    assert.equal(outcomes.filter((o) => o === 'ASSIGNED').length, 1);
    assert.equal(outcomes.filter((o) => o === 'ALREADY_CONSIDERED').length, 7);
    assert.equal((await allocationsOf(day1)).length, 1);
    assert.equal((await cardsOf(1)).length, 1);
    assert.equal(await awarded(c), 1);
  });

  // ── 5, 10: quotas follow the eligible population ─────────────────

  test('targets follow the population: a lone 50% coupon goes to every second hunter, the first included', async () => {
    await hunters(1, 6);
    const day1 = await reward(1);
    await coupon(day1, 50);
    const got = [];
    for (let id = 1; id <= 6; id++) got.push((await complete(id)).reward_allocations[0].assigned);
    // Total owed = P × 50% to the nearest hunter, half up: P=1 → 1, P=2 → 1, P=3 → 2 …
    assert.deepEqual(got, [true, false, true, false, true, false]);
  });

  test('no coupon once every quota is reached — and those hunters are never revisited', async () => {
    await hunters(1, 12);
    const day1 = await reward(1);
    const c = await coupon(day1, 10); // 1 in 10
    const got = [];
    for (let id = 1; id <= 12; id++) got.push((await complete(id)).reward_allocations[0]);
    // 10% of 5 hunters = 0.5 → the 5th hunter; the next one is due at the 15th.
    assert.deepEqual(got.map((a) => a.assigned), [false, false, false, false, true, false, false, false, false, false, false, false]);
    assert.equal(got[0].reason, 'NO_ALLOCATION_AVAILABLE');

    // Raising the chance afterwards serves the next hunters only.
    await admin.setCouponChances(String(day1.id), [{ id: String(c.id), chance_percent: 100 }], 'STREAK');
    for (const id of [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12]) {
      assert.equal((await allocate(id, 1)).outcome, 'ALREADY_CONSIDERED');
      assert.equal((await cardsOf(id)).length, 0);
    }
    await hunter(13);
    assert.equal((await allocate(13, 1)).outcome, 'ASSIGNED');
  });

  // ── D1: cumulative targets, every hunter at 100% ─────────────────

  const couponsOf = async (userIds) => Promise.all(userIds.map(async (id) => (await cardsOf(id))[0]?.coupon_id ?? null));

  test('five coupons at 20% each: the first five hunters each get exactly one coupon, five different ones', async () => {
    await hunters(1, 10);
    const day1 = await reward(1);
    for (let i = 1; i <= 5; i++) await coupon(day1, 20, { title: `HunterX ${i * 10}` });

    for (let id = 1; id <= 5; id++) {
      const [a] = (await complete(id)).reward_allocations;
      assert.equal(a.assigned, true, `hunter ${id} got a coupon`);
    }
    const first5 = await couponsOf([1, 2, 3, 4, 5]);
    assert.equal(new Set(first5.map(String)).size, 5, 'one of each');

    // Hunters 6–10: every one gets a coupon too, one of each again.
    for (let id = 6; id <= 10; id++) assert.equal((await complete(id)).reward_allocations[0].assigned, true);
    const counts = (await prisma.reward_allocations.groupBy({ by: ['coupon_id'], where: { trigger_id: day1.id }, _count: { _all: true } })).map((r) => r._count._all);
    assert.deepEqual(counts.sort(), [2, 2, 2, 2, 2]);
    for (let id = 1; id <= 10; id++) assert.equal((await cardsOf(id)).length, 1, 'exactly one card each');
  });

  test('two coupons at 50% each: the first two hunters each get one, one of each', async () => {
    await hunters(1, 2);
    const day1 = await reward(1);
    const a = await coupon(day1, 50);
    const b = await coupon(day1, 50);
    for (const id of [1, 2]) assert.equal((await complete(id)).reward_allocations[0].assigned, true);
    assert.deepEqual([await assignedTo(a), await assignedTo(b)], [1, 1]);
  });

  test('three coupons at 33.33 / 33.33 / 33.34: every hunter gets one, two of each after six', async () => {
    await hunters(1, 6);
    const day1 = await reward(1);
    const cs = [await coupon(day1, 33.33), await coupon(day1, 33.33), await coupon(day1, 33.34)];
    for (let id = 1; id <= 6; id++) assert.equal((await complete(id)).reward_allocations[0].assigned, true);
    // The 33.34% coupon has the largest share of the first hunter.
    assert.equal(String((await cardsOf(1))[0].coupon_id), String(cs[2].id));
    assert.deepEqual(await Promise.all(cs.map(assignedTo)), [2, 2, 2]);
  });

  test('one coupon at 1%: the first is due at the 50th hunter (0.5 rounds up), not the 100th', async () => {
    await hunters(1, 60);
    const day1 = await reward(1);
    const c = await coupon(day1, 1);
    const winners = [];
    for (let id = 1; id <= 60; id++) if ((await complete(id)).reward_allocations[0].assigned) winners.push(id);
    assert.deepEqual(winners, [50]);
    assert.equal(await awarded(c), 1);
  });

  test('below 100%: of 20 hunters at 25/30/20/10 (85%), exactly 17 get a coupon, each coupon its share', async () => {
    await hunters(1, 20);
    const day1 = await reward(1);
    const cs = [await coupon(day1, 25), await coupon(day1, 30), await coupon(day1, 20), await coupon(day1, 10)];
    let assigned = 0;
    for (let id = 1; id <= 20; id++) if ((await complete(id)).reward_allocations[0].assigned) assigned++;
    assert.equal(assigned, 17);
    assert.deepEqual(await Promise.all(cs.map(assignedTo)), [5, 6, 4, 2]);
    const reasons = (await allocationsOf(day1)).filter((a) => a.outcome === 'NO_ALLOCATION_AVAILABLE').length;
    assert.equal(reasons, 3, 'the unallocated 15% stays unallocated');
  });

  test('the QA scenario: 5 × 20% with HunterX 50 limited to 2 — its share is not handed on; a restock serves later hunters only', async () => {
    await hunters(1, 20);
    const day1 = await reward(1);
    const others = [];
    for (let i = 1; i <= 4; i++) others.push(await coupon(day1, 20, { title: `HunterX ${i * 10}` }));
    const hx50 = await coupon(day1, 20, { title: 'HunterX 50', stock: 2 });

    const got = [];
    for (let id = 1; id <= 15; id++) got.push((await complete(id)).reward_allocations[0].assigned);
    assert.equal(await awarded(hx50), 2, 'never past its quantity');
    assert.deepEqual(await Promise.all(others.map(assignedTo)), [3, 3, 3, 3], 'the others stay at their own 20%');
    assert.equal(got.filter((g) => !g).length, 1, "HunterX 50's third unit had no stock: that hunter gets none");
    const missed = got.findIndex((g) => !g) + 1;

    await admin.updateCoupon(String(hx50.id), { total_quantity: 3 });
    assert.equal((await allocate(missed, 1)).outcome, 'ALREADY_CONSIDERED', 'no retroactive grant');
    assert.equal((await cardsOf(missed)).length, 0);
    // Hunters 16–20 (P 16–20, shares 3.2 … 4 each) all get one; the
    // restocked unit is among them, and the others reach exactly their 4.
    for (let id = 16; id <= 20; id++) assert.equal((await complete(id)).reward_allocations[0].assigned, true, `hunter ${id}`);
    assert.equal(await awarded(hx50), 3);
    assert.deepEqual(await Promise.all(others.map(assignedTo)), [4, 4, 4, 4]);
  });

  test('50 hunters at once on five 20% coupons: all 50 get exactly one, ten of each', async () => {
    await hunters(1, 50);
    const day1 = await reward(1);
    const cs = [];
    for (let i = 0; i < 5; i++) cs.push(await coupon(day1, 20));
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => complete(i + 1)));
    assert.equal(results.filter((r) => r.reward_allocations[0]?.assigned).length, 50);
    assert.deepEqual(await Promise.all(cs.map(assignedTo)), [10, 10, 10, 10, 10]);
    assert.equal(await prisma.user_rewards.count({ where: { trigger_id: day1.id } }), 50);
    assert.equal(new Set((await allocationsOf(day1)).map((a) => String(a.user_id))).size, 50, 'no hunter twice');
  });

  // ── 6, 7, 8: inventory ───────────────────────────────────────────

  test('limited stock: never more than the quantity; the rest get none; a restock serves only later hunters', async () => {
    await hunters(1, 5);
    const day1 = await reward(1);
    const c = await coupon(day1, 100, { stock: 2 });
    const got = [];
    for (let id = 1; id <= 4; id++) got.push((await complete(id)).reward_allocations[0].assigned);
    assert.deepEqual(got, [true, true, false, false]);
    assert.equal(await awarded(c), 2);

    await admin.updateCoupon(String(c.id), { total_quantity: 3 });
    assert.equal((await allocate(3, 1)).outcome, 'ALREADY_CONSIDERED');
    assert.equal((await complete(5)).reward_allocations[0].assigned, true);
    assert.equal(await awarded(c), 3);
  });

  test('an exhausted coupon\'s share is not passed to the others', async () => {
    await hunters(1, 10);
    const day1 = await reward(1);
    const a = await coupon(day1, 50, { stock: 1 });
    const b = await coupon(day1, 50);
    for (let id = 1; id <= 10; id++) await complete(id);
    assert.equal(await assignedTo(a), 1);
    assert.equal(await assignedTo(b), 5, 'B stays at its own 50% target');
  });

  test('unlimited stock: limited only by the percentage', async () => {
    await hunters(1, 20);
    const day1 = await reward(1);
    const c = await coupon(day1, 100);
    for (let id = 1; id <= 20; id++) await complete(id);
    assert.equal(await assignedTo(c), 20);
    assert.equal(await awarded(c), 20);
  });

  // ── 11: concurrency ──────────────────────────────────────────────

  test('50 hunters at once, 10 in stock: exactly 10 assigned, no duplicates, nothing lost (default transaction limits)', async () => {
    await hunters(1, 50);
    const day1 = await reward(1);
    const c = await coupon(day1, 100, { stock: 10 });

    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => complete(i + 1)));
    const assigned = results.filter((r) => r.reward_allocations[0]?.assigned).length;

    assert.equal(assigned, 10);
    assert.equal(await awarded(c), 10);
    assert.equal(await assignedTo(c), 10);
    const allocations = await allocationsOf(day1);
    assert.equal(allocations.length, 50, 'every hunter considered exactly once');
    assert.equal(new Set(allocations.map((a) => a.user_id)).size, 50);
    assert.equal(await prisma.user_rewards.count({ where: { trigger_id: day1.id } }), 10);
  });

  test('50 hunters at once across two percentage coupons: each lands exactly on its share', async () => {
    await hunters(1, 50);
    const day1 = await reward(1);
    const a = await coupon(day1, 20);
    const b = await coupon(day1, 30);
    await Promise.all(Array.from({ length: 50 }, (_, i) => complete(i + 1)));
    assert.deepEqual([await assignedTo(a), await assignedTo(b)], [10, 15]);
    assert.equal((await allocationsOf(day1)).length, 50);
  });

  // ── 9: changing percentages ──────────────────────────────────────

  test('changing chances keeps every assignment; a coupon over its new target waits until the target passes it', async () => {
    await hunters(1, 11);
    const day1 = await reward(1);
    const a = await coupon(day1, 100);
    const b = await coupon(day1, 0);
    for (let id = 1; id <= 4; id++) await complete(id);
    const before = await prisma.user_rewards.findMany({ orderBy: { id: 'asc' } });
    assert.equal(before.length, 4);

    await admin.setCouponChances(String(day1.id), [{ id: String(a.id), chance_percent: 50 }, { id: String(b.id), chance_percent: 50 }], 'STREAK', 1);
    assert.deepEqual(await prisma.user_rewards.findMany({ orderBy: { id: 'asc' } }), before, 'nothing revoked or rewritten');

    // P=5..8: A's target (P/2, rounded down or up) stays ≤ 4, so every
    // one of these hunters gets B — still one coupon each at 100%.
    for (let id = 5; id <= 8; id++) assert.equal((await complete(id)).reward_allocations[0].assigned, true);
    assert.equal(await assignedTo(a), 4);
    assert.equal(await assignedTo(b), 4);
    // P=9..11: both are level, so they take turns again.
    for (let id = 9; id <= 11; id++) assert.equal((await complete(id)).reward_allocations[0].assigned, true);
    const [na, nb] = [await assignedTo(a), await assignedTo(b)];
    assert.equal(na + nb, 11);
    assert.ok([5, 6].includes(na) && [5, 6].includes(nb), `A ${na}, B ${nb}`);

    const [entry] = await prisma.reward_config_audit.findMany({ where: { action: 'CHANCES_SET' } });
    assert.equal(entry.admin_id, 1n);
    assert.deepEqual(entry.before, { [String(a.id)]: 100, [String(b.id)]: 0 });
    assert.deepEqual(entry.after, { [String(a.id)]: 50, [String(b.id)]: 50 });
  });

  // ── 14: notification failure ─────────────────────────────────────

  test('a push that fails to queue never undoes the assignment', async () => {
    await hunter(1);
    const day1 = await reward(1);
    await coupon(day1, 100);
    failNextPush = true;

    const unlocked = await complete(1);

    assert.equal(unlocked.reward_allocations[0].assigned, true);
    assert.equal((await cardsOf(1)).length, 1);
    assert.equal((await allocationsOf(day1))[0].outcome, 'ASSIGNED');
    assert.equal(pushes.length, 0);
    // The app still finds it on its next open.
    assert.equal((await rewards.listUnseenRewards(1n)).rewards.length, 1);
  });

  // ── 15: admin validation, stats, audit ───────────────────────────

  test('admin: chances can\'t add up to more than 100%, be negative, or repeat a code', async () => {
    await hunter(1); // the admin, for the audit rows
    const day1 = await admin.createTrigger({ kind: 'STREAK', value: 1 }, 1);
    const body = (code, chance) => ({ title: code, coupon_code: code, discount_type: 'PERCENT', discount_value: 10, chance_percent: chance });
    const reason = (re) => (err) => re.test(err.reason ?? err.message);

    const a = await admin.createCoupon(day1.id, body('HX10', 60), null, 'STREAK', 1);
    await assert.rejects(admin.createCoupon(day1.id, body('HX20', 41), null, 'STREAK'), reason(/add up to 101% — at most 100% \(40% is left\)/));
    await assert.rejects(admin.createCoupon(day1.id, body('HX20', -1), null, 'STREAK'), reason(/from 0 to 100/));
    await assert.rejects(admin.createCoupon(day1.id, body('HX20', 12.345), null, 'STREAK'), reason(/2 decimal places/));
    await assert.rejects(admin.createCoupon(day1.id, { ...body('HX20', 10), chance_percent: undefined }, null, 'STREAK'), reason(/chance_percent is required/));
    await assert.rejects(admin.createCoupon(day1.id, body('hx10', 10), null, 'STREAK'), reason(/already uses the code/));
    await assert.rejects(admin.createCoupon(day1.id, { ...body('HX20', 10), total_quantity: -1 }, null, 'STREAK'), reason(/total_quantity/));
    const b = await admin.createCoupon(day1.id, body('HX20', 40), null, 'STREAK');

    await assert.rejects(admin.updateCoupon(b.id, { chance_percent: 40.01 }), reason(/at most 100%/));
    await assert.rejects(
      admin.setCouponChances(day1.id, [{ id: a.id, chance_percent: 60 }, { id: b.id, chance_percent: 40.5 }], 'STREAK'),
      reason(/at most 100% \(they add up to 100.5%\)/),
    );
    // A switched-off coupon doesn't count towards the 100%.
    await admin.updateCoupon(b.id, { is_active: false });
    await admin.createCoupon(day1.id, body('HX30', 40), null, 'STREAK');
    await assert.rejects(admin.updateCoupon(b.id, { is_active: true }), reason(/at most 100%/));

    const actions = (await prisma.reward_config_audit.findMany({ orderBy: { id: 'asc' } })).map((r) => r.action);
    assert.deepEqual(actions, ['TRIGGER_CREATED', 'COUPON_CREATED', 'COUPON_CREATED', 'COUPON_UPDATED', 'COUPON_CREATED']);
  });

  test('admin listing: eligible users, targets, assigned, remaining quota, stock and status per coupon', async () => {
    await hunters(1, 10);
    const day1 = await reward(1);
    await coupon(day1, 25, { title: 'HunterX 10' });
    await coupon(day1, 30, { title: 'HunterX 20', stock: 1 });
    await coupon(day1, 20, { title: 'HunterX 30' });
    await coupon(day1, 10, { title: 'HunterX 40' });
    for (let id = 1; id <= 10; id++) await complete(id);

    const [listed] = await admin.listTriggers('STREAK');
    assert.equal(listed.is_live, true);
    assert.equal(listed.status, 'ACTIVE');
    assert.equal(listed.total_percent, 85);
    assert.equal(listed.unallocated_percent, 15);
    assert.equal(listed.eligible_users, 10);
    const byTitle = Object.fromEntries(listed.coupons.map((c) => [c.title, c.allocation]));
    // P=10: shares 2.5 / 3 / 2 / 1, 8.5 in all → 9 owed; HunterX 10 has the
    // largest fraction so takes the 9th. HunterX 20 took the first hunter
    // (largest share of one: 0.3), then ran out.
    assert.deepEqual(Object.values(byTitle).map((a) => a.target), [3, 3, 2, 1]);
    assert.deepEqual(byTitle['HunterX 20'], { target: 3, assigned: 1, remaining_quota: 2, available_stock: 0, status: 'OUT_OF_STOCK' });
    for (const a of Object.values(byTitle)) assert.ok(a.assigned <= a.target, JSON.stringify(a));
    assert.equal(listed.assigned_count, Object.values(byTitle).reduce((sum, a) => sum + a.assigned, 0));
    assert.equal(listed.lifetime_eligible, 10);
    assert.equal(listed.lifetime_assigned, listed.assigned_count);
    assert.equal(listed.historical_assigned, 0);
  });

  // ── D5: coupon statuses ──────────────────────────────────────────

  test('admin statuses: Waiting for hunters before anyone completes; Pending / Quota reached / Out of stock after; Scheduled and reward off override', async () => {
    await hunters(1, 2);
    const day1 = await reward(1);
    for (let i = 1; i <= 4; i++) await coupon(day1, 20, { title: `HunterX ${i * 10}` });
    await coupon(day1, 20, { title: 'HunterX 50', stock: 1 });
    const statuses = async () => (await admin.listTriggers('STREAK'))[0].coupons.map((c) => c.allocation.status);

    assert.deepEqual(await statuses(), Array(5).fill('WAITING_FOR_HUNTERS'), 'no QUOTA REACHED on new coupons');

    await complete(1);
    const after1 = await statuses();
    assert.equal(after1.filter((s) => s === 'QUOTA_REACHED' || s === 'OUT_OF_STOCK').length, 1, `the coupon hunter 1 got: ${after1}`);
    assert.equal(after1.filter((s) => s === 'PENDING_ALLOCATION').length, 4);

    await prisma.reward_coupons.updateMany({ where: { trigger_id: day1.id, title: 'HunterX 50' }, data: { awarded_count: 1 } });
    assert.equal((await statuses())[4], 'OUT_OF_STOCK');

    await prisma.reward_triggers.update({ where: { id: day1.id }, data: { activated_at: new Date(Date.now() + 60 * MINUTE) } });
    const [scheduled] = await admin.listTriggers('STREAK');
    assert.equal(scheduled.status, 'SCHEDULED');
    assert.deepEqual(scheduled.coupons.map((c) => c.allocation.status), Array(5).fill('SCHEDULED'));

    await prisma.reward_triggers.update({ where: { id: day1.id }, data: { is_active: false, activated_at: ago(MINUTE) } });
    const [off] = await admin.listTriggers('STREAK');
    assert.equal(off.status, 'INACTIVE');
    assert.deepEqual(off.coupons.map((c) => c.allocation.status), Array(5).fill('REWARD_INACTIVE'));
  });

  // ── D4: moving the activation never hides what was assigned ──────

  test('moving the activation keeps every historical card and allocation, counted as lifetime / historical', async () => {
    await hunters(1, 5);
    const day1 = await reward(1, { activatedAt: ago(60 * MINUTE) });
    await coupon(day1, 100);
    for (let id = 1; id <= 3; id++) await complete(id);
    const cardsBefore = await prisma.user_rewards.findMany({ orderBy: { id: 'asc' } });
    const allocationsBefore = await allocationsOf(day1);

    // Moved forward past those completions: a new window starts.
    await admin.updateTrigger(String(day1.id), { activated_at: new Date().toISOString() }, 'STREAK', 1);
    let [listed] = await admin.listTriggers('STREAK');
    assert.deepEqual(
      [listed.eligible_users, listed.assigned_count, listed.lifetime_eligible, listed.lifetime_assigned, listed.historical_eligible, listed.historical_assigned],
      [0, 0, 3, 3, 3, 3],
    );
    assert.equal(listed.cards_granted, 3);
    assert.deepEqual(await prisma.user_rewards.findMany({ orderBy: { id: 'asc' } }), cardsBefore, 'cards untouched');
    assert.deepEqual(await allocationsOf(day1), allocationsBefore, 'allocations untouched');

    // The earlier hunters are not considered again in the new window.
    for (let id = 1; id <= 3; id++) assert.equal((await allocate(id, 1)).outcome, 'ALREADY_CONSIDERED');
    // A new hunter is: the current window counts them, lifetime counts all.
    await complete(4);
    [listed] = await admin.listTriggers('STREAK');
    assert.deepEqual([listed.eligible_users, listed.assigned_count, listed.lifetime_eligible, listed.lifetime_assigned], [1, 1, 4, 4]);

    // Moved back before everything: one window again, nothing double-counted.
    await admin.updateTrigger(String(day1.id), { activated_at: ago(120 * MINUTE).toISOString() }, 'STREAK', 1);
    [listed] = await admin.listTriggers('STREAK');
    assert.deepEqual([listed.eligible_users, listed.assigned_count, listed.historical_eligible, listed.historical_assigned], [4, 4, 0, 0]);
  });

  test('moving the activation before anyone completes changes nothing but the window', async () => {
    await hunters(1, 2);
    const day1 = await reward(1, { activatedAt: new Date(Date.now() + 60 * MINUTE) });
    await coupon(day1, 100);
    assert.deepEqual((await complete(1)).reward_allocations, [], 'scheduled: not considered');
    await admin.updateTrigger(String(day1.id), { activated_at: ago(MINUTE).toISOString() }, 'STREAK', 1);
    const [listed] = await admin.listTriggers('STREAK');
    assert.deepEqual([listed.status, listed.lifetime_eligible, listed.eligible_users], ['ACTIVE', 0, 0]);
    assert.equal((await complete(2)).reward_allocations[0].assigned, true);
  });

  // ── D6: configuration history ────────────────────────────────────

  test('history: every change to a reward, oldest first, with the admin and before → after', async () => {
    await hunter(1); // the admin
    await prisma.users.update({ where: { id: 1n }, data: { name: 'Admin One', email: 'admin.one@example.test' } });
    const day1 = await admin.createTrigger({ kind: 'STREAK', value: 1 }, 1);
    const body = (code, chance) => ({ title: code, coupon_code: code, discount_type: 'PERCENT', discount_value: 10, chance_percent: chance });
    const a = await admin.createCoupon(day1.id, body('HX10', 50), null, 'STREAK', 1);
    const b = await admin.createCoupon(day1.id, body('HX20', 50), null, 'STREAK', 1);
    await admin.updateCoupon(b.id, { total_quantity: 5 }, null, 1);
    await admin.setCouponChances(day1.id, [{ id: a.id, chance_percent: 70 }, { id: b.id, chance_percent: 30 }], 'STREAK', 1);
    const later = new Date(Date.now() + 86_400_000).toISOString();
    await admin.updateTrigger(day1.id, { activated_at: later }, 'STREAK', null);

    const history = await admin.listTriggerHistory(day1.id, 'STREAK');
    assert.deepEqual(history.map((h) => h.action), ['TRIGGER_CREATED', 'COUPON_CREATED', 'COUPON_CREATED', 'COUPON_UPDATED', 'CHANCES_SET', 'TRIGGER_UPDATED']);
    assert.deepEqual(history[0].admin, { id: '1', name: 'Admin One', email: 'admin.one@example.test' });
    assert.equal(history[5].admin, null, 'a change without a known admin says so');

    const stock = history[3];
    assert.equal(stock.coupon.title, 'HX20');
    assert.deepEqual(stock.changes, [{ field: 'total_quantity', before: null, after: 5 }], 'an update lists only what changed');

    assert.deepEqual(history[4].changes, [
      { field: 'chance_percent', coupon: { id: a.id, title: 'HX10' }, before: 50, after: 70 },
      { field: 'chance_percent', coupon: { id: b.id, title: 'HX20' }, before: 50, after: 30 },
    ]);
    const activation = history[5].changes.find((c) => c.field === 'activated_at');
    assert.equal(activation.after, later);
    assert.ok(activation.before);
    for (let i = 1; i < history.length; i++) assert.ok(new Date(history[i].at) >= new Date(history[i - 1].at), 'chronological');

    // Reading it writes nothing.
    const rows = await prisma.reward_config_audit.count();
    await admin.listTriggerHistory(day1.id, 'STREAK');
    assert.equal(await prisma.reward_config_audit.count(), rows);
    await assert.rejects(admin.listTriggerHistory(day1.id, 'LEVEL_UP'), /TRIGGER_NOT_FOUND/);
  });

  test('admin: switching on a never-activated reward activates it now; moving activation is audited', async () => {
    await hunter(1); // the admin
    const t = await prisma.reward_triggers.create({ data: { kind: 'STREAK', value: 3, is_active: false } });
    const on = await admin.updateTrigger(String(t.id), { is_active: true }, 'STREAK', 1);
    assert.ok(on.activated_at && on.is_live);
    const later = new Date(Date.now() + 86_400_000).toISOString();
    const moved = await admin.updateTrigger(String(t.id), { activated_at: later }, 'STREAK', 1);
    assert.equal(moved.is_live, false);
    assert.equal(new Date(moved.activated_at).toISOString(), later);
    const audits = await prisma.reward_config_audit.findMany({ where: { action: 'TRIGGER_UPDATED' }, orderBy: { id: 'asc' } });
    assert.equal(audits.length, 2);
    assert.equal(audits[1].after.activated_at, later);
  });

  test('admin: a reward that has considered anyone (even without a coupon) can\'t be deleted', async () => {
    await hunter(1);
    const day1 = await reward(1);
    await coupon(day1, 0);
    assert.equal((await allocate(1, 1)).outcome, 'NO_ALLOCATION_AVAILABLE');
    await assert.rejects(admin.deleteTrigger(String(day1.id), 'STREAK'), /TRIGGER_IN_USE/);
  });

  // ── Migration: weights → percentages ─────────────────────────────

  test('migration converts weights to percentages only where they already added up to 100', async () => {
    const sql = readFileSync(new URL('../prisma/migrations/20261121000000_percentage_reward_allocation/migration.sql', import.meta.url), 'utf8');
    const convert = sql.match(/UPDATE "reward_coupons" c SET "chance_percent"[\s\S]*?;/)[0];

    const exact = await reward(1);
    const relative = await reward(7);
    const e1 = await coupon(exact, 0, { weight: 60 });
    const e2 = await coupon(exact, 0, { weight: 40 });
    const off = await coupon(exact, 0, { weight: 5, is_active: false });
    const r1 = await coupon(relative, 0, { weight: 1 });
    const r2 = await coupon(relative, 0, { weight: 3 });

    await prisma.$executeRawUnsafe(convert);
    const chance = async (c) => Number((await prisma.reward_coupons.findUnique({ where: { id: c.id } })).chance_percent);
    assert.deepEqual([await chance(e1), await chance(e2), await chance(off)], [60, 40, 0]);
    assert.deepEqual([await chance(r1), await chance(r2)], [0, 0], 'relative weights need an admin to set chances');
  });

  test('the database refuses stock below what was awarded, and chances outside 0–100', async () => {
    const day1 = await reward(1);
    const c = await coupon(day1, 50, { stock: 1 });
    await prisma.reward_coupons.update({ where: { id: c.id }, data: { awarded_count: 1 } });
    await assert.rejects(prisma.$executeRaw`UPDATE reward_coupons SET awarded_count = 2 WHERE id = ${c.id}`, /ck_reward_coupons_stock/);
    await assert.rejects(prisma.$executeRaw`UPDATE reward_coupons SET chance_percent = 101 WHERE id = ${c.id}`, /ck_reward_coupons_chance|numeric field overflow/);
  });
});
