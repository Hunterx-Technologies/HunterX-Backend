// Birthday reward eligibility (rewardService.js#ensureBirthdayCard): the
// BIRTHDAY reward must have been live at the hunter's own local midnight —
// the moment their birthday began. One switched on or activated later that
// day gives nothing for this birthday, however often the app is opened.
// ensureBirthdayCard is what both the local-midnight job
// (cron/midnight.js#runLocalMidnight) and the app-open check
// (listUnseenRewards) call, so it is tested directly.
//
// Runs only when TEST_DATABASE_URL is set and names a "test" database —
// every test wipes the tables.
import { test, before, beforeEach, after, describe, mock } from 'node:test';
import assert from 'node:assert/strict';

const url = process.env.TEST_DATABASE_URL;
const dbName = url ? new URL(url).pathname.slice(1) : '';
const skip = !url ? 'TEST_DATABASE_URL not set' : !/test/i.test(dbName) ? `refusing "${dbName}" (name must contain "test")` : false;

mock.module(new URL('../src/services/notificationService.js', import.meta.url).href, {
  namedExports: { createNotification: async () => null },
});

describe('birthday reward: live at the hunter\'s local midnight (Postgres)', { skip }, () => {
  let prisma, pool, redis, rewards, admin, clock;
  const DAY = 86_400_000;

  // A hunter whose birthday is today in `tz`.
  async function hunter(id, tz, dob = null) {
    const today = clock.getLocalDateOnly(tz);
    await prisma.users.create({
      data: {
        id: BigInt(id), hunter_id: `HX${String(id).padStart(5, '0')}`, name: `Hunter${id}`,
        referral_code: `R${String(id).padStart(5, '0')}`, onboarding_done: true, role: 'USER',
        date_of_birth: dob ?? new Date(Date.UTC(1995, today.getUTCMonth(), today.getUTCDate())),
      },
    });
    await prisma.user_progression.create({ data: { user_id: BigInt(id) } });
    await prisma.user_settings.create({ data: { user_id: BigInt(id), timezone: tz } });
    clock.forgetUserTimezone(id);
    return rewards.localDayStart(today, tz); // this birthday's local midnight
  }

  // The birthday reward, created (and audited) well before any midnight
  // in these tests, live unless `isActive` is false.
  async function birthdayReward({ isActive = true, chance = 100 } = {}) {
    const old = new Date(Date.now() - 10 * DAY);
    const t = await prisma.reward_triggers.create({ data: { kind: 'BIRTHDAY', value: 0, description: 'Birthday', is_active: isActive, activated_at: old } });
    await prisma.reward_config_audit.create({
      data: { trigger_id: t.id, action: 'TRIGGER_CREATED', created_at: old, after: { kind: 'BIRTHDAY', value: 0, is_active: isActive, activated_at: old.toISOString() } },
    });
    await prisma.reward_coupons.create({
      data: { trigger_id: t.id, title: 'HBD', coupon_code: 'HBD10', discount_type: 'PERCENT', discount_value: 10, chance_percent: chance },
    });
    return t;
  }
  // An admin change recorded at `at`, as adminRewardService.updateTrigger writes it.
  const auditChange = (t, at, beforeState, afterState) => prisma.reward_config_audit.create({
    data: { trigger_id: t.id, action: 'TRIGGER_UPDATED', created_at: at, before: beforeState, after: afterState },
  });
  const cardsOf = (id) => prisma.user_rewards.findMany({ where: { user_id: BigInt(id) }, orderBy: { id: 'asc' } });
  const allocationsOf = (id) => prisma.reward_allocations.findMany({ where: { user_id: BigInt(id) } });

  before(async () => {
    process.env.DATABASE_URL = url;
    process.env.REDIS_URL = 'redis://127.0.0.1:1';
    ({ default: prisma, pool } = await import('../src/config/prisma.js'));
    ({ default: redis } = await import('../src/config/redis.js'));
    rewards = await import('../src/services/rewardService.js');
    admin = await import('../src/services/adminRewardService.js');
    clock = await import('../src/utils/userClock.js');
  });
  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE users, reward_triggers, reward_config_audit RESTART IDENTITY CASCADE');
    // users.dragon_stage references dragon_stages; a fresh database (CI) has none.
    await prisma.$executeRawUnsafe(`INSERT INTO dragon_stages (id, stage_number, name, rank_name, lore, unlock_message, level_range_start, level_range_end, primary_color, glow_color)
      VALUES (1,1,'Egg','DORMANT','x','x',1,10,'#000000','#000000') ON CONFLICT DO NOTHING`);
  });
  after(async () => {
    redis?.disconnect();
    await prisma?.$disconnect();
    await pool?.end();
  });

  test('A: live at local midnight → one birthday card', async () => {
    await hunter(1, 'Asia/Kolkata');
    await birthdayReward();
    const card = await rewards.ensureBirthdayCard(1n);
    assert.ok(card, 'granted');
    assert.equal(card.period, clock.getLocalDateOnly('Asia/Kolkata').getUTCFullYear(), 'once a year: period = the hunter\'s local year');
    assert.equal((await cardsOf(1)).length, 1);
  });

  test('B: off at local midnight, switched on later that day → nothing this year, on any app open', async () => {
    await hunter(1, 'Asia/Kolkata');
    const t = await birthdayReward({ isActive: false });
    assert.equal(await rewards.ensureBirthdayCard(1n), null, 'midnight run: reward off');

    // The admin switches it on now — after the hunter's midnight (audited).
    await admin.updateTrigger(String(t.id), { is_active: true }, 'BIRTHDAY', null);
    for (let i = 0; i < 3; i++) {
      assert.equal(await rewards.ensureBirthdayCard(1n), null);
      assert.deepEqual((await rewards.listUnseenRewards(1n)).rewards, [], 'app open grants nothing');
    }
    assert.equal((await cardsOf(1)).length, 0);
    assert.equal((await allocationsOf(1)).length, 0);
  });

  test('B2: activated (not just switched on) after local midnight → nothing this year', async () => {
    const midnight = await hunter(1, 'Asia/Kolkata');
    const t = await prisma.reward_triggers.create({ data: { kind: 'BIRTHDAY', value: 0, is_active: true, activated_at: new Date(midnight.getTime() + 60_000) } });
    await prisma.reward_coupons.create({ data: { trigger_id: t.id, title: 'HBD', coupon_code: 'HBD10', discount_type: 'PERCENT', discount_value: 10, chance_percent: 100 } });
    assert.equal(await rewards.ensureBirthdayCard(1n), null);
    // Moving the activation back to before midnight, later, doesn't undo it.
    await admin.updateTrigger(String(t.id), { activated_at: new Date(midnight.getTime() - DAY).toISOString() }, 'BIRTHDAY', null);
    assert.equal(await rewards.ensureBirthdayCard(1n), null);
    assert.equal((await cardsOf(1)).length, 0);
  });

  test('B3: created after local midnight → nothing this year', async () => {
    await hunter(1, 'Asia/Kolkata');
    const created = await admin.createTrigger({ kind: 'BIRTHDAY', activated_at: new Date(Date.now() - 2 * DAY).toISOString() }, null);
    await prisma.reward_coupons.create({ data: { trigger_id: BigInt(created.id), title: 'HBD', coupon_code: 'HBD10', discount_type: 'PERCENT', discount_value: 10, chance_percent: 100 } });
    assert.equal(await rewards.ensureBirthdayCard(1n), null);
  });

  test('C: live at midnight and granted; switched off later that day → the card stays', async () => {
    await hunter(1, 'Asia/Kolkata');
    const t = await birthdayReward();
    await rewards.ensureBirthdayCard(1n);
    const [card] = await cardsOf(1);
    await admin.updateTrigger(String(t.id), { is_active: false }, 'BIRTHDAY', null);
    assert.equal(await rewards.ensureBirthdayCard(1n), null);
    assert.deepEqual(await cardsOf(1), [card], 'unchanged, not revoked');
  });

  test('C2: live at midnight, the midnight run missed, app opened later while still live → granted', async () => {
    const midnight = await hunter(1, 'Asia/Kolkata');
    const t = await birthdayReward();
    // An unrelated change after midnight (e.g. a rename) that kept it live.
    await auditChange(t, new Date(midnight.getTime() + 60_000),
      { kind: 'BIRTHDAY', value: 0, is_active: true, activated_at: t.activated_at.toISOString() },
      { kind: 'BIRTHDAY', value: 0, is_active: true, activated_at: t.activated_at.toISOString() });
    assert.ok(await rewards.ensureBirthdayCard(1n));
  });

  test('D: each hunter is judged at their own local midnight, not the server\'s', async () => {
    // UTC+14 and UTC−11: their birthdays begin 25 hours apart (whatever
    // calendar date each is on now).
    const midEast = await hunter(1, 'Pacific/Kiritimati');
    const midWest = await hunter(2, 'Pacific/Pago_Pago');
    const t = await birthdayReward();
    // The reward was switched on between the two midnights (it was off before).
    const [first, second] = midEast < midWest ? [1, 2] : [2, 1];
    const switchedOn = new Date((midEast.getTime() + midWest.getTime()) / 2);
    await auditChange(t, switchedOn,
      { kind: 'BIRTHDAY', value: 0, is_active: false, activated_at: t.activated_at.toISOString() },
      { kind: 'BIRTHDAY', value: 0, is_active: true, activated_at: t.activated_at.toISOString() });

    assert.equal(await rewards.ensureBirthdayCard(BigInt(first)), null, 'birthday began while it was off');
    assert.ok(await rewards.ensureBirthdayCard(BigInt(second)), 'birthday began after it was switched on');
  });

  test('E: midnight run and app opens, repeated and at once → exactly one birthday allocation', async () => {
    await hunter(1, 'Asia/Kolkata');
    await birthdayReward();
    for (let i = 0; i < 3; i++) await rewards.ensureBirthdayCard(1n);
    await Promise.all(Array.from({ length: 10 }, () => rewards.ensureBirthdayCard(1n)));
    for (let i = 0; i < 3; i++) await rewards.listUnseenRewards(1n);
    assert.equal((await cardsOf(1)).length, 1);
    assert.equal((await allocationsOf(1)).length, 1);
  });

  test('F: missed this year (off at midnight) → live at next year\'s midnight, and next year is its own period', async () => {
    const midnight = await hunter(1, 'Asia/Kolkata');
    const t = await birthdayReward();
    // Off before this birthday, switched on an hour after its midnight.
    await auditChange(t, new Date(midnight.getTime() + 3_600_000),
      { kind: 'BIRTHDAY', value: 0, is_active: false, activated_at: t.activated_at.toISOString() },
      { kind: 'BIRTHDAY', value: 0, is_active: true, activated_at: t.activated_at.toISOString() });
    const trigger = await prisma.reward_triggers.findUnique({ where: { id: t.id } });

    assert.equal(await rewards.ensureBirthdayCard(1n), null, 'missed this year');
    assert.equal(await rewards.triggerLiveAt(prisma, trigger, midnight), false);
    const nextYear = new Date(midnight.getTime() + 365 * DAY);
    assert.equal(await rewards.triggerLiveAt(prisma, trigger, nextYear), true, 'live at next year\'s midnight');

    // Next year's card is a separate period (once a year), not blocked by this year.
    const year = clock.getLocalDateOnly('Asia/Kolkata').getUTCFullYear();
    const card = await prisma.$transaction((tx) => rewards.grantTriggerCard(tx, 1n, 'BIRTHDAY', 0, { period: year + 1 }));
    assert.ok(card);
    assert.equal(card.period, year + 1);
  });

  test('G: 29 Feb birthdays fall on 28 Feb in other years, judged at that day\'s local midnight', async () => {
    const feb29 = new Date(Date.UTC(1996, 1, 29));
    assert.equal(rewards.isBirthdayOn(feb29, new Date(Date.UTC(2027, 1, 28))), true);
    assert.equal(rewards.isBirthdayOn(feb29, new Date(Date.UTC(2028, 1, 28))), false);
    assert.equal(rewards.isBirthdayOn(feb29, new Date(Date.UTC(2028, 1, 29))), true);

    // 28 Feb 2027 begins at 2027-02-27T18:30Z in India.
    const midnight = rewards.localDayStart(new Date(Date.UTC(2027, 1, 28)), 'Asia/Kolkata');
    assert.equal(midnight.toISOString(), '2027-02-27T18:30:00.000Z');

    const t = await birthdayReward();
    const trigger = await prisma.reward_triggers.findUnique({ where: { id: t.id } });
    // Switched on at 18:00Z (before that midnight): live for it.
    assert.equal(await rewards.triggerLiveAt(prisma, trigger, midnight), true);
    await auditChange(t, new Date('2027-02-27T19:00:00Z'),
      { kind: 'BIRTHDAY', value: 0, is_active: false, activated_at: t.activated_at.toISOString() },
      { kind: 'BIRTHDAY', value: 0, is_active: true, activated_at: t.activated_at.toISOString() });
    // Switched on at 19:00Z (after it): that birthday is missed.
    assert.equal(await rewards.triggerLiveAt(prisma, trigger, midnight), false);
  });

  // ── The audit trail triggerLiveAt reads ────────────────────────

  test('audit: every admin change to the switch or the activation time writes exactly one row, before → after', async () => {
    const created = await admin.createTrigger({ kind: 'BIRTHDAY' }, null);
    const id = created.id;
    const rows = () => prisma.reward_config_audit.findMany({ where: { trigger_id: BigInt(id) }, orderBy: { id: 'asc' } });
    const later = new Date(Date.now() + DAY).toISOString();

    await admin.setTriggerActive(id, false, 'BIRTHDAY', null);
    await admin.updateTrigger(id, { is_active: true }, 'BIRTHDAY', null);
    await admin.updateTrigger(id, { activated_at: later }, 'BIRTHDAY', null);
    await admin.updateTrigger(id, { is_active: false, activated_at: new Date(Date.now() - DAY).toISOString() }, 'BIRTHDAY', null);
    // Refused saves change nothing and write nothing.
    await assert.rejects(admin.updateTrigger(id, { is_active: 'yes' }, 'BIRTHDAY', null));
    await assert.rejects(admin.updateTrigger(id, { activated_at: 'not a date' }, 'BIRTHDAY', null));
    await assert.rejects(admin.updateTrigger(id, {}, 'BIRTHDAY', null));

    const r = await rows();
    assert.deepEqual(r.map((x) => x.action), ['TRIGGER_CREATED', 'TRIGGER_UPDATED', 'TRIGGER_UPDATED', 'TRIGGER_UPDATED', 'TRIGGER_UPDATED']);
    assert.equal(r[0].after.is_active, true);
    assert.ok(r[0].after.activated_at, 'creation records its activation time');
    assert.deepEqual([r[1].before.is_active, r[1].after.is_active], [true, false]);
    assert.deepEqual([r[2].before.is_active, r[2].after.is_active], [false, true]);
    assert.equal(r[3].after.activated_at, later);
    assert.equal(r[3].before.activated_at, r[2].after.activated_at, 'each before is the previous after: no gap');
    assert.deepEqual([r[4].before.is_active, r[4].after.is_active], [true, false]);
    for (let i = 1; i < r.length; i++) assert.deepEqual(r[i].before, r[i - 1].after, `row ${i} continues row ${i - 1}`);
    const now = await prisma.reward_triggers.findUnique({ where: { id: BigInt(id) } });
    assert.deepEqual({ is_active: now.is_active, activated_at: now.activated_at.toISOString() }, { is_active: r[4].after.is_active, activated_at: r[4].after.activated_at });
  });

  test('audit: switching on a never-activated reward records the activation it gets', async () => {
    const t = await prisma.reward_triggers.create({ data: { kind: 'BIRTHDAY', value: 0, is_active: false } });
    await admin.updateTrigger(String(t.id), { is_active: true }, 'BIRTHDAY', null);
    const [row] = await prisma.reward_config_audit.findMany({ where: { trigger_id: t.id } });
    assert.deepEqual([row.before.is_active, row.before.activated_at], [false, null]);
    assert.equal(row.after.is_active, true);
    assert.ok(row.after.activated_at);
  });

  // ── triggerLiveAt: several changes in a day, exactly at midnight ─

  const M = new Date('2026-11-21T18:30:00.000Z'); // a local midnight (22 Nov, India)
  const h = (hours) => new Date(M.getTime() + hours * 3_600_000);
  const state = (on, act = h(-240)) => ({ kind: 'BIRTHDAY', value: 0, is_active: on, activated_at: act ? act.toISOString() : null });
  async function rewardWithHistory(current, changes) {
    const t = await prisma.reward_triggers.create({ data: { kind: 'BIRTHDAY', value: 0, is_active: current.is_active, activated_at: current.activated_at ? new Date(current.activated_at) : null } });
    for (const [at, b, a] of changes) await auditChange(t, at, b, a);
    return t;
  }
  const liveAtM = async (t) => rewards.triggerLiveAt(prisma, t, M);

  test('several changes after midnight: the state at midnight is the before of the first one', async () => {
    // off at midnight; on 01:00, off 02:00, on 03:00 → missed
    let t = await rewardWithHistory(state(true), [[h(1), state(false), state(true)], [h(2), state(true), state(false)], [h(3), state(false), state(true)]]);
    assert.equal(await liveAtM(t), false);
    await prisma.$executeRawUnsafe('TRUNCATE reward_triggers, reward_config_audit RESTART IDENTITY CASCADE');
    // on at midnight; off 01:00, on 02:00 → it was live at midnight
    t = await rewardWithHistory(state(true), [[h(1), state(true), state(false)], [h(2), state(false), state(true)]]);
    assert.equal(await liveAtM(t), true);
    await prisma.$executeRawUnsafe('TRUNCATE reward_triggers, reward_config_audit RESTART IDENTITY CASCADE');
    // activation moved to tomorrow at 01:00, back to last week at 02:00 → the midnight state (activated) counts
    t = await rewardWithHistory(state(true), [[h(1), state(true), state(true, h(24))], [h(2), state(true, h(24)), state(true)]]);
    assert.equal(await liveAtM(t), true);
    await prisma.$executeRawUnsafe('TRUNCATE reward_triggers, reward_config_audit RESTART IDENTITY CASCADE');
    // activation was tomorrow at midnight, moved back at 01:00 → missed
    t = await rewardWithHistory(state(true), [[h(1), state(true, h(24)), state(true)]]);
    assert.equal(await liveAtM(t), false);
  });

  test('changes only before midnight: the current state is the state at midnight', async () => {
    let t = await rewardWithHistory(state(true), [[h(-2), state(true), state(false)], [h(-0.5), state(false), state(true)]]);
    assert.equal(await liveAtM(t), true, 'off at 22:30, back on at 23:30');
    await prisma.$executeRawUnsafe('TRUNCATE reward_triggers, reward_config_audit RESTART IDENTITY CASCADE');
    t = await rewardWithHistory(state(false), [[h(-0.5), state(true), state(false)]]);
    assert.equal(await liveAtM(t), false, 'switched off at 23:30');
  });

  test('exactly at midnight: a change stamped at the midnight instant is already in effect', async () => {
    let t = await rewardWithHistory(state(true), [[M, state(false), state(true)]]);
    assert.equal(await liveAtM(t), true, 'switched on at 00:00:00.000 → live');
    await prisma.$executeRawUnsafe('TRUNCATE reward_triggers, reward_config_audit RESTART IDENTITY CASCADE');
    t = await rewardWithHistory(state(false), [[M, state(true), state(false)]]);
    assert.equal(await liveAtM(t), false, 'switched off at 00:00:00.000 → not live');
    await prisma.$executeRawUnsafe('TRUNCATE reward_triggers, reward_config_audit RESTART IDENTITY CASCADE');
    t = await rewardWithHistory(state(true), [[new Date(M.getTime() + 1), state(false), state(true)]]);
    assert.equal(await liveAtM(t), false, 'switched on 1 ms after midnight → missed');
    await prisma.$executeRawUnsafe('TRUNCATE reward_triggers, reward_config_audit RESTART IDENTITY CASCADE');
    t = await rewardWithHistory(state(true, M), []);
    assert.equal(await liveAtM(t), true, 'activation time exactly at midnight → live');
    await prisma.$executeRawUnsafe('TRUNCATE reward_triggers, reward_config_audit RESTART IDENTITY CASCADE');
    t = await rewardWithHistory(state(true, new Date(M.getTime() + 1)), []);
    assert.equal(await liveAtM(t), false, 'activation 1 ms after midnight → missed');
  });

  test('two changes stamped at the same instant are read in the order they were written', async () => {
    const t = await rewardWithHistory(state(true), [[h(1), state(false), state(true)], [h(1), state(true), state(true)]]);
    assert.equal(await liveAtM(t), false, 'the first written (off → on) gives the midnight state');
  });

  // ── Missing or incomplete history fails safe ────────────────────

  test('a malformed change after midnight never reads as live', async () => {
    const cases = [
      ['before missing', null],
      ['is_active missing', { activated_at: h(-240).toISOString() }],
      ['activated_at missing', { is_active: true }],
      ['activated_at null', { is_active: true, activated_at: null }],
      ['activated_at not a date', { is_active: true, activated_at: 'garbage' }],
      ['is_active not a boolean', { is_active: 'true', activated_at: h(-240).toISOString() }],
    ];
    for (const [label, before] of cases) {
      await prisma.$executeRawUnsafe('TRUNCATE reward_triggers, reward_config_audit RESTART IDENTITY CASCADE');
      const t = await prisma.reward_triggers.create({ data: { kind: 'BIRTHDAY', value: 0, is_active: true, activated_at: h(-240) } });
      await prisma.reward_config_audit.create({ data: { trigger_id: t.id, action: 'TRIGGER_UPDATED', created_at: h(1), ...(before ? { before } : {}), after: state(true) } });
      assert.equal(await liveAtM(t), false, label);
    }
  });

  test('a reward created after midnight, or never activated, is not live', async () => {
    const t = await rewardWithHistory(state(true), []);
    await prisma.reward_config_audit.create({ data: { trigger_id: t.id, action: 'TRIGGER_CREATED', created_at: h(1), after: state(true) } });
    assert.equal(await liveAtM(t), false);
    const never = await prisma.reward_triggers.create({ data: { kind: 'LEVEL_UP', value: 99, is_active: true } });
    assert.equal(await rewards.triggerLiveAt(prisma, never, M), false);
  });

  test('a DOB that changed in the last 30 days still waits, and a banned hunter gets nothing', async () => {
    await hunter(1, 'Asia/Kolkata');
    await hunter(2, 'Asia/Kolkata');
    await birthdayReward();
    await prisma.users.update({ where: { id: 1n }, data: { dob_updated_at: new Date() } });
    await prisma.users.update({ where: { id: 2n }, data: { is_banned: true } });
    assert.equal(await rewards.ensureBirthdayCard(1n), null);
    assert.equal(await rewards.ensureBirthdayCard(2n), null);
  });
});
