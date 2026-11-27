// src/services/questNotificationService.js — Announcing admin-created
// quests (DAILY_ADMIN / WEEKLY / MONTHLY) to users.
//
// The morning scheduled jobs (scheduledNotificationJobs.js: new_quest at
// 07:00, each user's local time) covers
// everything starting on a given day as long as it exists by then. This service covers what those
// jobs can't see:
//   - a task created (or moved to start today) after its job ran — announced
//     right away instead of never (the next morning it's no longer "new")
// Each announcement uses a per-task dedupe key, and new_quest skips tasks
// already announced this way, so nobody hears about the same task twice.

import prisma from '../config/prisma.js';
import { createNotification } from './notificationService.js';
import { getLocalTime } from '../utils/timezone.js';
import { getLocalDateOnly, getUserTimezones, localDayEnd } from '../utils/userClock.js';
import { info, logError } from '../utils/logger.js';
import { countryForTimeZone, isTaskAvailableIn } from '../utils/region.js';

const NEW_QUEST_SLOT_H  = 7; // new_quest runs at 07:00 local

export const QUEST_LABELS = {
  DAILY_ADMIN: "Today's quest",
  WEEKLY:      'Weekly quest',
  MONTHLY:     'Monthly quest',
};

export function dateKey(date) {
  return date ? date.toISOString().slice(0, 10) : null;
}

// A @db.Date (UTC midnight standing for a calendar day) → "21 Oct".
export function formatDay(date) {
  return date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

export function newQuestKey(taskId) {
  return `new_quest_task:${taskId}`;
}

// Users who can receive a push: finished onboarding, not banned, a device
// registered. DAILY_ADMIN subset targeting (task_admin_targets) narrows it.
async function audience(task) {
  const targets = await prisma.task_admin_targets.findMany({
    where:  { task_id: task.id },
    select: { user_id: true },
  });
  const users = await prisma.users.findMany({
    where: {
      onboarding_done:  true,
      is_banned:        false,
      user_push_tokens: { some: {} },
      ...(targets.length > 0 ? { id: { in: targets.map((t) => t.user_id) } } : {}),
    },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

// `decide(tz)` → the announcement for a user in zone `tz`, or null to skip
// them. Per user because "today" and "has 07:00 passed" depend on where
// each hunter is — and so does a region-limited task (tasks.regions),
// announced only to hunters in its countries.
async function fanOut(task, decide) {
  const userIds = await audience(task);
  const zones   = await getUserTimezones(userIds);
  let created = 0;
  let key = null;
  for (const userId of userIds) {
    const tz = zones.get(String(userId));
    if (!isTaskAvailableIn(task, countryForTimeZone(tz))) continue;
    const msg = decide(tz);
    if (!msg) continue;
    key = msg.dedupeKey;
    try {
      const n = await createNotification(
        prisma, userId, 'NEW_QUEST', msg.title, msg.body,
        { event: msg.event, task_ids: [String(task.id)] },
        { dedupeKey: msg.dedupeKey, expiresAt: msg.expiresAt ?? null }
      );
      if (n) created += 1;
    } catch (err) {
      logError(`Quest announcement ${msg.dedupeKey} failed for user ${userId}: ${err.message}`);
    }
  }
  if (created > 0) info(`Quest announcement ${key}: ${created} notification(s) queued`);
  return created;
}

// What one user in `tz` should hear about this change, or null.
function announcementFor(saved, existing, tz, now) {
  const today       = getLocalDateOnly(tz, 0, now);
  const slotPassed  = (hour) => getLocalTime(tz, now).hour >= hour;
  const startsToday = dateKey(saved.start_date) === dateKey(today);

  // Paid tasks are never offered to hunters.
  if (saved.is_paid) return null;

  // Free task: only the "starts today, after 07:00" case needs help.
  if (!startsToday || !slotPassed(NEW_QUEST_SLOT_H)) return null;
  if (existing && existing.is_active && dateKey(existing.start_date) === dateKey(today)) return null;

  const label = QUEST_LABELS[saved.task_type] ?? 'Quest';
  const lastDay = saved.end_date ?? null;
  return {
    title:     `New quest: ${saved.title}`,
    body:      `${label} · +${saved.xp_reward} XP. Accept the challenge.`,
    event:     'NEW_QUEST',
    dedupeKey: newQuestKey(saved.id),
    expiresAt: lastDay ? localDayEnd(lastDay, tz) : null,
  };
}

// Called after an admin creates (existing = null) or edits a task.
export async function announceTaskChange(saved, existing = null) {
  if (!saved.is_active) return 0;
  const now = new Date();
  return fanOut(saved, (tz) => announcementFor(saved, existing, tz, now));
}
