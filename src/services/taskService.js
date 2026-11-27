// src/services/taskService.js — Daily, weekly & monthly task fetching + completion logic

import prisma from '../config/prisma.js';
import { getUserTimezone, getLocalDateOnly, getLocalWeekStart, localDayOf, localDayEnd } from '../utils/userClock.js';
import { assignDailyTasks } from './taskAssignmentService.js';
import { bumpDailyStreak, getStreakRiskStatus, reconcileStreak } from './streakService.js';
import { checkLevelUp } from './xpService.js';
import { toApiReward, grantTaskSpecialCard } from './rewardService.js';
import { syncLeaderboardMember } from './leaderboardService.js';
import {
  getLockedTasks, getActivePurchase, markPurchaseCompleted, getCompletedPaidTaskIds,
} from './taskPurchaseService.js';
import { createNotification } from './notificationService.js';
import { deleteImages, ownPublicIdFromUrl } from './imageUploadService.js';
import { logError } from '../utils/logger.js';

const DAILY_TYPES     = ['DAILY_FIXED', 'DAILY_ADMIN'];
const VALID_STATUSES  = ['COMPLETED', 'PARTIAL', 'SKIPPED'];
// Statuses that make a day "active" for the streak, the week strip and the
// day-cleared push. Submitted proof counts: the hunter did the work that
// day, even though its XP waits for an admin (taskProofService.js).
export const ACTIVE_DAY_STATUSES = ['COMPLETED', 'PARTIAL', 'IN_REVIEW'];

const MS_PER_DAY  = 24 * 60 * 60 * 1000;
const PERIOD_DAYS = { WEEKLY: 7, MONTHLY: 30 };

// The period a task's completion is tracked against — { start, end }.
// Daily tasks: today. WEEKLY / MONTHLY: rolling 7 / 30-day blocks counted
// from when the task started for this user (tasks.start_date for free
// tasks, the purchase day for paid ones), so a 7-day window running Wed ->
// Tue is one period (one completion), not two calendar weeks. `end` is
// capped at the last day the user has the task (end_date / access_end).
// period.start is the task_completions.schedule_date key.
export async function getTaskPeriod(bUserId, task, today = null) {
  today ??= getLocalDateOnly(await getUserTimezone(bUserId));
  const length = PERIOD_DAYS[task.task_type];
  if (!length) return { start: today, end: today };

  let anchor = task.start_date ?? today;
  let lastDay = task.end_date;
  if (task.is_paid) {
    const purchase = await getActivePurchase(bUserId, task.id, today);
    if (purchase) {
      anchor  = purchase.access_start;
      lastDay = purchase.access_end;
    }
  }
  const elapsedDays = Math.max(0, Math.floor((today.getTime() - anchor.getTime()) / MS_PER_DAY));
  const start = new Date(anchor.getTime() + Math.floor(elapsedDays / length) * length * MS_PER_DAY);
  let end = new Date(start.getTime() + (length - 1) * MS_PER_DAY);
  if (lastDay && lastDay.getTime() < end.getTime()) end = lastDay;
  return { start, end };
}

function dateKey(date) {
  return date.toISOString().slice(0, 10);
}

// Quest list order (the app shows lists as sent): highest XP first; equal
// XP by title, then id, so the order never shifts between refreshes.
export function sortByXpDesc(tasks) {
  return [...tasks].sort((a, b) =>
    (b.xp_reward ?? 0) - (a.xp_reward ?? 0) ||
    String(a.title ?? '').localeCompare(String(b.title ?? '')) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

// Convention: a task with target_value = null pulls its target from a
// user-specific calculated goal instead of a fixed value on the task row,
// keyed off the task's tag (see prisma/seed.js).
const DYNAMIC_TARGET_FIELD_BY_TAG = {
  NUTRITION: 'daily_protein_goal', // grams — weight + activity level
  HYDRATE:   'daily_water_goal',   // liters — 35ml/kg bodyweight
  STEPS:     'daily_steps_goal',   // step count — BMI + age
};

function resolveTarget(task, user) {
  if (task.target_value !== null) return task.target_value;
  const field = DYNAMIC_TARGET_FIELD_BY_TAG[task.tag];
  return field ? (user[field] ?? null) : null;
}

// ─────────────────────────────────────────────────────────────
// GET — today's daily tasks + this week's weekly quests, each
// with the user's completion status/XP for the current period
// ─────────────────────────────────────────────────────────────

export async function getTodayTasks(userId, overrideGender = null) {
  const bUserId = BigInt(userId);

  const user = await prisma.users.findUnique({
    where:  { id: bUserId },
    select: { daily_protein_goal: true, daily_water_goal: true, daily_steps_goal: true, gender: true },
  });
  if (!user) throw new Error('USER_NOT_FOUND');

  const effectiveGender = (overrideGender ?? user.gender ?? '').toString().toUpperCase();

  // The hunter's own calendar day (utils/userClock.js), not the server's.
  const tz            = await getUserTimezone(bUserId);
  const todayDate     = getLocalDateOnly(tz);
  const weekStartDate = getLocalWeekStart(tz);

  // Trigger C — request-time fallback. If this user has no task_schedule
  // rows for today yet (cron didn't run, server was down, timezone edge
  // case, brand-new user whose signup hook failed, etc.), assign them now
  // so they're never shown an empty list. Idempotent — safe even if the
  // nightly cron already ran for this user today.
  const alreadyAssigned = await prisma.task_schedule.count({
    where: { user_id: bUserId, active_date: todayDate },
  });
  if (alreadyAssigned === 0) {
    await assignDailyTasks(bUserId, todayDate);
  }

  // These three reads are independent of each other (today's rows are
  // already assigned above) — run them together.
  const [dailySchedule, periodSchedule, completedPaid] = await Promise.all([
    // Daily: whatever was assigned to this user for today.
    prisma.task_schedule.findMany({
      where: {
        user_id:     bUserId,
        active_date: todayDate,
        tasks:       { is_active: true, task_type: { in: DAILY_TYPES } },
      },
      include: { tasks: true },
    }),
    // Weekly + monthly: assigned every day of the task's window (or the
    // user's access window, if paid), so today's row is enough.
    prisma.task_schedule.findMany({
      where: {
        user_id:     bUserId,
        active_date: todayDate,
        tasks:       { is_active: true, task_type: { in: ['WEEKLY', 'MONTHLY'] } },
      },
      include: { tasks: true },
    }),
    // A paid task the user has COMPLETED is closed for them — hidden even
    // though today's task_schedule row still exists.
    getCompletedPaidTaskIds(bUserId),
  ]);
  const eligible = [...dailySchedule, ...periodSchedule]
    .map(s => s.tasks)
    .filter(t => !completedPaid.has(t.id));

  // Only paid weekly/monthly tasks hit the database here; resolve them together.
  const periods = await Promise.all(eligible.map(task => getTaskPeriod(bUserId, task, todayDate)));
  const periodByTask = new Map(eligible.map((task, i) => [task.id, periods[i]]));

  const periodKeys = [...new Set([...periodByTask.values()].map(p => p.start.getTime()))];
  // The completions, the locked (for-sale) tasks and the streak status don't
  // depend on each other either.
  const [completions, lockedTasks, streak, progression] = await Promise.all([
    prisma.task_completions.findMany({
      where: {
        user_id:       bUserId,
        task_id:       { in: eligible.map(t => t.id) },
        schedule_date: { in: periodKeys.map(t => new Date(t)) },
      },
    }),
    getLockedTasks(bUserId, todayDate),
    getStreakRiskStatus(bUserId),
    prisma.user_progression.findUnique({
      where:  { user_id: bUserId },
      select: { day_complete_seen_date: true },
    }),
  ]);
  const completionMap = new Map(
    completions.map(c => [`${c.task_id}_${dateKey(c.schedule_date)}`, c])
  );

  function serialize(task) {
    const period = periodByTask.get(task.id);
    const completion = period ? completionMap.get(`${task.id}_${dateKey(period.start)}`) || null : null;
    const isFemale = effectiveGender === 'FEMALE';
    const resolvedImageUrl = isFemale
      ? (task.image_url_female ?? task.image_url_male ?? task.image_url)
      : (task.image_url_male ?? task.image_url);

    return {
      id:               task.id,
      title:            task.title,
      description:      task.description,
      tag:              task.tag,
      image_url:        resolvedImageUrl,
      image_url_male:   task.image_url_male,
      image_url_female: task.image_url_female,
      task_type:        task.task_type,
      // Optional routine task (built-in or admin-marked); see routineTaskService.js.
      is_routine:       task.is_routine,
      xp_reward:        task.xp_reward,
      xp_partial:       task.xp_partial,
      allows_partial:   task.allows_partial,
      target_value:     resolveTarget(task, user),
      target_unit:      task.target_unit,
      is_recurring:     task.is_recurring,
      // null for DAILY_FIXED (no admin-set window); otherwise the task's
      // window — for paid tasks, when the offer runs (see adminTaskService.js)
      start_date:       task.start_date ? dateKey(task.start_date) : null,
      end_date:         task.end_date ? dateKey(task.end_date) : null,
      is_paid:          task.is_paid,
      // Not a DB value — PENDING just means "no completion row yet".
      // Proof tasks add IN_REVIEW / RESUBMIT / REJECTED (see taskProofService.js).
      status:           completion?.status ?? 'PENDING',
      // Photos required to complete it (0 = a normal task).
      proof_count:      task.proof_count,
      proof_urls:       completion?.proof_urls ?? [],
      // The admin's reason, on RESUBMIT / REJECTED.
      review_note:      completion?.review_note ?? null,
      progress_value:   completion?.progress_value ?? null,
      xp_earned:        completion?.xp_earned ?? 0,
      completed_at:     completion?.completed_at ?? null,
    };
  }

  // Each list is shown in the order sent: highest XP first.
  const daily  = sortByXpDesc(eligible.filter(t => DAILY_TYPES.includes(t.task_type))).map(serialize);
  // period_start..period_end: the current 7 / 30-day block the task can be
  // completed once in.
  const withPeriod = task => ({
    ...serialize(task),
    period_start: dateKey(periodByTask.get(task.id).start),
    period_end:   dateKey(periodByTask.get(task.id).end),
  });
  const weekly  = sortByXpDesc(eligible.filter(t => t.task_type === 'WEEKLY')).map(withPeriod);
  const monthly = sortByXpDesc(eligible.filter(t => t.task_type === 'MONTHLY')).map(withPeriod);

  // Paid tasks (any type) on sale that this user hasn't bought — shown with
  // a buy button until end_date, not completable (no task_schedule row)
  // and not in XP totals. Buying unlocks one full period (1 / 7 / 30 days)
  // from that day, even past end_date.
  const locked = sortByXpDesc(lockedTasks).map(task => ({
    ...serialize(task),
    status:        'LOCKED',
    price:         Number(task.price),
    currency:      task.currency,
  }));

  return {
    date:               dateKey(todayDate),
    week_start:         dateKey(weekStartDate),
    daily,
    weekly,
    monthly,
    locked,
    daily_xp_earned:    daily.reduce((s, t) => s + t.xp_earned, 0),
    daily_xp_possible:  daily.reduce((s, t) => s + t.xp_reward, 0),
    weekly_xp_earned:   weekly.reduce((s, t) => s + t.xp_earned, 0),
    weekly_xp_possible: weekly.reduce((s, t) => s + t.xp_reward, 0),
    monthly_xp_earned:   monthly.reduce((s, t) => s + t.xp_earned, 0),
    monthly_xp_possible: monthly.reduce((s, t) => s + t.xp_reward, 0),
    // streak.at_risk true = show the "use a life or let it drop?" prompt;
    // see POST /api/tasks/streak/resolve
    streak,
    // The app already showed today's "Day Complete" screen (on any device,
    // any login) — it isn't shown again; see markDayCompleteSeen.
    day_complete_seen:
      progression?.day_complete_seen_date?.getTime() === todayDate.getTime(),
  };
}

// POST /api/tasks/day-complete/seen — the app showed today's "Day Complete"
// screen. Idempotent; it shows once per day (the hunter's) per account.
// `forDate` (YYYY-MM-DD, optional) is the day the app's task list was for:
// when the hunter's midnight has passed since, today stays unmarked so the
// new day still gets its own Day Complete.
export async function markDayCompleteSeen(userId, forDate) {
  const today = getLocalDateOnly(await getUserTimezone(userId));
  if (forDate && forDate !== dateKey(today)) {
    return { date: dateKey(today), day_complete_seen: false };
  }
  await prisma.user_progression.updateMany({
    where: { user_id: BigInt(userId) },
    data:  { day_complete_seen_date: today },
  });
  return { date: dateKey(today), day_complete_seen: true };
}

// ─────────────────────────────────────────────────────────────
// GET — Mon–Sun status strip for the hunter's current week, e.g. for a
// streak-calendar UI. Always keyed off their local week/day (userClock.js)
// live, so it needs no reset job — it's just a different week's Monday
// once the calendar rolls over.
// "Done" mirrors the streak's own definition of an active day
// (bumpDailyStreak): a DAILY_FIXED/DAILY_ADMIN completion with status
// COMPLETED or PARTIAL. WEEKLY quests aren't day-keyed so they don't
// factor in here.
// ─────────────────────────────────────────────────────────────

const WEEK_DAY_NAMES = [
  'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY',
];

export async function getWeekStatus(userId) {
  const bUserId = BigInt(userId);

  const tz        = await getUserTimezone(bUserId);
  const weekStart = getLocalWeekStart(tz);
  const weekEnd    = new Date(weekStart);
  weekEnd.setUTCDate(weekEnd.getUTCDate() + 6); // Sunday of this ISO week
  const today = getLocalDateOnly(tz);

  const completions = await prisma.task_completions.findMany({
    where: {
      user_id:       bUserId,
      schedule_date: { gte: weekStart, lte: weekEnd },
      status:        { in: ACTIVE_DAY_STATUSES },
      tasks:         { task_type: { in: DAILY_TYPES } },
    },
    select: { schedule_date: true },
  });
  const doneDates = new Set(completions.map(c => dateKey(c.schedule_date)));

  const days = WEEK_DAY_NAMES.map((day, i) => {
    const date = new Date(weekStart);
    date.setUTCDate(date.getUTCDate() + i);
    const key = dateKey(date);

    const status = doneDates.has(key)          ? 'DONE'
                 : date.getTime() === today.getTime() ? 'CURRENT'
                 : date.getTime() < today.getTime()    ? 'MISSED'
                 :                                        'NOT_STARTED';

    return { date: key, day, status };
  });

  return { week_start: dateKey(weekStart), week_end: dateKey(weekEnd), days };
}

// ─────────────────────────────────────────────────────────────
// PUT — set this task's completion status for the current period
// Idempotent: same (status, progress_value) always ends in the
// same state; XP is adjusted by the delta from whatever the row
// previously held (so flipping COMPLETED -> PARTIAL -> SKIPPED
// -> COMPLETED never double-counts or under-counts XP).
// ─────────────────────────────────────────────────────────────

// Authorization gate: a task only being active isn't enough — the caller
// must actually have it on their list for the current period, i.e. a
// task_schedule row exists for them (same source of truth GET /today
// reads from). Without this, any logged-in user could mark XP-earning
// completions on a task never assigned to them — another user's targeted
// DAILY_ADMIN task, or one whose date window hasn't opened/has already
// closed.
// Every task type is assigned for each day it's available, so today's row
// is the check.
async function assertAssignedToUser(bUserId, task) {
  const row = await prisma.task_schedule.findUnique({
    where: {
      user_id_task_id_active_date: {
        user_id:     bUserId,
        task_id:     task.id,
        active_date: getLocalDateOnly(await getUserTimezone(bUserId)),
      },
    },
    select: { id: true },
  });
  if (!row) throw new Error('TASK_NOT_ASSIGNED');
}

// Everything a completion pays out, inside the caller's transaction (which
// must hold the user's user_progression row lock): the XP delta, any
// level-ups (and their scratch cards), the task's special-reward card on
// COMPLETED, and closing a paid task's purchase. Shared by
// setTaskCompletion and proof approval (taskProofService.js), so an
// approved proof pays exactly what a direct completion would.
export async function payCompletion(tx, bUserId, task, { status, delta }) {
  let levelRewards = [];
  let levelUp = null;
  let specialReward = null;

  if (delta !== 0) {
    await tx.xp_transactions.create({
      data: {
        user_id: bUserId,
        task_id: task.id,
        amount:  delta,
        reason:  `TASK_${status}: ${task.title}`,
      },
    });

    await tx.user_progression.upsert({
      where:  { user_id: bUserId },
      create: { user_id: bUserId, total_xp: Math.max(delta, 0) },
      update: { total_xp: { increment: delta } },
    });

    // Level-ups only ever move forward — a status flip that lowers XP
    // (COMPLETED -> PARTIAL) never un-levels a user, so this only runs
    // on a net gain. Leveling and streaks are independent systems:
    // this never touches any streak field, same as bumpDailyStreak
    // never touches XP/level.
    if (delta > 0) {
      const result = await checkLevelUp(tx, bUserId, { xpEarned: delta });
      levelRewards = result.rewards;
      levelUp = result.levelUp;
    }
  }

  // A special reward linked to this task: one card per user, on full
  // completion only (PARTIAL doesn't count).
  if (status === 'COMPLETED') {
    specialReward = await grantTaskSpecialCard(tx, bUserId, task);
  }

  // Completing a paid task closes the purchase: the reward is claimed,
  // and the task is no longer assigned, listed, or offered to this user.
  if (task.is_paid && status === 'COMPLETED') {
    const closed = await markPurchaseCompleted(tx, bUserId, task.id);
    if (closed) {
      await createNotification(
        tx, bUserId, 'QUEST_COMPLETED',
        `🏆 Premium quest cleared: ${task.title}`,
        `+${task.xp_reward} XP earned. Well hunted, Hunter.`,
        { event: 'PAID_QUEST_COMPLETED', task_id: String(task.id), xp: task.xp_reward }
      );
    }
  }

  return { levelRewards, levelUp, specialReward };
}

export async function setTaskCompletion(userId, taskId, { status, progressValue }) {
  if (!VALID_STATUSES.includes(status)) throw new Error('INVALID_STATUS');

  if (
    progressValue !== undefined && progressValue !== null &&
    (typeof progressValue !== 'number' || !Number.isFinite(progressValue) || progressValue < 0)
  ) {
    throw new Error('INVALID_PROGRESS_VALUE');
  }

  const bUserId = BigInt(userId);
  const bTaskId = BigInt(taskId);

  const task = await prisma.tasks.findUnique({ where: { id: bTaskId } });
  if (!task || !task.is_active) throw new Error('TASK_NOT_FOUND');

  if (status === 'PARTIAL' && !task.allows_partial) throw new Error('PARTIAL_NOT_ALLOWED');
  // Proof tasks are completed by uploading proof (POST /tasks/:id/proof),
  // which an admin reviews — they can only be skipped from here.
  if (task.proof_count > 0 && status !== 'SKIPPED') throw new Error('PROOF_REQUIRED');

  await assertAssignedToUser(bUserId, task);

  const periodDate = (await getTaskPeriod(bUserId, task)).start;

  // Flat XP per status — the schema tracks one xp_partial amount per task,
  // not a sliding scale off progress_value.
  const xpEarned = status === 'COMPLETED' ? task.xp_reward
                  : status === 'PARTIAL'  ? task.xp_partial
                  : /* SKIPPED */           0;

  let unlocked = { streak_milestone: null, rewards: [], reward_allocations: [] };
  let levelRewards = [];
  let levelUp = null;
  let specialReward = null;
  const completion = await prisma.$transaction(async (tx) => {
    // Serialize this user's completions on their progression row. Without
    // the lock, two concurrent requests (a double-tap) both read "no
    // completion yet" below and both pay out the full XP delta. (The row
    // is created at signup; the upserts below still cover it if missing.)
    await tx.$queryRaw`SELECT 1 FROM user_progression WHERE user_id = ${bUserId} FOR UPDATE`;

    const existing = await tx.task_completions.findUnique({
      where: {
        user_id_task_id_schedule_date: {
          user_id:       bUserId,
          task_id:       bTaskId,
          schedule_date: periodDate,
        },
      },
    });

    // Once COMPLETED, a task is locked — no more status changes for this
    // period. Resending COMPLETED again is still a no-op success (same
    // idempotent rule as always); only switching AWAY from it is blocked.
    if (existing?.status === 'COMPLETED' && status !== 'COMPLETED') {
      throw new Error('TASK_ALREADY_COMPLETED');
    }
    // A submitted proof is the admin's to decide; a rejected one is final.
    if (existing?.status === 'IN_REVIEW') throw new Error('TASK_IN_REVIEW');
    if (existing?.status === 'REJECTED') throw new Error('TASK_PROOF_REJECTED');

    const upserted = await tx.task_completions.upsert({
      where: {
        user_id_task_id_schedule_date: {
          user_id:       bUserId,
          task_id:       bTaskId,
          schedule_date: periodDate,
        },
      },
      create: {
        user_id:        bUserId,
        task_id:        bTaskId,
        schedule_date:  periodDate,
        status,
        progress_value: progressValue ?? null, // not sent by the client yet — stored if it ever is
        xp_earned:      xpEarned,
        completed_at:   status === 'SKIPPED' ? null : new Date(),
      },
      update: {
        status,
        progress_value: progressValue ?? null,
        xp_earned:      xpEarned,
        completed_at:   status === 'SKIPPED' ? null : new Date(),
      },
    });

    const delta = xpEarned - (existing?.xp_earned ?? 0);
    ({ levelRewards, levelUp, specialReward } = await payCompletion(tx, bUserId, task, { status, delta }));

    // Streak is a daily-tasks concept only, and only COMPLETED/PARTIAL
    // count as "active today" — marking a task SKIPPED must not extend
    // the streak. (If a task is flipped from COMPLETED to SKIPPED later
    // the same day, the streak already bumped for that day stays bumped —
    // the user genuinely was active that day, this just isn't the call
    // that should be granting it.)
    if (DAILY_TYPES.includes(task.task_type) && status !== 'SKIPPED') {
      unlocked = await bumpDailyStreak(tx, bUserId);
    }

    return upserted;
  });

  const progression = await prisma.user_progression.findUnique({ where: { user_id: bUserId } });

  // Outside the transaction (it already committed) — total_xp may have
  // changed, which can move this user in/out of the leaderboard or shift
  // their rank. Never let a leaderboard hiccup fail a task completion.
  await syncLeaderboardMember(bUserId);

  if (DAILY_TYPES.includes(task.task_type) && status !== 'SKIPPED') {
    await notifyIfDayCleared(bUserId, progression?.daily_streak ?? 0).catch((err) =>
      logError(`Day-complete push failed for user ${bUserId}: ${err.message}`)
    );
  }

  return {
    task_id:        task.id,
    title:          task.title,
    task_type:      task.task_type,
    status:         completion.status,
    progress_value: completion.progress_value,
    target_value:   task.target_value,
    target_unit:    task.target_unit,
    xp_reward:      task.xp_reward,
    xp_partial:     task.xp_partial,
    xp_earned:      completion.xp_earned,
    completed_at:   completion.completed_at,
    total_xp:       progression?.total_xp ?? 0,
    daily_streak:   progression?.daily_streak ?? 0,
    longest_streak: progression?.longest_streak ?? 0,
    // Scratch cards this completion unlocked (level-ups, streak, special reward) — card only, never the prize
    // (that's revealed by POST /api/rewards/:id/scratch).
    rewards_earned:   [...levelRewards, ...unlocked.rewards, ...(specialReward ? [specialReward] : [])].map((r) => toApiReward(r)),
    streak_milestone: unlocked.streak_milestone,
    // The streak reward's coupon allocation, when this completion reached
    // a streak that has one: [{ category: 'STREAK_7', assigned: true,
    // reward_id }] or [{ …, assigned: false, reason: 'NO_ALLOCATION_AVAILABLE' }].
    // Empty when no streak reward was considered.
    reward_allocations: unlocked.reward_allocations,
    // The level-up screen's content when this completion raised the level
    // (only the final level if several were gained), else null.
    level_up:         levelUp,
  };
}

// ─────────────────────────────────────────────────────────────
// POST — submit proof for a proof task (tasks.proof_count > 0)
// The photos are uploaded straight to Cloudinary by the app (signed
// upload, folder task-proof → hunterx/task-proof/<userId>/...), then their
// URLs are sent here. Exactly proof_count photos, all from this user's own
// proof folder. The task goes IN_REVIEW with no XP yet: an admin approves
// (XP + rewards), asks for new proof (RESUBMIT) or rejects it
// (taskProofService.js). It counts as an active day for the streak right
// away. Allowed while nothing is pending: never submitted, SKIPPED, or
// RESUBMIT (replacing the earlier photos, which are deleted).
// ─────────────────────────────────────────────────────────────

const MAX_PROOF_PHOTOS = 5;

export async function submitTaskProof(userId, taskId, proofUrls) {
  const bUserId = BigInt(userId);
  const bTaskId = BigInt(taskId);

  const task = await prisma.tasks.findUnique({ where: { id: bTaskId } });
  if (!task || !task.is_active) throw new Error('TASK_NOT_FOUND');
  if (task.proof_count === 0) throw new Error('PROOF_NOT_REQUIRED');

  const ownFolder = `hunterx/task-proof/${bUserId}`;
  const urls = Array.isArray(proofUrls) ? [...new Set(proofUrls)] : [];
  if (
    urls.length !== task.proof_count || urls.length > MAX_PROOF_PHOTOS ||
    !urls.every((u) => typeof u === 'string' && ownPublicIdFromUrl(u, ownFolder))
  ) {
    const err = new Error('INVALID_PROOF');
    err.expected = task.proof_count;
    throw err;
  }

  await assertAssignedToUser(bUserId, task);
  const periodDate = (await getTaskPeriod(bUserId, task)).start;
  const key = { user_id_task_id_schedule_date: { user_id: bUserId, task_id: bTaskId, schedule_date: periodDate } };

  let unlocked = { streak_milestone: null, rewards: [], reward_allocations: [] };
  let replaced = [];
  const completion = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM user_progression WHERE user_id = ${bUserId} FOR UPDATE`;

    const existing = await tx.task_completions.findUnique({ where: key });
    if (existing?.status === 'IN_REVIEW') throw new Error('TASK_IN_REVIEW');
    if (existing?.status === 'REJECTED') throw new Error('TASK_PROOF_REJECTED');
    if (existing && !['SKIPPED', 'RESUBMIT'].includes(existing.status)) throw new Error('TASK_ALREADY_COMPLETED');
    replaced = (existing?.proof_urls ?? []).filter((u) => !urls.includes(u));

    const now = new Date();
    const fields = {
      status:             'IN_REVIEW',
      xp_earned:          0,
      completed_at:       now,
      proof_urls:         urls,
      proof_submitted_at: now,
      reviewed_at:        null,
      reviewed_by:        null,
      review_note:        null,
    };
    const saved = await tx.task_completions.upsert({
      where:  key,
      create: { user_id: bUserId, task_id: bTaskId, schedule_date: periodDate, ...fields },
      update: fields,
    });

    if (DAILY_TYPES.includes(task.task_type)) {
      unlocked = await bumpDailyStreak(tx, bUserId);
    }
    return saved;
  });

  const oldIds = replaced.map((u) => ownPublicIdFromUrl(u, ownFolder)).filter(Boolean);
  if (oldIds.length) await deleteImages(oldIds);

  const progression = await prisma.user_progression.findUnique({ where: { user_id: bUserId } });
  if (DAILY_TYPES.includes(task.task_type)) {
    await notifyIfDayCleared(bUserId, progression?.daily_streak ?? 0).catch((err) =>
      logError(`Day-complete push failed for user ${bUserId}: ${err.message}`)
    );
  }

  return {
    task_id:          task.id,
    title:            task.title,
    status:           completion.status,
    proof_urls:       completion.proof_urls,
    xp_earned:        0,
    daily_streak:     progression?.daily_streak ?? 0,
    longest_streak:   progression?.longest_streak ?? 0,
    // Only streak cards can come now; XP, level-up and special-reward
    // cards follow on approval.
    rewards_earned:   unlocked.rewards.map((r) => toApiReward(r)),
    streak_milestone: unlocked.streak_milestone,
    reward_allocations: unlocked.reward_allocations, // as in setTaskCompletion
  };
}

// "Day secured" push once every daily task scheduled for today is
// COMPLETED or PARTIAL (a SKIPPED one means the day wasn't fully cleared).
// Outside the completion transaction: the dedupe key makes it once a day.
async function notifyIfDayCleared(bUserId, streak) {
  const tz    = await getUserTimezone(bUserId);
  const today = getLocalDateOnly(tz);
  const scheduled = await prisma.task_schedule.findMany({
    where:    { user_id: bUserId, active_date: today, tasks: { is_active: true, task_type: { in: DAILY_TYPES } } },
    select:   { task_id: true },
    distinct: ['task_id'],
  });
  if (scheduled.length === 0) return;

  const cleared = await prisma.task_completions.count({
    where: {
      user_id:       bUserId,
      task_id:       { in: scheduled.map(s => s.task_id) },
      schedule_date: today,
      status:        { in: ACTIVE_DAY_STATUSES },
    },
  });
  if (cleared < scheduled.length) return;

  await createNotification(
    prisma, bUserId, 'DAY_COMPLETE',
    streak > 0 ? `🔥 Day ${streak} secured` : '🔥 Day secured',
    'All daily quests cleared. See you tomorrow, Hunter.',
    { event: 'DAY_COMPLETE', daily_streak: streak },
    { dedupeKey: `day_complete:${dateKey(today)}`, expiresAt: localDayEnd(today, tz) }
  );
}

// ─────────────────────────────────────────────────────────────
// PUT — reopen a task: SKIPPED -> PENDING, the only direction this
// goes. There's no "PENDING" completion_status to set (PENDING is just
// the absence of a task_completions row), so reopening deletes the row.
// COMPLETED is locked (setTaskCompletion already rejects switching away
// from it), and PARTIAL isn't reopenable through this endpoint either —
// only a SKIPPED row can be undone. No XP or streak side effects: a
// SKIPPED row always held xp_earned=0 and never bumped the streak, so
// there's nothing to reverse.
// ─────────────────────────────────────────────────────────────

export async function reopenTask(userId, taskId) {
  const bUserId = BigInt(userId);
  const bTaskId = BigInt(taskId);

  const task = await prisma.tasks.findUnique({ where: { id: bTaskId } });
  if (!task || !task.is_active) throw new Error('TASK_NOT_FOUND');

  await assertAssignedToUser(bUserId, task);

  const periodDate = (await getTaskPeriod(bUserId, task)).start;
  const where = {
    user_id_task_id_schedule_date: {
      user_id:       bUserId,
      task_id:       bTaskId,
      schedule_date: periodDate,
    },
  };

  const existing = await prisma.task_completions.findUnique({ where });
  if (!existing) throw new Error('TASK_ALREADY_PENDING'); // nothing to undo
  if (existing.status !== 'SKIPPED') throw new Error('TASK_NOT_SKIPPED');

  await prisma.task_completions.delete({ where });

  return {
    task_id:   task.id,
    title:     task.title,
    task_type: task.task_type,
    status:    'PENDING',
  };
}

// ─────────────────────────────────────────────────────────────
// GET /api/users/activity — Summary metrics & paginated quest logs
// ─────────────────────────────────────────────────────────────

// "Today" / "Yesterday" / "3d ago" / "12 Nov", on the hunter's calendar.
function formatDateLabel(completionDate, tz) {
  if (!completionDate) return '';
  const todayMidnight = getLocalDateOnly(tz);
  const compMidnight  = localDayOf(new Date(completionDate), tz);

  const diffMs = todayMidnight.getTime() - compMidnight.getTime();
  const diffDays = Math.floor(diffMs / (24 * 60 * 60 * 1000));

  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays > 1 && diffDays < 7) return `${diffDays}d ago`;

  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${compMidnight.getUTCDate()} ${months[compMidnight.getUTCMonth()]}`;
}

// Statuses shown in the profile's Activities log.
const ACTIVITY_LOG_STATUSES = ['COMPLETED', 'PARTIAL', 'SKIPPED'];

export async function getUserActivity(userId, pageParam = 1, limitParam = 10) {
  const bUserId = typeof userId === 'bigint' ? userId : BigInt(userId);

  const page = Math.max(1, parseInt(pageParam) || 1);
  const limit = Math.max(1, Math.min(100, parseInt(limitParam) || 10));
  const skip = (page - 1) * limit;
  const tz = await getUserTimezone(bUserId);

  // Collapses an unprotected gap to a broken streak before reading it
  // below, so current_streak doesn't show a stale pre-gap value.
  await reconcileStreak(bUserId);

  // 1. Fetch user & progression data for summary cards
  const user = await prisma.users.findUnique({
    where: { id: bUserId },
    select: {
      id: true,
      created_at: true,
      user_progression: {
        select: {
          daily_streak: true,
          longest_streak: true,
        },
      },
    },
  });

  if (!user) throw new Error('USER_NOT_FOUND');

  // The log lists every quest the hunter acted on — completed, partly done
  // or skipped. Photo-proof states (IN_REVIEW / RESUBMIT / REJECTED) aren't
  // a result yet and stay out. The summary card still counts completions.
  const logWhere = { user_id: bUserId, status: { in: ACTIVITY_LOG_STATUSES } };
  const [totalCompletions, totalLogs] = await Promise.all([
    prisma.task_completions.count({ where: { user_id: bUserId, status: 'COMPLETED' } }),
    prisma.task_completions.count({ where: logWhere }),
  ]);

  // 2. Fetch paginated task logs, newest day first. Skipped rows have no
  // completed_at, and Postgres sorts NULLs first in DESC — so order by the
  // day, then by time within it with skips last.
  const rawLogs = await prisma.task_completions.findMany({
    where: logWhere,
    orderBy: [
      { schedule_date: 'desc' },
      { completed_at: { sort: 'desc', nulls: 'last' } },
      { id: 'desc' },
    ],
    skip,
    take: limit,
    include: {
      tasks: {
        select: {
          id: true,
          title: true,
          task_type: true,
          tag: true,
          xp_reward: true,
        },
      },
    },
  });

  // 3. Format quest logs
  const logs = rawLogs.map(log => {
    const compDate = log.completed_at || log.created_at || log.schedule_date;
    const dateObj = new Date(compDate);
    const dayNumber = log.schedule_date ? new Date(log.schedule_date).getUTCDate() : dateObj.getUTCDate();

    return {
      id: log.id,
      task_id: log.task_id,
      title: log.tasks?.title || 'Quest',
      status: log.status.toLowerCase(), // 'completed' | 'partial' | 'skipped'
      xp_earned: log.xp_earned ?? 0,
      schedule_date: log.schedule_date ? log.schedule_date.toISOString().slice(0, 10) : null,
      completed_at: log.completed_at || log.created_at,
      day_number: dayNumber,
      date_label: formatDateLabel(compDate, tz),
    };
  });

  const totalPages = Math.ceil(totalLogs / limit) || 0;

  return {
    summary: {
      member_since: user.created_at,
      current_streak: user.user_progression?.daily_streak ?? 0,
      best_record: user.user_progression?.longest_streak ?? 0,
      total_quests_cleared: totalCompletions,
    },
    logs,
    pagination: {
      page,
      limit,
      total_count: totalLogs,
      total_pages: totalPages,
      has_next_page: page < totalPages,
    },
  };
}

