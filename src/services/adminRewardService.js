// src/services/adminRewardService.js — Admin config for scratch-card rewards
//
// Each reward_triggers row (a streak of N days, reaching level N, the
// birthday, or a special reward) is a reward category that can hold
// several reward_coupons. Each coupon has a chance_percent: the share of
// the reward's eligible hunters it targets. A reward's active coupons add
// up to at most 100%; the rest is unallocated and never redistributed.
// When the reward fires, rewardService.js#allocateTriggerCard assigns a
// coupon right then, within those percentage targets and the stock.
// The listing shows, per coupon, its target, assignments, remaining quota,
// stock and allocation status.
//
// A reward only considers completions from its activated_at on. Changing
// chances, stock or activation only affects allocations from then on —
// nothing already assigned is ever revoked — and every change is recorded
// in reward_config_audit (who, what, before → after).
//
// A coupon that has ever been awarded is never hard-deleted — users'
// cards reference it — it's deactivated instead.
//
// Product images are uploaded files only (never pasted links): compressed
// to WebP, at most COUPON_IMAGE_MAX_PX on the longest side, and stored in
// our own Cloudinary folder (imageUploadService.js), one fixed file per
// coupon that a new upload overwrites. The app falls back to
// a default image when a coupon has none or it fails to load.

import prisma from '../config/prisma.js';
import { uploadCompressedImage, deleteImages, ownPublicIdFromUrl } from './imageUploadService.js';
import { allocationCounts, couponAllocationStates } from './rewardService.js';
import { MEDIA_ROOT } from '../config/mediaRoot.js';

const COUPON_IMAGE_FOLDER = `${MEDIA_ROOT}/rewards`;
// The app's largest use is the reward details hero, ~400pt wide on 3x screens.
const COUPON_IMAGE_MAX_PX = 1200;

const CODE_RE        = /^[A-Za-z0-9_-]{3,50}$/;
const MAX_FLAT_VALUE = 1_000_000;
const MAX_DAYS       = 3650;
const TRIGGER_KINDS  = ['STREAK', 'LEVEL_UP', 'BIRTHDAY', 'TASK'];
const KIND_ORDER     = { STREAK: 0, LEVEL_UP: 1, BIRTHDAY: 2, TASK: 3 };

function invalid(reason) {
  const err = new Error('INVALID_COUPON');
  err.reason = reason;
  return err;
}

function optionalText(value, field, max) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const text = String(value).trim();
  if (text.length > max) throw invalid(`${field} must be ${max} characters or fewer`);
  return text;
}

function optionalInt(value, field, min, max) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw invalid(`${field} must be a whole number from ${min} to ${max}`);
  return n;
}

// The partner's website. "gymgasm.com" is taken as https://gymgasm.com;
// only http(s) links are accepted, since the app opens it in the browser.
function optionalUrl(value, field) {
  const text = optionalText(value, field, 500);
  if (!text) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw invalid(`${field} must be a website link, e.g. https://gymgasm.com`);
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname.includes('.')) {
    throw invalid(`${field} must be a website link, e.g. https://gymgasm.com`);
  }
  if (url.href.length > 500) throw invalid(`${field} must be at most 500 characters`);
  return url.href;
}

// A percentage from 0 to 100 with at most 2 decimals, in hundredths
// (an integer, so sums are exact), or null when not given.
function optionalPercentHundredths(value, field) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw invalid(`${field} must be a percentage from 0 to 100`);
  const hundredths = Math.round(n * 100);
  if (Math.abs(hundredths - n * 100) > 1e-6) throw invalid(`${field} can have at most 2 decimal places`);
  return hundredths;
}

const hundredthsOf = (chance) => Math.round(Number(chance ?? 0) * 100);
const percentOf = (hundredths) => hundredths / 100;

function optionalDate(value, field) {
  if (value === undefined || value === null || value === '') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw invalid(`${field} must be an ISO date`);
  return d;
}

// Validates the full coupon (create body, or the existing row merged with
// a PATCH body) and returns the columns to write.
function parseCoupon(input, existing = null) {
  const title = optionalText(input.title, 'title', 120);
  if (!title) throw invalid('title is required');

  const code = optionalText(input.coupon_code, 'coupon_code', 50);
  if (!code || !CODE_RE.test(code)) throw invalid('coupon_code must be 3–50 letters, numbers, - or _');

  const discountType = input.discount_type;
  if (discountType !== 'PERCENT' && discountType !== 'FLAT') throw invalid('discount_type must be PERCENT or FLAT');

  const value = Number(input.discount_value);
  if (!Number.isFinite(value) || value <= 0) throw invalid('discount_value must be greater than 0');
  if (discountType === 'PERCENT' && value > 100) throw invalid('A PERCENT discount_value must be 100 or less');
  if (discountType === 'FLAT' && value > MAX_FLAT_VALUE) throw invalid(`A FLAT discount_value must be ${MAX_FLAT_VALUE} or less`);
  if (Math.round(value * 100) !== value * 100) throw invalid('discount_value can have at most 2 decimal places');

  const currency = discountType === 'FLAT' ? optionalText(input.currency, 'currency', 8) : null;
  if (discountType === 'FLAT' && !currency) throw invalid('currency is required for a FLAT discount (e.g. ₹)');

  // No silent default: every coupon states its own chance.
  const chance = optionalPercentHundredths(input.chance_percent, 'chance_percent');
  if (chance === null) throw invalid('chance_percent is required (a percentage from 0 to 100)');

  // Limited stock can be 0 (none left for now); blank = unlimited.
  const totalQuantity = optionalInt(input.total_quantity, 'total_quantity', 0, 10_000_000);
  if (existing && totalQuantity !== null && totalQuantity < existing.awarded_count) {
    throw invalid(`total_quantity can't go below the ${existing.awarded_count} already awarded`);
  }

  const validFrom  = optionalDate(input.valid_from, 'valid_from');
  const validUntil = optionalDate(input.valid_until, 'valid_until');
  if (validFrom && validUntil && validUntil <= validFrom) throw invalid('valid_until must be after valid_from');


  if (input.is_active !== undefined && typeof input.is_active !== 'boolean') throw invalid('is_active must be true or false');

  return {
    title,
    description:            optionalText(input.description, 'description', 500),
    coupon_code:            code.toUpperCase(),
    discount_type:          discountType,
    discount_value:         value,
    currency,
    chance_percent:         percentOf(chance),
    total_quantity:         totalQuantity,
    valid_from:             validFrom,
    valid_until:            validUntil,
    valid_days_after_award: optionalInt(input.valid_days_after_award, 'valid_days_after_award', 1, MAX_DAYS),
    product_name:           optionalText(input.product_name, 'product_name', 120),
    product_category:       optionalText(input.product_category, 'product_category', 120),
    redeem_url:             optionalUrl(input.redeem_url, 'redeem_url'),
    is_active:              input.is_active ?? true,
  };
}

// The reward's status, from its switch and activation time (so it turns
// ACTIVE by itself when a scheduled activation arrives):
//   INACTIVE       switched off
//   NOT_ACTIVATED  switched on but never given an activation time
//   SCHEDULED      switched on, activation in the future
//   ACTIVE         switched on and activated: completions get an allocation
export function triggerStatus(t, now = new Date()) {
  if (!t.is_active) return 'INACTIVE';
  if (!t.activated_at) return 'NOT_ACTIVATED';
  return t.activated_at > now ? 'SCHEDULED' : 'ACTIVE';
}

// Each coupon's allocation figures (rewardService.js#couponAllocationStates)
// for the reward's current window, in the coupons' order. The split is
// computed over all of the reward's coupons together; level ties are broken
// by coupon order here so the listing doesn't change between reloads.
// While the reward isn't live no coupon can be assigned, whatever its own
// figures: its status says why (REWARD_INACTIVE / SCHEDULED).
function couponStates(trigger, coupons, stats, now) {
  const states = couponAllocationStates(coupons, stats.population, stats.assignedByCoupon, now, (_c, index) => index);
  const status = triggerStatus(trigger, now);
  if (status === 'ACTIVE') return states;
  const override = status === 'INACTIVE' ? 'REWARD_INACTIVE' : 'SCHEDULED';
  return states.map((s) => (s.status === 'INACTIVE' ? s : { ...s, status: override }));
}

// allocation: this coupon's entry from couponStates.
function serializeCoupon(c, allocation) {
  return {
    id:                     String(c.id),
    trigger_id:             String(c.trigger_id),
    title:                  c.title,
    description:            c.description,
    coupon_code:            c.coupon_code,
    discount_type:          c.discount_type,
    discount_value:         Number(c.discount_value),
    currency:               c.currency,
    chance_percent:         Number(c.chance_percent),
    total_quantity:         c.total_quantity,
    awarded_count:          c.awarded_count,
    remaining:              c.total_quantity === null ? null : c.total_quantity - c.awarded_count,
    valid_from:             c.valid_from,
    valid_until:            c.valid_until,
    valid_days_after_award: c.valid_days_after_award,
    product_name:           c.product_name,
    product_category:       c.product_category,
    product_image_url:      c.product_image_url,
    redeem_url:             c.redeem_url,
    is_active:              c.is_active,
    // For the reward's current window: { target, assigned, remaining_quota,
    // available_stock (null = unlimited), status }. status AVAILABLE |
    // WAITING_FOR_HUNTERS | PENDING_ALLOCATION | QUOTA_REACHED | OUT_OF_STOCK |
    // NO_CHANCE | NOT_STARTED | ENDED | INACTIVE
    // (rewardService.js#couponAllocationStates), or REWARD_INACTIVE /
    // SCHEDULED while the reward itself isn't live.
    allocation,
    created_at:             c.created_at,
    updated_at:             c.updated_at,
  };
}

const NO_STATS = { granted: 0, legacyUnfilled: 0, population: 0, assignedByCoupon: new Map(), lifetimeEligible: 0, lifetimeAssigned: 0 };

// linkedTasks: for special (TASK) rewards, the tasks it's linked to.
// stats: { granted, legacyUnfilled, population, assignedByCoupon,
// lifetimeEligible, lifetimeAssigned }.
function serializeTrigger(t, coupons, stats, now, linkedTasks = undefined) {
  const totalHundredths = coupons.filter((c) => c.is_active).reduce((sum, c) => sum + hundredthsOf(c.chance_percent), 0);
  const assigned = [...stats.assignedByCoupon.values()].reduce((sum, n) => sum + n, 0);
  const allocations = couponStates(t, coupons, stats, now);
  return {
    id:                   String(t.id),
    kind:                 t.kind,
    value:                t.value,
    description:          t.description,
    is_active:            t.is_active,
    // Completions before this aren't considered. null = not activated.
    activated_at:         t.activated_at,
    // Switched on and activated: completions now get an allocation.
    is_live:              t.is_active && !!t.activated_at && t.activated_at <= now,
    // ACTIVE | SCHEDULED | INACTIVE | NOT_ACTIVATED (triggerStatus).
    status:               triggerStatus(t, now),
    // Of the active coupons; unallocated = 100 − total, never redistributed.
    total_percent:        percentOf(totalHundredths),
    unallocated_percent:  percentOf(10_000 - totalHundredths),
    // Current window (since activated_at): hunters considered, and how many
    // got a coupon. The percentage targets are computed from these.
    eligible_users:       stats.population,
    assigned_count:       assigned,
    // Every hunter ever considered for this reward and every coupon it ever
    // assigned, whatever the activation time is now — moving the activation
    // never deletes or hides an allocation. historical_* = before the
    // current window (e.g. under an earlier activation time).
    lifetime_eligible:    stats.lifetimeEligible,
    lifetime_assigned:    stats.lifetimeAssigned,
    historical_eligible:  Math.max(0, stats.lifetimeEligible - stats.population),
    historical_assigned:  Math.max(0, stats.lifetimeAssigned - assigned),
    cards_granted:        stats.granted,
    // Cards granted before immediate allocation while nothing was in
    // stock, never filled; hidden from their hunters, never filled now.
    legacy_unfilled_cards: stats.legacyUnfilled,
    coupons:              coupons.map((c, i) => serializeCoupon(c, allocations[i])),
    ...(t.kind === 'TASK'
      ? { tasks: (linkedTasks ?? []).map((task) => ({ id: String(task.id), title: task.title, is_active: task.is_active })) }
      : {}),
  };
}

// The rewards of one kind (streaks or levels by number; at most one
// birthday), with their coupons, how many cards each has granted and its
// allocation figures since activation. Omitting kind lists every reward.
export async function listTriggers(kind = null) {
  if (kind !== null && !TRIGGER_KINDS.includes(kind)) throw new Error('INVALID_TRIGGER_KIND');
  const now = new Date();
  const ofKind = kind ? { reward_triggers: { kind } } : {};
  const [triggers, granted, awaiting, lifetime] = await Promise.all([
    prisma.reward_triggers.findMany({
      where:   kind ? { kind } : {},
      include: {
        reward_coupons: { orderBy: { id: 'asc' } },
        tasks:          { select: { id: true, title: true, is_active: true }, orderBy: { id: 'desc' } },
      },
    }),
    prisma.user_rewards.groupBy({ by: ['trigger_id'], where: { trigger_id: { not: null }, ...ofKind }, _count: { _all: true } }),
    prisma.user_rewards.groupBy({
      by: ['trigger_id'],
      where: { trigger_id: { not: null }, coupon_code: null, status: 'ACTIVE', ...ofKind },
      _count: { _all: true },
    }),
    // Lifetime figures: every allocation, whatever the activation time.
    prisma.reward_allocations.groupBy({ by: ['trigger_id', 'outcome'], where: kind ? { reward_triggers: { kind } } : {}, _count: { _all: true } }),
  ]);
  const countFor = (rows, id) => rows.find((r) => r.trigger_id === id)?._count._all ?? 0;
  const lifetimeOf = (id, outcome = null) => lifetime
    .filter((r) => r.trigger_id === id && (!outcome || r.outcome === outcome))
    .reduce((sum, r) => sum + r._count._all, 0);
  const counts = await Promise.all(triggers.map((t) => allocationCounts(prisma, t)));
  const countsById = new Map(triggers.map((t, i) => [t.id, counts[i]]));

  return triggers
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.value - b.value)
    .map((t) => serializeTrigger(t, t.reward_coupons, {
      granted:        countFor(granted, t.id),
      legacyUnfilled: countFor(awaiting, t.id),
      lifetimeEligible: lifetimeOf(t.id),
      lifetimeAssigned: lifetimeOf(t.id, 'ASSIGNED'),
      ...countsById.get(t.id),
    }, now, t.tasks));
}

// ── Audit + locking ─────────────────────────────────────────────

// JSON-safe snapshot of the settings an audit row records.
function triggerConfig(t) {
  return { kind: t.kind, value: t.value, description: t.description, is_active: t.is_active, activated_at: t.activated_at?.toISOString() ?? null };
}
function couponConfig(c) {
  return {
    title:          c.title,
    coupon_code:    c.coupon_code,
    chance_percent: Number(c.chance_percent),
    total_quantity: c.total_quantity,
    valid_from:     c.valid_from?.toISOString() ?? null,
    valid_until:    c.valid_until?.toISOString() ?? null,
    is_active:      c.is_active,
  };
}

async function audit(tx, { triggerId = null, couponId = null, adminId = null, action, before = null, after = null }) {
  await tx.reward_config_audit.create({
    data: {
      trigger_id: triggerId,
      coupon_id:  couponId,
      admin_id:   adminId != null ? BigInt(adminId) : null,
      action,
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
    },
  });
}

// The trigger, locked against allocations and other admin saves until the
// transaction ends — the same lock allocateTriggerCard takes, so an
// allocation never sees half of a configuration change.
async function lockTrigger(tx, triggerId, kind = null) {
  const bTriggerId = parseId(triggerId, 'TRIGGER_NOT_FOUND');
  await tx.$queryRaw`SELECT id FROM reward_triggers WHERE id = ${bTriggerId} FOR NO KEY UPDATE`;
  return findTrigger(tx, bTriggerId, kind);
}

// A coupon about to be saved as `candidate` (excludeId: its own id when
// editing) must keep the reward's active coupons at 100% or less, and
// mustn't repeat another active coupon's code on the same reward.
async function assertCouponFits(tx, triggerId, candidate, excludeId = null) {
  if (!candidate.is_active) return;
  const others = await tx.reward_coupons.findMany({
    where:  { trigger_id: triggerId, is_active: true, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { coupon_code: true, chance_percent: true },
  });
  if (others.some((c) => c.coupon_code.toUpperCase() === candidate.coupon_code.toUpperCase())) {
    throw invalid(`Another active coupon on this reward already uses the code ${candidate.coupon_code}`);
  }
  const total = others.reduce((sum, c) => sum + hundredthsOf(c.chance_percent), 0) + hundredthsOf(candidate.chance_percent);
  if (total > 10_000) {
    throw invalid(`The reward's active coupons would add up to ${percentOf(total)}% — at most 100% (${percentOf(10_000 - (total - hundredthsOf(candidate.chance_percent)))}% is left)`);
  }
}

// kind STREAK takes value = streak days, LEVEL_UP value = level number,
// BIRTHDAY none (there's at most one), TASK (special reward) a name in
// `description` — its value is just the next running number.
// activated_at (optional, ISO): completions from then on are considered;
// default now.
export async function createTrigger({ kind, value, description, activated_at: activatedAt } = {}, adminId = null) {
  if (!TRIGGER_KINDS.includes(kind)) throw new Error('INVALID_TRIGGER_KIND');
  const activation = optionalDate(activatedAt, 'activated_at') ?? new Date();
  const created = async (data) => prisma.$transaction(async (tx) => {
    const trigger = await tx.reward_triggers.create({ data: { ...data, activated_at: activation } });
    await audit(tx, { triggerId: trigger.id, adminId, action: 'TRIGGER_CREATED', after: triggerConfig(trigger) });
    return trigger;
  });
  // There's only one birthday reward; it can be added back after a delete.
  if (kind === 'BIRTHDAY') {
    const existing = await prisma.reward_triggers.findUnique({ where: { kind_value: { kind, value: 0 } } });
    if (existing) throw new Error('TRIGGER_EXISTS');
    const trigger = await created({ kind, value: 0, description: 'Birthday' });
    return serializeTrigger(trigger, [], NO_STATS, new Date());
  }

  if (kind === 'TASK') {
    const name = optionalText(description, 'name', 120);
    if (!name) throw invalid('Give the special reward a name, e.g. "Nike drop"');
    // Retried once if two admins create one at the same moment (unique kind+value).
    for (let attempt = 0; ; attempt++) {
      const { _max } = await prisma.reward_triggers.aggregate({ where: { kind }, _max: { value: true } });
      try {
        const trigger = await created({ kind, value: (_max.value ?? 0) + 1, description: name });
        return serializeTrigger(trigger, [], NO_STATS, new Date(), []);
      } catch (err) {
        if (err.code !== 'P2002' || attempt > 0) throw err;
      }
    }
  }

  const n = Number(value);
  const max = kind === 'STREAK' ? MAX_DAYS : 1000;
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(kind === 'STREAK' ? 'INVALID_STREAK_DAYS' : 'INVALID_LEVEL');
  if (kind === 'LEVEL_UP') {
    const level = await prisma.levels.findUnique({ where: { level_number: n } });
    if (!level) throw new Error('INVALID_LEVEL');
  }

  const existing = await prisma.reward_triggers.findUnique({ where: { kind_value: { kind, value: n } } });
  if (existing) throw new Error('TRIGGER_EXISTS');

  const trigger = await created({
    kind,
    value:       n,
    description: optionalText(description, 'description', 500) ?? (kind === 'STREAK' ? `${n}-day streak` : `Level ${n}`),
  });
  return serializeTrigger(trigger, [], NO_STATS, new Date());
}

function parseId(id, notFound) {
  if (!/^\d+$/.test(String(id))) throw new Error(notFound);
  return BigInt(id);
}

// The trigger with this id, only if it's of `kind` (when given) — so the
// per-kind endpoints (/admin/rewards/streaks/:id, ...) can't act on
// another kind's reward.
async function findTrigger(client, triggerId, kind = null) {
  const bTriggerId = parseId(triggerId, 'TRIGGER_NOT_FOUND');
  const trigger = await client.reward_triggers.findUnique({ where: { id: bTriggerId } });
  if (!trigger || (kind && trigger.kind !== kind)) throw new Error('TRIGGER_NOT_FOUND');
  return trigger;
}

// One coupon as the listing shows it — its figures depend on the reward's
// other coupons, since they share the reward's targets.
async function serializeWithStats(coupon) {
  const trigger = await prisma.reward_triggers.findUnique({ where: { id: coupon.trigger_id } });
  const coupons = await prisma.reward_coupons.findMany({ where: { trigger_id: coupon.trigger_id }, orderBy: { id: 'asc' } });
  const states = couponStates(trigger, coupons, await allocationCounts(prisma, trigger), new Date());
  return serializeCoupon(coupon, states[coupons.findIndex((c) => c.id === coupon.id)]);
}

// Each coupon has one fixed Cloudinary image, hunterx/rewards/coupon_<id>:
// changing the image overwrites that same file (CDN cache purged; the URL
// gets a new version so the app shows the new one) instead of creating
// another. A coupon whose image was stored under another id of ours keeps
// overwriting that one.
function couponImageId(coupon) {
  return ownPublicIdFromUrl(coupon.product_image_url, COUPON_IMAGE_FOLDER) ?? `${COUPON_IMAGE_FOLDER}/coupon_${coupon.id}`;
}

async function uploadCouponImage(coupon, buffer) {
  const { url } = await uploadCompressedImage(buffer, COUPON_IMAGE_FOLDER, {
    publicId:     couponImageId(coupon),
    maxDimension: COUPON_IMAGE_MAX_PX,
  });
  return prisma.reward_coupons.update({ where: { id: coupon.id }, data: { product_image_url: url } });
}

// image: the uploaded file's buffer, if any. The row is created first so
// the image can be stored under the coupon's id; if the upload fails the
// coupon isn't kept, so the admin can simply retry.
export async function createCoupon(triggerId, body = {}, image = null, kind = null, adminId = null) {
  const data = parseCoupon(body);
  let coupon = await prisma.$transaction(async (tx) => {
    const trigger = await lockTrigger(tx, triggerId, kind);
    await assertCouponFits(tx, trigger.id, data);
    const row = await tx.reward_coupons.create({ data: { trigger_id: trigger.id, ...data, product_image_url: null } });
    await audit(tx, { triggerId: trigger.id, couponId: row.id, adminId, action: 'COUPON_CREATED', after: couponConfig(row) });
    return row;
  });
  if (image) {
    try {
      coupon = await uploadCouponImage(coupon, image);
    } catch (err) {
      await prisma.reward_coupons.delete({ where: { id: coupon.id } });
      throw err;
    }
  }
  return serializeWithStats(coupon);
}

// image: a new file's buffer, overwriting the coupon's current image in
// place. body.remove_product_image (true) deletes the image instead.
// Fields are saved first, so a rejected change never touches the image.
export async function updateCoupon(couponId, body = {}, image = null, adminId = null) {
  const bCouponId = parseId(couponId, 'COUPON_NOT_FOUND');
  const found = await prisma.reward_coupons.findUnique({ where: { id: bCouponId } });
  if (!found) throw new Error('COUPON_NOT_FOUND');

  const { existing, removeImage } = await prisma.$transaction(async (tx) => {
    await lockTrigger(tx, found.trigger_id);
    // Re-read under the lock: no allocation can change it from here on.
    const current = await tx.reward_coupons.findUnique({ where: { id: bCouponId } });
    const merged = {
      ...current,
      discount_value: Number(current.discount_value),
      chance_percent: Number(current.chance_percent),
      ...body,
    };
    const data = parseCoupon(merged, current);
    const clearImage = !image && body.remove_product_image === true && !!current.product_image_url;
    if (clearImage) data.product_image_url = null;
    await assertCouponFits(tx, current.trigger_id, data, current.id);

    // Conditional on awarded_count, so total_quantity can never go below
    // what was already awarded.
    const { count } = await tx.reward_coupons.updateMany({
      where: {
        id: bCouponId,
        ...(data.total_quantity !== null ? { awarded_count: { lte: data.total_quantity } } : {}),
      },
      data,
    });
    if (count === 0) throw invalid('total_quantity is below the number already awarded');
    const after = await tx.reward_coupons.findUnique({ where: { id: bCouponId } });
    await audit(tx, { triggerId: current.trigger_id, couponId: current.id, adminId, action: 'COUPON_UPDATED', before: couponConfig(current), after: couponConfig(after) });
    return { existing: current, removeImage: clearImage };
  });

  if (image) await uploadCouponImage(existing, image);
  if (removeImage) {
    const imageId = ownPublicIdFromUrl(existing.product_image_url, COUPON_IMAGE_FOLDER);
    if (imageId) await deleteImages([imageId]);
  }

  return serializeWithStats(await prisma.reward_coupons.findUnique({ where: { id: bCouponId } }));
}

// Switches a reward on or off. Off = it grants no new cards; cards users
// already hold, and its coupons' settings, are kept for when it's back on.
export async function setTriggerActive(triggerId, isActive, kind = null, adminId = null) {
  return updateTrigger(triggerId, { is_active: isActive }, kind, adminId);
}

// PATCH body: { is_active?, activated_at?, description?, value? }.
// activated_at (ISO) moves the activation: only completions from then on
// are considered — nothing already assigned changes, and a hunter already
// considered is never reconsidered. Switching on a reward that was never
// activated activates it now. description renames a
// special (TASK) reward — streak / level / birthday titles come from their
// value. Hunters' cards show the coupon, not this name, so a rename is
// admin-side. value changes a streak's days or a level-up's level (to fix
// a typo); cards already granted stay with their hunters, who won't get
// this reward again at the new value.
export async function updateTrigger(triggerId, body = {}, kind = null, adminId = null) {
  const data = {};
  if (body.is_active !== undefined) {
    if (typeof body.is_active !== 'boolean') throw invalid('is_active must be true or false');
    data.is_active = body.is_active;
  }
  if (body.activated_at !== undefined) {
    const activation = optionalDate(body.activated_at, 'activated_at');
    if (!activation) throw invalid('activated_at must be a date');
    data.activated_at = activation;
  }
  const trigger = await findTrigger(prisma, triggerId, kind);
  if (data.is_active === true && !trigger.activated_at && !data.activated_at) data.activated_at = new Date();
  if (body.description !== undefined) {
    if (trigger.kind !== 'TASK') throw invalid('Only special rewards can be renamed');
    const name = optionalText(body.description, 'name', 120);
    if (!name) throw invalid('Give the special reward a name, e.g. "Nike drop"');
    data.description = name;
  }
  if (body.value !== undefined) {
    if (trigger.kind !== 'STREAK' && trigger.kind !== 'LEVEL_UP') throw invalid('Only streak and level rewards have a value to change');
    const n = Number(body.value);
    const max = trigger.kind === 'STREAK' ? MAX_DAYS : 1000;
    if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(trigger.kind === 'STREAK' ? 'INVALID_STREAK_DAYS' : 'INVALID_LEVEL');
    if (n !== trigger.value) {
      if (trigger.kind === 'LEVEL_UP' && !(await prisma.levels.findUnique({ where: { level_number: n } }))) throw new Error('INVALID_LEVEL');
      const clash = await prisma.reward_triggers.findUnique({ where: { kind_value: { kind: trigger.kind, value: n } } });
      if (clash) throw new Error('TRIGGER_EXISTS');
      data.value = n;
      data.description = trigger.kind === 'STREAK' ? `${n}-day streak` : `Level ${n}`;
    }
  }
  if (Object.keys(data).length === 0) {
    if (body.value !== undefined) return (await listTriggers(trigger.kind)).find((t) => t.id === String(trigger.id));
    throw invalid('Send is_active, activated_at, description or value');
  }
  try {
    await prisma.$transaction(async (tx) => {
      const before = await lockTrigger(tx, trigger.id);
      const after = await tx.reward_triggers.update({ where: { id: trigger.id }, data });
      await audit(tx, { triggerId: trigger.id, adminId, action: 'TRIGGER_UPDATED', before: triggerConfig(before), after: triggerConfig(after) });
    });
  } catch (err) {
    if (err.code === 'P2002') throw new Error('TRIGGER_EXISTS'); // another admin took that value meanwhile
    throw err;
  }
  return (await listTriggers(trigger.kind)).find((t) => t.id === String(trigger.id));
}

// Permanently deletes a reward (streak, level or birthday) that has never
// given anyone a card, together with its coupons and their images. One
// that has can only be switched off, so users keep what they won. The row
// lock makes a card being granted at the same moment wait for the check.
// Hunters already considered (with or without a coupon) also keep it from
// being deleted: their allocation is what stops them being considered again.
export async function deleteTrigger(triggerId, kind = null, adminId = null) {
  const bTriggerId = parseId(triggerId, 'TRIGGER_NOT_FOUND');

  const imageUrls = await prisma.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw`SELECT id FROM reward_triggers WHERE id = ${bTriggerId} FOR UPDATE`;
    if (!row) throw new Error('TRIGGER_NOT_FOUND');
    const trigger = await findTrigger(tx, bTriggerId, kind);
    const [granted, considered] = await Promise.all([
      tx.user_rewards.count({ where: { trigger_id: bTriggerId } }),
      tx.reward_allocations.count({ where: { trigger_id: bTriggerId } }),
    ]);
    if (granted > 0 || considered > 0) throw new Error('TRIGGER_IN_USE');
    // Kept after the delete, with trigger_id cleared.
    await audit(tx, { triggerId: bTriggerId, adminId, action: 'TRIGGER_DELETED', before: triggerConfig(trigger) });

    const coupons = await tx.reward_coupons.findMany({ where: { trigger_id: bTriggerId }, select: { product_image_url: true } });
    await tx.reward_triggers.delete({ where: { id: bTriggerId } }); // coupons cascade
    return coupons.map((c) => c.product_image_url);
  });

  const imageIds = imageUrls.map((url) => ownPublicIdFromUrl(url, COUPON_IMAGE_FOLDER)).filter(Boolean);
  if (imageIds.length) await deleteImages(imageIds);
  return { deleted: true };
}

// "Set chances": every active coupon's chance_percent on a reward in one
// save, so an allocation never sees a half-rebalanced reward. chances:
// [{ id, chance_percent }], one per active coupon (no more, no fewer),
// each 0–100 with at most 2 decimals, adding up to at most 100 (the rest
// is unallocated). Inactive coupons keep theirs. Only future allocations
// use the new chances; a coupon whose new target is below what it has
// already been assigned keeps those assignments and gets no more until
// its target passes them.
export async function setCouponChances(triggerId, chances, kind = null, adminId = null) {
  if (!Array.isArray(chances) || chances.length === 0) throw invalid('chances must be a non-empty list of { id, chance_percent }');

  const parsed = chances.map((c) => {
    if (!c || !/^\d+$/.test(String(c.id))) throw invalid('each chance needs a coupon id');
    const hundredths = optionalPercentHundredths(c.chance_percent, 'chance_percent');
    if (hundredths === null) throw invalid('every coupon needs a chance_percent from 0 to 100');
    return { id: BigInt(c.id), hundredths };
  });
  const ids = new Set(parsed.map((c) => c.id));
  if (ids.size !== parsed.length) throw invalid('each coupon can appear only once');
  const total = parsed.reduce((sum, c) => sum + c.hundredths, 0);
  if (total > 10_000) throw invalid(`the chances can add up to at most 100% (they add up to ${percentOf(total)}%)`);

  await prisma.$transaction(async (tx) => {
    const trigger = await lockTrigger(tx, triggerId, kind);
    const active = await tx.reward_coupons.findMany({ where: { trigger_id: trigger.id, is_active: true }, select: { id: true, chance_percent: true } });
    if (active.length !== ids.size || active.some((c) => !ids.has(c.id))) {
      throw invalid("this reward's active coupons changed — reload and try again");
    }
    for (const c of parsed) {
      await tx.reward_coupons.update({ where: { id: c.id }, data: { chance_percent: percentOf(c.hundredths) } });
    }
    await audit(tx, {
      triggerId: trigger.id,
      adminId,
      action: 'CHANCES_SET',
      before:    Object.fromEntries(active.map((c) => [String(c.id), Number(c.chance_percent)])),
      after:     Object.fromEntries(parsed.map((c) => [String(c.id), percentOf(c.hundredths)])),
    });
  });
  return { updated: parsed.length, total_percent: percentOf(total), unallocated_percent: percentOf(10_000 - total) };
}

// Returns { deleted: true } or, for a coupon users already hold,
// { deleted: false, coupon } with it deactivated.
export async function deleteCoupon(couponId, adminId = null) {
  const bCouponId = parseId(couponId, 'COUPON_NOT_FOUND');
  const found = await prisma.reward_coupons.findUnique({ where: { id: bCouponId } });
  if (!found) throw new Error('COUPON_NOT_FOUND');

  const result = await prisma.$transaction(async (tx) => {
    await lockTrigger(tx, found.trigger_id);
    const existing = await tx.reward_coupons.findUnique({ where: { id: bCouponId } });
    const [held, allocated] = await Promise.all([
      tx.user_rewards.count({ where: { coupon_id: bCouponId } }),
      tx.reward_allocations.count({ where: { coupon_id: bCouponId } }),
    ]);
    if (existing.awarded_count === 0 && held === 0 && allocated === 0) {
      await audit(tx, { triggerId: existing.trigger_id, couponId: existing.id, adminId, action: 'COUPON_DELETED', before: couponConfig(existing) });
      await tx.reward_coupons.delete({ where: { id: bCouponId } });
      return { deleted: true, existing };
    }
    const coupon = await tx.reward_coupons.update({ where: { id: bCouponId }, data: { is_active: false } });
    await audit(tx, { triggerId: existing.trigger_id, couponId: existing.id, adminId, action: 'COUPON_DEACTIVATED', before: couponConfig(existing), after: couponConfig(coupon) });
    return { deleted: false, coupon };
  });

  if (result.deleted) {
    const imageId = ownPublicIdFromUrl(result.existing.product_image_url, COUPON_IMAGE_FOLDER);
    if (imageId) await deleteImages([imageId]);
    return { deleted: true };
  }
  return { deleted: false, coupon: await serializeWithStats(result.coupon) };
}

// ── Configuration history (read-only) ───────────────────────────
// The reward's reward_config_audit rows, as written by the saves above —
// nothing here writes or edits one. Oldest first; the latest HISTORY_LIMIT
// changes. Each entry: { id, at, action, admin: { id, name, email } | null,
// coupon: { id, title } | null, changes: [{ field, coupon?, before, after }] }.
// CHANCES_SET (one save for every coupon) lists one change per coupon.
const HISTORY_LIMIT = 200;
const HISTORY_FIELDS = ['title', 'coupon_code', 'chance_percent', 'total_quantity', 'valid_from', 'valid_until', 'is_active', 'activated_at', 'description', 'value', 'kind'];

function configChanges(before, after) {
  const fields = HISTORY_FIELDS.filter((f) => (before && f in before) || (after && f in after));
  return fields
    .map((field) => ({ field, before: before?.[field] ?? null, after: after?.[field] ?? null }))
    // An update lists only what changed; a create / delete lists every setting.
    .filter((c) => !(before && after) || JSON.stringify(c.before) !== JSON.stringify(c.after));
}

export async function listTriggerHistory(triggerId, kind = null) {
  const trigger = await findTrigger(prisma, triggerId, kind);
  const rows = (await prisma.reward_config_audit.findMany({
    where:   { trigger_id: trigger.id },
    include: {
      users:          { select: { id: true, name: true, email: true } },
      reward_coupons: { select: { id: true, title: true } },
    },
    orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    take:    HISTORY_LIMIT,
  })).reverse();

  // CHANCES_SET keys its before/after by coupon id.
  const chanceIds = new Set(rows.filter((r) => r.action === 'CHANCES_SET').flatMap((r) => [...Object.keys(r.before ?? {}), ...Object.keys(r.after ?? {})]));
  const titles = new Map(
    chanceIds.size
      ? (await prisma.reward_coupons.findMany({ where: { id: { in: [...chanceIds].map((id) => BigInt(id)) } }, select: { id: true, title: true } }))
        .map((c) => [String(c.id), c.title])
      : []
  );

  return rows.map((r) => {
    // A deleted coupon's row keeps its title in `before`.
    const couponTitle = r.reward_coupons?.title ?? r.before?.title ?? r.after?.title ?? null;
    const changes = r.action === 'CHANCES_SET'
      ? [...new Set([...Object.keys(r.before ?? {}), ...Object.keys(r.after ?? {})])]
        .map((id) => ({ field: 'chance_percent', coupon: { id, title: titles.get(id) ?? `Coupon #${id}` }, before: r.before?.[id] ?? null, after: r.after?.[id] ?? null }))
        .filter((c) => c.before !== c.after)
      : configChanges(r.before, r.after);
    return {
      id:      String(r.id),
      at:      r.created_at,
      action:  r.action,
      admin:   r.users ? { id: String(r.users.id), name: r.users.name, email: r.users.email } : null,
      coupon:  (r.coupon_id || (couponTitle && r.action.startsWith('COUPON_'))) ? { id: r.coupon_id ? String(r.coupon_id) : null, title: couponTitle } : null,
      changes,
    };
  });
}
