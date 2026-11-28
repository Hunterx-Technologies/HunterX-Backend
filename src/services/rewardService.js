// src/services/rewardService.js — Streak-milestone badges + scratch cards
//
// Grants the permanent badge tied to a streak_milestones row once a
// streak hits that day count. Called only from
// streakService.js#bumpDailyStreak, inside its transaction. No XP is
// ever paid here — streak_milestones.xp_bonus is seeded 0 for every row
// and deliberately unread by this file; XP only ever comes from
// taskService.js/xpService.js on task completion. Idempotent per
// (user, milestone) via user_streak_milestones' unique constraint.
//
// ── Scratch cards: immediate, percentage-based allocation ───────
// A reward_triggers row is a reward category: a streak of N days
// (streakService.js#bumpDailyStreak), reaching level N
// (xpService.js#checkLevelUp), the user's birthday (nightly cron,
// ensureBirthdayCard), or completing a task with a special reward linked
// (taskService.js → grantTaskSpecialCard). When one fires,
// allocateTriggerCard decides right then, inside the completion's own
// transaction, whether this hunter — and only this hunter — gets a coupon:
//
//   1. The reward must be switched on and activated (activated_at) at or
//      before this completion. Completions before activation are never
//      considered, and neither is a hunter who had already reached this
//      streak before (no retroactive rewards).
//   2. Each hunter is considered once per reward and period: the
//      reward_allocations row written here, coupon or not, is unique on
//      (user, trigger, period). A hunter left without a coupon is never
//      revisited — there is no queue and no later fill.
//   3. Under a row lock on the trigger (so concurrent completions of the
//      same reward take turns), the eligible population P is the
//      allocations since activation, this one included. The coupons'
//      cumulative targets split P × (sum of chances), rounded to the
//      nearest hunter, by largest remainder (allocationTargets) — so at
//      100% every eligible hunter gets one, from the first on. A coupon's
//      remaining quota is its target minus what it has already been
//      assigned. One coupon with quota and stock left is picked at random,
//      weighted by remaining quota, and a unit of stock is claimed with a
//      conditional UPDATE. With none left the completion still succeeds,
//      without one.
//
// The unallocated share (100 − the sum of chances) is never redistributed,
// and neither is the target of a coupon that is out of stock. The
// prize is snapshotted onto the card, and never leaves the server until
// POST /rewards/:id/scratch (scratchReward) — pushes, the completion
// response and the unseen list carry the card only. The REWARD_READY push
// is a notifications row in the same transaction (the push outbox), so it
// goes out only once the card is committed and its delivery can never
// undo it.

import crypto from 'crypto';
import prisma from '../config/prisma.js';
import { createNotification } from './notificationService.js';
import { getLocalDateOnly, getUserTimezone, localDayEnd } from '../utils/userClock.js';
import { logError } from '../utils/logger.js';

export const STREAK_MILESTONE_BADGES = {
  7:    { name: 'Ember Vow',           description: 'Reached a 7-day daily streak' },
  14:   { name: 'Iron Resolve',        description: 'Reached a 14-day daily streak' },
  21:   { name: 'Habit Forged',        description: 'Reached a 21-day daily streak' },
  30:   { name: 'Shadow Oath',         description: 'Reached a 30-day daily streak' },
  45:   { name: 'Night Vigil',         description: 'Reached a 45-day daily streak' },
  60:   { name: 'Phantom Discipline',  description: 'Reached a 60-day daily streak' },
  75:   { name: 'Blade Unbroken',      description: 'Reached a 75-day daily streak' },
  90:   { name: 'Sovereign Will',      description: 'Reached a 90-day daily streak' },
  120:  { name: 'Crimson Resolve',     description: 'Reached a 120-day daily streak' },
  150:  { name: 'Steel Ascent',        description: 'Reached a 150-day daily streak' },
  200:  { name: 'Void Ascendant',      description: 'Reached a 200-day daily streak' },
  250:  { name: 'Abyss Walker',        description: 'Reached a 250-day daily streak' },
  300:  { name: 'Dragonbound Will',    description: 'Reached a 300-day daily streak' },
  365:  { name: 'Eternal Hunter',      description: 'Reached a 365-day daily streak' },
  500:  { name: 'Immortal Flame',      description: 'Reached a 500-day daily streak' },
  730:  { name: 'Undying Legend',      description: 'Reached a 730-day daily streak' },
  1000: { name: 'Mythic Hunter',       description: 'Reached a 1000-day daily streak' },
};

// opts.lifeEarned — a streak life was banked by the same completion; it's
// mentioned in this push rather than sent as a second one.
export async function checkAndAwardStreakMilestoneBadge(tx, userId, streakDays, { lifeEarned = false } = {}) {
  const badgeInfo = STREAK_MILESTONE_BADGES[streakDays];
  if (!badgeInfo) return { granted: false };

  // Find or create the badge row in badges table if missing
  let badge = await tx.badges.findUnique({
    where: { name: badgeInfo.name },
  });

  if (!badge) {
    badge = await tx.badges.create({
      data: {
        name:        badgeInfo.name,
        description: badgeInfo.description,
        badge_type:  'STREAK',
      },
    });
  }

  // Idempotency check — check if badge already earned in user_badges
  const existingUserBadge = await tx.user_badges.findUnique({
    where: {
      user_id_badge_id: {
        user_id:  userId,
        badge_id: badge.id,
      },
    },
  });

  if (existingUserBadge) {
    return { granted: false, badge };
  }

  // Insert permanent record in user_badges
  await tx.user_badges.create({
    data: {
      user_id:  userId,
      badge_id: badge.id,
      earned_at: new Date(),
    },
  });

  // Also record in user_streak_milestones if milestone exists
  const milestone = await tx.streak_milestones.findUnique({ where: { streak_days: streakDays } });
  if (milestone) {
    const alreadyInUserMilestones = await tx.user_streak_milestones.findUnique({
      where: { user_id_milestone_id: { user_id: userId, milestone_id: milestone.id } },
    });
    if (!alreadyInUserMilestones) {
      await tx.user_streak_milestones.create({
        data: {
          user_id:      userId,
          milestone_id: milestone.id,
          streak_days:  streakDays,
        },
      });
    }
  }

  // Fire STREAK_MILESTONE notification
  await createNotification(
    tx, userId, 'STREAK_MILESTONE',
    `${streakDays}-day streak!`,
    `${badgeInfo.description || `You've hit a ${streakDays}-day streak.`}${lifeEarned ? ' +1 streak life earned.' : ''}`,
    { event: 'STREAK_MILESTONE', streak_days: streakDays, badge_id: badge.id, badge_name: badge.name }
  );

  return { granted: true, badge };
}

// ── Streak badge unlock popup (GET /api/users/me/streak-badges) ──
// Earned streak badges the app hasn't shown yet, oldest first. The home
// screen shows each one (crack the seal, then Continue) and marks it seen,
// so a popup cut short by closing the app comes back on any device.

const STREAK_DAYS_BY_BADGE_NAME = Object.fromEntries(
  Object.entries(STREAK_MILESTONE_BADGES).map(([days, b]) => [b.name, Number(days)])
);

export async function listUnseenStreakBadges(userId) {
  const rows = await prisma.user_badges.findMany({
    where:   { user_id: BigInt(userId), seen_at: null, badges: { badge_type: 'STREAK' } },
    include: { badges: { select: { id: true, name: true, description: true } } },
    orderBy: { id: 'asc' },
    take:    10,
  });
  return {
    badges: rows
      .filter((r) => STREAK_DAYS_BY_BADGE_NAME[r.badges.name])
      .map((r) => ({
        id:          String(r.id),
        badge_id:    String(r.badges.id),
        name:        r.badges.name,
        description: r.badges.description,
        streak_days: STREAK_DAYS_BY_BADGE_NAME[r.badges.name],
        earned_at:   r.earned_at,
      })),
  };
}

export async function markStreakBadgesSeen(userId, ids) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 20 || !ids.every((id) => /^\d+$/.test(String(id)))) {
    throw new Error('INVALID_IDS');
  }
  const { count } = await prisma.user_badges.updateMany({
    where: { user_id: BigInt(userId), id: { in: ids.map((id) => BigInt(id)) }, seen_at: null },
    data:  { seen_at: new Date() },
  });
  return { marked: count };
}

// Milestones with a permanent badge go through the badge path above. Any
// other streak_milestones row has no badge — it's recorded and announced
// here instead. (Scratch cards come from reward_triggers, not from here.)
export async function grantStreakMilestoneReward(tx, userId, milestone, opts = {}) {
  if (STREAK_MILESTONE_BADGES[milestone.streak_days]) {
    return await checkAndAwardStreakMilestoneBadge(tx, userId, milestone.streak_days, opts);
  }

  const already = await tx.user_streak_milestones.findUnique({
    where: { user_id_milestone_id: { user_id: userId, milestone_id: milestone.id } },
  });
  if (already) return { granted: false };

  await tx.user_streak_milestones.create({
    data: { user_id: userId, milestone_id: milestone.id, streak_days: milestone.streak_days },
  });

  await createNotification(
    tx, userId, 'STREAK_MILESTONE',
    `${milestone.streak_days}-day streak!`,
    `You've hit a ${milestone.streak_days}-day streak.${opts.lifeEarned ? ' +1 streak life earned.' : ''}`,
    { event: 'STREAK_MILESTONE', streak_days: milestone.streak_days }
  );
  return { granted: true };
}

const TRIGGER_BY_STREAK_DAYS = {
  7: 'STREAK_7', 14: 'STREAK_14', 21: 'STREAK_21',
  30: 'STREAK_30', 60: 'STREAK_60', 90: 'STREAK_90',
};

// Card rarity follows the trigger, never the prize — showing it before
// the scratch must not hint at which coupon is underneath.
export function triggerRarity(kind, value) {
  if (kind === 'BIRTHDAY') return 'epic';
  if (kind === 'TASK') return 'legendary'; // special rewards are the premium ones
  const [legendary, epic, rare] = kind === 'LEVEL_UP' ? [50, 25, 10] : [30, 14, 7];
  if (value >= legendary) return 'legendary';
  if (value >= epic)      return 'epic';
  if (value >= rare)      return 'rare';
  return 'common';
}

// ── The allocation arithmetic ───────────────────────────────────
// chance_percent is a Decimal(5,2); in hundredths of a percent it's an
// exact integer, so P × chance is an exact whole number of 1/10 000ths of
// a hunter and nothing below suffers float rounding.
const chanceHundredths = (chance) => Math.round(Number(chance ?? 0) * 100);
const WHOLE = 10_000; // 100% in hundredths

// A coupon takes part in the split while it's switched on with a chance
// above 0 — the same coupons the admin's 100% cap counts
// (adminRewardService.js#assertCouponFits). One that is out of stock, or
// outside its valid_from–valid_until, still takes part: it keeps its share,
// which is never handed to the other coupons.
const takesPart = (coupon) => coupon.is_active && chanceHundredths(coupon.chance_percent) > 0;

// Random tie-break among coupons whose shares are exactly level (e.g. five
// at 20%), so which of them the next hunter gets isn't predictable.
const randomTieKey = () => crypto.randomInt(0xffffffff);

// The cumulative targets for `population` eligible hunters: how many of
// them each coupon should have been assigned by now. Map coupon id → target.
//
//   1. The total owed a coupon is the exact total share P × S (S = the sum
//      of the chances), rounded to the nearest hunter, half up. S ≤ 100%,
//      so this never exceeds P, and at exactly 100% it is P: every eligible
//      hunter gets a coupon, the first one included.
//   2. That total is split by largest remainder: each coupon gets its exact
//      share P × chance rounded down, and the hunters still left over go one
//      each to the coupons with the largest fractional parts.
//
// So every target is its exact share rounded down or up, and the targets
// add up to the total. Rounding each coupon down on its own instead left
// e.g. five 20% coupons all at target 0 until the fifth hunter — the first
// four got nothing at 100%. Rounding each one to nearest can overshoot the
// population (three 33.33% coupons and two hunters → 3).
//
// Ties in the fractional part go first to the coupon already assigned more
// (it already holds that extra hunter, so the targets agree with what has
// happened), then by tieKey(coupon, index).
export function allocationTargets(population, coupons, assignedByCoupon = new Map(), tieKey = randomTieKey) {
  const targets = new Map(coupons.map((c) => [c.id, 0]));
  const parts = coupons
    .map((coupon, index) => {
      const share = population * chanceHundredths(coupon.chance_percent); // in 1/10 000ths of a hunter
      return {
        coupon,
        floor:     Math.floor(share / WHOLE),
        remainder: share % WHOLE,
        assigned:  assignedByCoupon.get(coupon.id) ?? 0,
        key:       tieKey(coupon, index),
      };
    })
    .filter((p) => takesPart(p.coupon));

  const totalShare = parts.reduce((sum, p) => sum + population * chanceHundredths(p.coupon.chance_percent), 0);
  const total = Math.min(population, Math.floor((totalShare + WHOLE / 2) / WHOLE));
  let leftOver = total - parts.reduce((sum, p) => sum + p.floor, 0);

  for (const p of parts) targets.set(p.coupon.id, p.floor);
  parts
    .filter((p) => p.remainder > 0)
    .sort((a, b) => b.remainder - a.remainder || b.assigned - a.assigned || a.key - b.key)
    .forEach((p) => {
      if (leftOver > 0) {
        targets.set(p.coupon.id, p.floor + 1);
        leftOver -= 1;
      }
    });
  return targets;
}

// Each coupon's allocation figures for `population` eligible hunters:
// { target, assigned, remaining_quota, available_stock, status }, in the
// order given. remaining_quota = target − assigned (never below 0): how many
// the coupon is owed right now. status:
//   AVAILABLE            owed now and assignable — the next allocation can pick it
//   WAITING_FOR_HUNTERS  nobody eligible has completed the reward yet
//   PENDING_ALLOCATION   below its share: it comes up as more hunters complete
//   QUOTA_REACHED        at or above its share even counting the next hunter
// or why it can't be assigned at all: INACTIVE, NO_CHANCE (0%),
// NOT_STARTED / ENDED (outside valid_from–valid_until), OUT_OF_STOCK.
// A target of 0 is never QUOTA_REACHED by itself: with 1 hunter a 20%
// coupon is PENDING_ALLOCATION.
export function couponAllocationStates(coupons, population, assignedByCoupon = new Map(), now = new Date(), tieKey = randomTieKey) {
  const targets = allocationTargets(population, coupons, assignedByCoupon, tieKey);
  return coupons.map((coupon) => {
    const target = targets.get(coupon.id);
    const assigned = assignedByCoupon.get(coupon.id) ?? 0;
    const remainingQuota = Math.max(0, target - assigned);
    const availableStock = coupon.total_quantity === null ? null : Math.max(0, coupon.total_quantity - coupon.awarded_count);
    const chance = chanceHundredths(coupon.chance_percent);
    let status;
    if (!coupon.is_active) status = 'INACTIVE';
    else if (chance === 0) status = 'NO_CHANCE';
    else if (coupon.valid_from && coupon.valid_from > now) status = 'NOT_STARTED';
    else if (coupon.valid_until && coupon.valid_until <= now) status = 'ENDED';
    else if (availableStock === 0) status = 'OUT_OF_STOCK';
    else if (remainingQuota > 0) status = 'AVAILABLE';
    else if (population === 0) status = 'WAITING_FOR_HUNTERS';
    else if (assigned * WHOLE < (population + 1) * chance) status = 'PENDING_ALLOCATION';
    else status = 'QUOTA_REACHED';
    return { target, assigned, remaining_quota: remainingQuota, available_stock: availableStock, status };
  });
}

// Picks among AVAILABLE states, weighted by remaining quota (so the
// assignments track the targets). `randomInt(n)` → 0..n-1, injectable for tests.
export function pickWeightedByQuota(states, randomInt = crypto.randomInt) {
  const total = states.reduce((sum, s) => sum + s.remaining_quota, 0);
  if (total <= 0) return null;
  let roll = randomInt(total);
  return states.find((s) => (roll -= s.remaining_quota) < 0) ?? null;
}

// The eligible population and per-coupon assignments of a trigger since
// its activation (reward_allocations is the source of truth).
export async function allocationCounts(client, trigger) {
  const since = trigger.activated_at;
  if (!since) return { population: 0, assignedByCoupon: new Map() };
  const where = { trigger_id: trigger.id, completed_at: { gte: since } };
  const [population, byCoupon] = await Promise.all([
    client.reward_allocations.count({ where }),
    client.reward_allocations.groupBy({ by: ['coupon_id'], where: { ...where, coupon_id: { not: null } }, _count: { _all: true } }),
  ]);
  return { population, assignedByCoupon: new Map(byCoupon.map((r) => [r.coupon_id, r._count._all])) };
}

const isLive = (trigger, now) => !!trigger && trigger.is_active && !!trigger.activated_at && trigger.activated_at <= now;

// Has this hunter already been considered for this reward and period —
// by the allocation ledger, or by a card from before it existed?
async function alreadyConsidered(tx, userId, triggerId, period) {
  const [allocation, card] = await Promise.all([
    tx.reward_allocations.findUnique({ where: { user_id_trigger_id_period: { user_id: userId, trigger_id: triggerId, period } }, select: { id: true } }),
    tx.user_rewards.findFirst({ where: { user_id: userId, trigger_id: triggerId, period }, select: { id: true } }),
  ]);
  return Boolean(allocation || card);
}

export function formatPrize(discountType, discountValue, currency) {
  const value = Number(discountValue).toString();
  return discountType === 'PERCENT' ? `${value}% OFF` : `${currency ?? ''}${value} OFF`;
}

// The prize fields copied onto a card when its coupon is picked. The card
// expires at whichever comes first: the coupon's own end date, or N days
// after it was won.
export function prizeSnapshot(coupon, now = new Date()) {
  const ends = [
    coupon.valid_until,
    coupon.valid_days_after_award ? new Date(now.getTime() + coupon.valid_days_after_award * 24 * 60 * 60 * 1000) : null,
  ].filter(Boolean);

  return {
    coupon_id:      coupon.id,
    coupon_code:    coupon.coupon_code,
    discount_type:  coupon.discount_type,
    discount_value: coupon.discount_value,
    currency:       coupon.currency,
    reward_text:    formatPrize(coupon.discount_type, coupon.discount_value, coupon.currency),
    expires_at:     ends.length ? new Date(Math.min(...ends.map((d) => d.getTime()))) : null,
  };
}

// A card from before immediate allocation, granted while nothing was in
// stock and never filled. They're no longer filled (a hunter left without
// a coupon isn't revisited) and stay hidden from the hunter. No new ones
// are created. (Cards from the old reward_pool have no trigger_id.)
export const AWAITING_STOCK = { trigger_id: { not: null }, coupon_code: null, status: 'ACTIVE' };
const NOT_AWAITING_STOCK = { NOT: { trigger_id: { not: null }, coupon_code: null } };

const REWARD_PUSH_COPY = {
  STREAK:   (t) => ['🎁 Scratch card unlocked', `Your ${t.value}-day streak earned a scratch card. Scratch it to see what you won.`],
  LEVEL_UP: (t) => ['🎁 Scratch card unlocked', `Reaching Level ${t.value} earned you a scratch card. Scratch it to see what you won.`],
  BIRTHDAY: ()  => ['🎂 Happy Birthday, Hunter!', 'Wishing you a legendary year ahead. Your birthday gift is waiting: tap to claim your reward.'],
  TASK:     (t, { taskTitle } = {}) => ['🎁 Special reward unlocked', `Completing ${taskTitle ? `"${taskTitle}"` : 'that quest'} earned you a special scratch card. Scratch it to see what you won.`],
};

// The REWARD_READY push (and in-app notification) for a card that has its
// coupon. Inside the caller's transaction.
async function notifyCardReady(tx, userId, reward, trigger, { taskTitle = null } = {}) {
  const kind = trigger.kind;
  const [title, body] = REWARD_PUSH_COPY[kind](trigger, { taskTitle });
  await createNotification(
    tx, userId, 'REWARD_READY', title, body,
    {
      event:          'REWARD_READY',
      reward_id:      String(reward.id),
      user_reward_id: String(reward.id),
      rarity:         reward.rarity,
      trigger_kind:   kind,
      ...(kind === 'STREAK' ? { streak_days: trigger.value } : {}),
      ...(kind === 'LEVEL_UP' ? { level: trigger.value } : {}),
      ...(kind === 'TASK' ? { task_id: String(reward.period) } : {}),
      url:            `/rewards?focus=${reward.id}`,
    }
  );
}

function legacyTriggerType(kind, value) {
  if (kind === 'LEVEL_UP') return 'LEVEL_UP';
  if (kind === 'BIRTHDAY') return 'BIRTHDAY';
  if (kind === 'TASK') return 'CAMPAIGN'; // legacy column only; trigger_id says what it really is
  return TRIGGER_BY_STREAK_DAYS[value] ?? 'STREAK_MILESTONE';
}

// Allocation outcomes. Only ASSIGNED and NO_ALLOCATION_AVAILABLE are
// attempts (recorded in reward_allocations and reported to the app); the
// others mean this completion wasn't considered at all.
export const ALLOCATION_OUTCOMES = {
  ASSIGNED:                'ASSIGNED',
  NO_ALLOCATION_AVAILABLE: 'NO_ALLOCATION_AVAILABLE',
  NO_CAMPAIGN:             'NO_CAMPAIGN',      // no such reward, switched off, or not activated yet
  NOT_ELIGIBLE:            'NOT_ELIGIBLE',     // reached it before (e.g. this streak, pre-activation)
  ALREADY_CONSIDERED:      'ALREADY_CONSIDERED',
};

// The immediate allocation for one trigger firing (see the top of this
// file), inside the caller's transaction. Returns
// { outcome, trigger, reward } — reward is the card when ASSIGNED.
// opts.period: 0 for streak / level rewards (once ever), the year for the
//   birthday, the task id for a special reward.
// opts.reachedBefore: the hunter had already reached this before now
//   (a streak this long) — never eligible, so no retroactive reward.
// opts.taskTitle: push copy for special (TASK) rewards.
export async function allocateTriggerCard(tx, userId, kind, value, { period = 0, now = new Date(), taskTitle = null, reachedBefore = false } = {}) {
  const found = await tx.reward_triggers.findUnique({ where: { kind_value: { kind, value } } });
  if (!isLive(found, now)) return { outcome: ALLOCATION_OUTCOMES.NO_CAMPAIGN, trigger: found ?? null, reward: null };
  if (reachedBefore) return { outcome: ALLOCATION_OUTCOMES.NOT_ELIGIBLE, trigger: found, reward: null };
  // Fast path, without the lock: most repeat firings stop here.
  if (await alreadyConsidered(tx, userId, found.id, period)) return { outcome: ALLOCATION_OUTCOMES.ALREADY_CONSIDERED, trigger: found, reward: null };

  // One allocation per reward at a time, until this transaction commits:
  // the counts read below must include every earlier allocation. NO KEY
  // UPDATE so it doesn't block rows that merely reference the trigger.
  await tx.$queryRaw`SELECT id FROM reward_triggers WHERE id = ${found.id} FOR NO KEY UPDATE`;
  const trigger = await tx.reward_triggers.findUnique({ where: { id: found.id } });
  if (!isLive(trigger, now)) return { outcome: ALLOCATION_OUTCOMES.NO_CAMPAIGN, trigger, reward: null };
  // Again under the lock: a duplicate request for this hunter that got
  // here first has committed by now.
  if (await alreadyConsidered(tx, userId, trigger.id, period)) return { outcome: ALLOCATION_OUTCOMES.ALREADY_CONSIDERED, trigger, reward: null };

  const { population: before, assignedByCoupon } = await allocationCounts(tx, trigger);
  const population = before + 1; // this hunter
  const coupons = await tx.reward_coupons.findMany({ where: { trigger_id: trigger.id }, orderBy: { id: 'asc' } });
  const states = couponAllocationStates(coupons, population, assignedByCoupon, now);
  let candidates = coupons
    .map((coupon, i) => ({ coupon, ...states[i] }))
    .filter((s) => s.status === 'AVAILABLE');

  let coupon = null;
  while (!coupon && candidates.length > 0) {
    const chosen = pickWeightedByQuota(candidates);
    // Claims one unit of stock — never past total_quantity, whatever else
    // is writing (the CHECK on reward_coupons backs this up).
    const claimed = await tx.$executeRaw`
      UPDATE reward_coupons SET awarded_count = awarded_count + 1, updated_at = ${now}
      WHERE id = ${chosen.coupon.id} AND is_active = true
        AND (total_quantity IS NULL OR awarded_count < total_quantity)
        AND (valid_until IS NULL OR valid_until > ${now})`;
    if (claimed === 1) coupon = await tx.reward_coupons.findUnique({ where: { id: chosen.coupon.id } });
    else candidates = candidates.filter((c) => c !== chosen);
  }

  const attempt = { trigger_id: trigger.id, user_id: userId, period, completed_at: now };
  if (!coupon) {
    await tx.reward_allocations.create({ data: { ...attempt, outcome: ALLOCATION_OUTCOMES.NO_ALLOCATION_AVAILABLE } });
    return { outcome: ALLOCATION_OUTCOMES.NO_ALLOCATION_AVAILABLE, trigger, reward: null };
  }

  const reward = await tx.user_rewards.create({
    data: {
      user_id:      userId,
      trigger_id:   trigger.id,
      period,
      trigger_type: legacyTriggerType(kind, value),
      rarity:       triggerRarity(kind, value),
      status:       'ACTIVE',
      assigned_at:  now,
      ...prizeSnapshot(coupon, now),
    },
    include: REWARD_INCLUDE,
  });
  await tx.reward_allocations.create({
    data: { ...attempt, outcome: ALLOCATION_OUTCOMES.ASSIGNED, coupon_id: coupon.id, user_reward_id: reward.id },
  });
  await notifyCardReadySafely(tx, userId, reward, trigger, { taskTitle });
  return { outcome: ALLOCATION_OUTCOMES.ASSIGNED, trigger, reward };
}

// The card's push, without ever putting the card at risk: a failure
// queueing it rolls back to the savepoint (Postgres would otherwise abort
// the whole completion) and is only logged — the app still finds the card
// in its unseen list (listUnseenRewards). Delivery itself happens after
// commit, from the push outbox, so it can't undo anything either.
async function notifyCardReadySafely(tx, userId, reward, trigger, opts) {
  await tx.$executeRawUnsafe('SAVEPOINT reward_ready_push');
  try {
    await notifyCardReady(tx, userId, reward, trigger, opts);
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT reward_ready_push');
  } catch (err) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT reward_ready_push');
    logError(`Reward push for card ${reward.id} (user ${userId}) not queued: ${err.message}`);
  }
}

// allocateTriggerCard for callers that only need the card (or null).
export async function grantTriggerCard(tx, userId, kind, value, opts = {}) {
  return (await allocateTriggerCard(tx, userId, kind, value, opts)).reward;
}

// The completion response's view of an allocation attempt, or null when
// this completion wasn't an attempt (see ALLOCATION_OUTCOMES). The prize
// itself stays hidden until the card is scratched.
export function toApiAllocation({ outcome, trigger, reward }) {
  if (outcome !== ALLOCATION_OUTCOMES.ASSIGNED && outcome !== ALLOCATION_OUTCOMES.NO_ALLOCATION_AVAILABLE) return null;
  return {
    category:   `${trigger.kind}_${trigger.value}`,
    trigger_id: String(trigger.id),
    kind:       trigger.kind,
    value:      trigger.value,
    assigned:   outcome === ALLOCATION_OUTCOMES.ASSIGNED,
    ...(reward ? { reward_id: String(reward.id) } : { reason: outcome }),
  };
}

// The special-reward card for completing `task`, if the task has a special
// reward linked. One per user per task (period = task id), whatever how
// often the task recurs. Inside the completion transaction.
export async function grantTaskSpecialCard(tx, userId, task) {
  if (!task.special_reward_id) return null;
  const trigger = await tx.reward_triggers.findUnique({ where: { id: task.special_reward_id } });
  if (!trigger || trigger.kind !== 'TASK') return null;
  return grantTriggerCard(tx, userId, 'TASK', trigger.value, { period: Number(task.id), taskTitle: task.title });
}

// Birthday rewards wait this long after a date-of-birth change, so editing
// it to today doesn't pay out (authService.js#updateUserProfile stamps
// users.dob_updated_at).
export const BIRTHDAY_DOB_HOLD_DAYS = 30;

// Is `dob` celebrated on `today` (the hunter's own calendar day)? Feb 29
// birthdays are celebrated on Feb 28 in other years.
export function isBirthdayOn(dob, today) {
  const month = today.getUTCMonth() + 1;
  const day   = today.getUTCDate();
  const dobMonth = dob.getUTCMonth() + 1;
  const dobDay   = dob.getUTCDate();
  if (dobMonth === month && dobDay === day) return true;
  const year = today.getUTCFullYear();
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return !isLeap && month === 2 && day === 28 && dobMonth === 2 && dobDay === 29;
}

// Was `trigger` live (switched on, activated) at the past moment `instant`?
// Its state then is the `before` of the first change to it after `instant`
// (reward_config_audit: every switch / activation change is recorded there
// with its before and after, in the same transaction as the change), or
// its current state if nothing has changed since. Created after `instant`
// = it didn't exist yet. Later edits can't alter what it was at `instant`.
export async function triggerLiveAt(client, trigger, instant) {
  const firstChange = await client.reward_config_audit.findFirst({
    where:   { trigger_id: trigger.id, action: { in: ['TRIGGER_CREATED', 'TRIGGER_UPDATED'] }, created_at: { gt: instant } },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
  });
  if (firstChange?.action === 'TRIGGER_CREATED') return false;
  const state = firstChange
    ? { is_active: firstChange.before?.is_active === true, activated_at: firstChange.before?.activated_at ? new Date(firstChange.before.activated_at) : null }
    : { is_active: trigger.is_active, activated_at: trigger.activated_at };
  return state.is_active && !!state.activated_at && state.activated_at <= instant;
}

// The instant the local calendar day `dateOnly` (UTC-midnight Date) began in `tz`.
export const localDayStart = (dateOnly, tz) => localDayEnd(new Date(dateOnly.getTime() - 24 * 60 * 60 * 1000), tz);

// Birthday card for one user: at their local midnight (src/cron/midnight.js)
// and on login / app open (listUnseenRewards), which catches a midnight run
// that never happened (e.g. the server was down). Rules: today (their own
// calendar day) is their birthday, the DOB hold has passed, once a year,
// and the BIRTHDAY reward was live at the moment their birthday began —
// their local midnight. A reward switched on or activated later that day
// gives nothing for this birthday, however often the app is opened; the
// hunter can get it on their next birthday. Needs coupons too
// (grantTriggerCard returns null otherwise).
export async function ensureBirthdayCard(userId) {
  const bUserId = BigInt(userId);
  const user = await prisma.users.findUnique({
    where:  { id: bUserId },
    select: { date_of_birth: true, dob_updated_at: true, is_banned: true, delete_at: true },
  });
  // No birthday card while the account waits to be deleted.
  if (!user?.date_of_birth || user.is_banned || user.delete_at) return null;

  const tz = await getUserTimezone(bUserId);
  const today = getLocalDateOnly(tz);
  if (!isBirthdayOn(user.date_of_birth, today)) return null;
  const holdCutoff = Date.now() - BIRTHDAY_DOB_HOLD_DAYS * 24 * 60 * 60 * 1000;
  if (user.dob_updated_at && user.dob_updated_at.getTime() > holdCutoff) return null;

  // Not live at this birthday's local midnight → missed for this year.
  const trigger = await prisma.reward_triggers.findUnique({ where: { kind_value: { kind: 'BIRTHDAY', value: 0 } } });
  if (!trigger || !(await triggerLiveAt(prisma, trigger, localDayStart(today, tz)))) return null;

  try {
    return await prisma.$transaction((tx) => grantTriggerCard(tx, bUserId, 'BIRTHDAY', 0, { period: today.getUTCFullYear() }));
  } catch (err) {
    // P2002: the midnight run or a parallel request granted it first.
    if (err.code === 'P2002') return null;
    throw err;
  }
}

// ── User-facing API (src/routes/rewards.js) ─────────────────────

export const REWARD_INCLUDE = {
  reward_triggers: { select: { kind: true, value: true } },
  reward_coupons:    { select: { title: true, description: true, product_name: true, product_category: true, product_image_url: true, redeem_url: true } },
  reward_pool:       { select: { description: true, reward_partners: { select: { name: true } } } },
};

const SOURCE_BY_KIND    = { STREAK: 'STREAK_MILESTONE', LEVEL_UP: 'LEVEL_UP', BIRTHDAY: 'BIRTHDAY', TASK: 'TASK_COMPLETE' };
const SOURCE_BY_TRIGGER = { LEVEL_UP: 'LEVEL_UP', BIRTHDAY: 'BIRTHDAY', REFERRAL: 'ADMIN', CAMPAIGN: 'ADMIN' };

// UNSEEN → SEEN → SCRATCHED → USED, or EXPIRED. Expiry is applied on read
// too, so a card past expires_at reads EXPIRED before the nightly job
// (expireRewards) gets to it.
export function apiStatus(r, now = new Date()) {
  if (r.status === 'CLAIMED') return 'USED';
  if (r.status === 'EXPIRED' || (r.expires_at && r.expires_at <= now)) return 'EXPIRED';
  if (r.scratched_at) return 'SCRATCHED';
  if (r.seen_at) return 'SEEN';
  return 'UNSEEN';
}

// Prize fields go out only once the card is SCRATCHED or USED.
export function toApiReward(r, now = new Date()) {
  const status  = apiStatus(r, now);
  const trigger = r.reward_triggers;
  const milestoneDays = trigger
    ? (trigger.kind === 'STREAK' ? trigger.value : null)
    : (r.trigger_type.startsWith('STREAK_') ? Number(r.trigger_type.slice(7)) || null : null);

  const summary = {
    id:             String(r.id),
    type:           'SCRATCH_CARD',
    rarity:         r.rarity,
    source:         trigger ? SOURCE_BY_KIND[trigger.kind] : (SOURCE_BY_TRIGGER[r.trigger_type] ?? 'STREAK_MILESTONE'),
    milestone_days: milestoneDays,
    level:          trigger?.kind === 'LEVEL_UP' ? trigger.value : null,
    status,
    title:          null,
    description:    null,
    granted_at:     r.assigned_at,
    expires_at:     r.expires_at,
  };
  if ((status !== 'SCRATCHED' && status !== 'USED') || !r.coupon_code) return summary;

  const coupon = r.reward_coupons;
  return {
    ...summary,
    discount_type:     r.discount_type,
    discount_value:    r.discount_value === null ? null : Number(r.discount_value),
    currency:          r.currency ?? undefined,
    code:              r.coupon_code,
    reward_text:       r.reward_text ?? undefined,
    product_name:      coupon?.product_name ?? coupon?.title ?? r.reward_pool?.reward_partners?.name ?? undefined,
    product_category:  coupon?.product_category ?? undefined,
    product_image_url: coupon?.product_image_url ?? undefined,
    // The partner's site, read from the coupon (not snapshotted), so fixing
    // a broken link reaches cards already won.
    redeem_url:        coupon?.redeem_url ?? undefined,
    valid_until:       r.expires_at,
    scratched_at:      r.scratched_at,
    used_at:           r.claimed_at ?? undefined,
  };
}

function parseId(id) {
  if (!/^\d+$/.test(String(id))) throw new Error('REWARD_NOT_FOUND');
  return BigInt(id);
}

const LIST_LIMIT = 20;

// Cards still waiting for stock are in no tab: the hunter doesn't know
// about them yet.
function tabWhere(tab, now) {
  if (tab === 'USED') return { status: 'CLAIMED' };
  if (tab === 'EXPIRED') return { OR: [{ status: 'EXPIRED' }, { status: 'ACTIVE', expires_at: { lte: now } }] };
  return { status: 'ACTIVE', OR: [{ expires_at: null }, { expires_at: { gt: now } }], ...NOT_AWAITING_STOCK };
}

export const REWARD_TABS = ['ACTIVE', 'USED', 'EXPIRED'];

// Newest first, keyset-paged by id. counts covers all three tabs so the
// wallet can label them without three requests.
export async function listRewards(userId, { tab = 'ACTIVE', cursor } = {}) {
  if (!REWARD_TABS.includes(tab)) throw new Error('INVALID_TAB');
  if (cursor !== undefined && cursor !== '' && !/^\d+$/.test(String(cursor))) throw new Error('INVALID_CURSOR');

  const bUserId = BigInt(userId);
  const now     = new Date();
  const where   = { user_id: bUserId, ...tabWhere(tab, now), ...(cursor ? { id: { lt: BigInt(cursor) } } : {}) };

  const [rows, active, used, expired] = await Promise.all([
    prisma.user_rewards.findMany({ where, include: REWARD_INCLUDE, orderBy: { id: 'desc' }, take: LIST_LIMIT + 1 }),
    prisma.user_rewards.count({ where: { user_id: bUserId, ...tabWhere('ACTIVE', now) } }),
    prisma.user_rewards.count({ where: { user_id: bUserId, ...tabWhere('USED', now) } }),
    prisma.user_rewards.count({ where: { user_id: bUserId, ...tabWhere('EXPIRED', now) } }),
  ]);

  const page = rows.slice(0, LIST_LIMIT);
  return {
    items:       page.map((r) => toApiReward(r, now)),
    next_cursor: rows.length > LIST_LIMIT ? String(page[page.length - 1].id) : null,
    counts:      { active, used, expired },
  };
}

// Cards the user hasn't been shown yet — the app replays these on launch,
// so a celebration interrupted by killing the app isn't lost.
export async function listUnseenRewards(userId) {
  // A birthday card that wasn't granted overnight shows up here on login.
  // Never let it break the listing.
  try {
    await ensureBirthdayCard(userId);
  } catch (err) {
    logError(`Birthday card check failed for user ${userId}: ${err.message}`);
  }

  const now  = new Date();
  const rows = await prisma.user_rewards.findMany({
    where: {
      user_id: BigInt(userId), status: 'ACTIVE', seen_at: null, scratched_at: null,
      OR: [{ expires_at: null }, { expires_at: { gt: now } }],
      ...NOT_AWAITING_STOCK,
    },
    include: REWARD_INCLUDE,
    orderBy: { id: 'asc' },
    take:    LIST_LIMIT,
  });
  return { rewards: rows.map((r) => toApiReward(r, now)) };
}

async function loadOwned(client, userId, rewardId) {
  const reward = await client.user_rewards.findFirst({
    where:   { id: rewardId, user_id: BigInt(userId) },
    include: REWARD_INCLUDE,
  });
  if (!reward) throw new Error('REWARD_NOT_FOUND');
  return reward;
}

export async function markRewardSeen(userId, id) {
  const rewardId = parseId(id);
  await prisma.user_rewards.updateMany({
    where: { id: rewardId, user_id: BigInt(userId), seen_at: null },
    data:  { seen_at: new Date() },
  });
  return toApiReward(await loadOwned(prisma, userId, rewardId));
}

// Reveals the card's prize. Idempotent: the row lock serializes repeated
// or concurrent calls, and a card already scratched just returns what it
// holds. A legacy card left without a coupon (see AWAITING_STOCK) is hidden
// from the hunter and is never filled, so it can't be scratched.
export async function scratchReward(userId, id) {
  const rewardId = parseId(id);
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`
      SELECT id FROM user_rewards WHERE id = ${rewardId} AND user_id = ${BigInt(userId)} FOR UPDATE`;
    if (locked.length === 0) throw new Error('REWARD_NOT_FOUND');

    const now    = new Date();
    const reward = await loadOwned(tx, userId, rewardId);
    const status = apiStatus(reward, now);
    if (status === 'USED') throw new Error('REWARD_USED');
    if (status === 'EXPIRED') throw new Error('REWARD_EXPIRED');
    if (status === 'SCRATCHED') return toApiReward(reward, now);

    if (!reward.coupon_code) throw new Error('NO_COUPON_AVAILABLE');
    const data = { scratched_at: now, seen_at: reward.seen_at ?? now };

    const updated = await tx.user_rewards.update({ where: { id: rewardId }, data, include: REWARD_INCLUDE });
    return toApiReward(updated, now);
  });
}

export async function markRewardUsed(userId, id) {
  const rewardId = parseId(id);
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`
      SELECT id FROM user_rewards WHERE id = ${rewardId} AND user_id = ${BigInt(userId)} FOR UPDATE`;
    if (locked.length === 0) throw new Error('REWARD_NOT_FOUND');

    const now    = new Date();
    const reward = await loadOwned(tx, userId, rewardId);
    const status = apiStatus(reward, now);
    if (status === 'USED') return toApiReward(reward, now);
    if (status === 'EXPIRED') throw new Error('REWARD_EXPIRED');
    if (status !== 'SCRATCHED') throw new Error('REWARD_NOT_SCRATCHED');

    const updated = await tx.user_rewards.update({
      where:   { id: rewardId },
      data:    { status: 'CLAIMED', claimed_at: now },
      include: REWARD_INCLUDE,
    });
    return toApiReward(updated, now);
  });
}

async function grantBadge(tx, userId, milestone) {
  const badge = await tx.badges.findFirst({ where: { name: milestone.description } });
  if (!badge) return;

  await tx.user_badges.upsert({
    where:  { user_id_badge_id: { user_id: userId, badge_id: badge.id } },
    create: { user_id: userId, badge_id: badge.id },
    update: {},
  });
}

// Nightly (src/cron/midnight.js): ACTIVE rewards past their expiry
// (user_rewards.expires_at, else the pool code's) become EXPIRED. Only
// rewards that expired recently get a push — a first run over a long
// backlog closes the old ones silently instead of blasting them.
const EXPIRED_PUSH_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

export async function expireRewards(now = new Date()) {
  // Accounts waiting to be deleted can't scratch or use cards, so their
  // clocks are paused: skipped here, and extendRewardsPastPause moves the
  // expiry on when they keep the account.
  const pending = await prisma.users.findMany({ where: { delete_at: { not: null } }, select: { id: true } });
  const rewards = await prisma.user_rewards.findMany({
    where: {
      status: 'ACTIVE',
      ...(pending.length ? { user_id: { notIn: pending.map((u) => u.id) } } : {}),
      OR: [
        { expires_at: { lt: now } },
        { expires_at: null, reward_pool: { expires_at: { lt: now } } },
      ],
    },
    include: { reward_pool: { select: { expires_at: true, reward_partners: { select: { name: true } } } } },
  });

  let expired = 0;
  for (const reward of rewards) {
    const { count } = await prisma.user_rewards.updateMany({
      where: { id: reward.id, status: 'ACTIVE' },
      data:  { status: 'EXPIRED' },
    });
    if (count === 0) continue; // claimed or expired by a concurrent run
    expired += 1;

    const expiresAt = reward.expires_at ?? reward.reward_pool?.expires_at;
    if (now.getTime() - expiresAt.getTime() > EXPIRED_PUSH_WINDOW_MS) continue;

    const { prize, partner } = rewardLabel(reward);
    await createNotification(
      prisma, reward.user_id, 'REWARD_READY',
      'Reward expired',
      `${prize}${partner ? ` from ${partner}` : ''} has expired. Keep your streak going to earn the next one.`,
      { event: 'REWARD_EXPIRED', user_reward_id: String(reward.id) },
      { dedupeKey: `reward_expired:${reward.id}` }
    );
  }
  return expired;
}

/**
 * "Keep my account": the user's cards were frozen from `pausedAt` (the
 * deletion request) until `now`, so every ACTIVE card that was still valid
 * then gets that time back — a card with 2 days left at the request has 2
 * days left after restoring. Never past the coupon's own valid_until (the
 * partner's code stops working then). Runs inside the caller's transaction.
 * Returns the number of cards extended.
 */
export async function extendRewardsPastPause(tx, userId, pausedAt, now = new Date()) {
  const pausedMs = now.getTime() - new Date(pausedAt).getTime();
  if (!(pausedMs > 0)) return 0;

  const cards = await tx.user_rewards.findMany({
    where:  { user_id: userId, status: 'ACTIVE', expires_at: { gt: new Date(pausedAt) } },
    select: { id: true, expires_at: true, reward_coupons: { select: { valid_until: true } } },
  });
  for (const card of cards) {
    let expiresAt = new Date(card.expires_at.getTime() + pausedMs);
    const hardEnd = card.reward_coupons?.valid_until;
    if (hardEnd && expiresAt > hardEnd) expiresAt = hardEnd > card.expires_at ? hardEnd : card.expires_at;
    if (expiresAt.getTime() !== card.expires_at.getTime()) {
      await tx.user_rewards.update({ where: { id: card.id }, data: { expires_at: expiresAt } });
    }
  }
  return cards.length;
}

// Push copy for a card's prize. An unscratched card is only ever "your
// scratch card" — the prize stays hidden until it's scratched.
export function rewardLabel(reward) {
  if (!reward.scratched_at) return { prize: 'Your scratch card', partner: null };
  return {
    prize:   reward.reward_text || 'Your reward',
    partner: reward.reward_pool?.reward_partners?.name ?? null,
  };
}
