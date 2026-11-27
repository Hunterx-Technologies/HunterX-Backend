// src/services/taskPurchaseService.js — Paid task access
//
// A paid task (tasks.is_paid) is shown locked to every user while it's on
// sale (tasks.start_date .. tasks.end_date). Buying it gives that user
// their own access window of one full period from the day they paid (their
// own calendar day, utils/userClock.js)
// — 1 day for DAILY_ADMIN, 7 for WEEKLY, 30 for MONTHLY (accessEndFor) —
// whatever day of the sale they bought on, so a late buyer gets the same
// time as an early one. Only then does taskAssignmentService assign it to
// them. tasks.end_date only ends the sale: access can run past it, and the
// nightly cron deactivates the task once the sale is over and the last
// buyer's access has ended (deactivateExpiredPaidTasks).
//
// access_end is fixed at purchase time: an admin edit moving end_date
// (adminTaskService.updateTask) only extends the offer for users who haven't bought it. A buyer
// who COMPLETES the task closes it for themselves (completed_at) — it's
// no longer assigned, listed, or offered to them again.
//
// Payment is in-app purchase through RevenueCat (storePurchaseService.js).
// markPurchasePaid() unlocks the task, so it's only ever called after the
// purchase has been confirmed with RevenueCat — never on a client's word.

import prisma from '../config/prisma.js';
import { getLocalDateOnly, getUserToday } from '../utils/userClock.js';
import { assignDailyTasks } from './taskAssignmentService.js';
import { createNotification } from './notificationService.js';
import { formatDay } from './questNotificationService.js';
import { logError } from '../utils/logger.js';
import { getUserCountry, isTaskAvailableIn } from '../utils/region.js';

const DAY_MS = 24 * 60 * 60 * 1000;
// Days of access a purchase buys: one full period of the task's type, so a
// WEEKLY / MONTHLY buyer's access is exactly one 7 / 30-day period
// (taskService.getTaskPeriod anchors periods on access_start).
export const ACCESS_DAYS = { DAILY_ADMIN: 1, WEEKLY: 7, MONTHLY: 30 };

// Last day (inclusive) of access for a purchase of `task` paid on `accessStart`.
export function accessEndFor(task, accessStart) {
  const days = ACCESS_DAYS[task.task_type] ?? 1;
  return new Date(accessStart.getTime() + (days - 1) * DAY_MS);
}

function onSaleOn(task, date) {
  return task.is_paid && task.is_active &&
    task.start_date && task.start_date.getTime() <= date.getTime() &&
    (!task.end_date || task.end_date.getTime() >= date.getTime());
}

// Purchases that still count for this user on `date`: either access is
// running, or they already completed it (closed for good).
function activeOrCompleted(date) {
  return {
    status: 'PAID',
    OR: [
      { completed_at: { not: null } },
      { access_start: { lte: date }, access_end: { gte: date } },
    ],
  };
}

// The user's PAID, not-yet-completed purchase covering `date`, if any.
export async function getActivePurchase(bUserId, taskId, date = null) {
  date ??= await getUserToday(bUserId);
  return prisma.task_purchases.findFirst({
    where: {
      user_id:      bUserId,
      task_id:      BigInt(taskId),
      status:       'PAID',
      completed_at: null,
      access_start: { lte: date },
      access_end:   { gte: date },
    },
  });
}

// Called inside setTaskCompletion's transaction when a buyer marks a paid
// task COMPLETED. Returns true only the first time (the purchase was still
// open), so a resent COMPLETED doesn't announce the clear twice.
export async function markPurchaseCompleted(tx, bUserId, taskId, date = null) {
  date ??= await getUserToday(bUserId);
  const { count } = await tx.task_purchases.updateMany({
    where: {
      user_id:      bUserId,
      task_id:      BigInt(taskId),
      status:       'PAID',
      completed_at: null,
      access_start: { lte: date },
      access_end:   { gte: date },
    },
    data: { completed_at: new Date(), updated_at: new Date() },
  });
  return count > 0;
}

// Paid task ids this user has completed — hidden from their task lists.
export async function getCompletedPaidTaskIds(bUserId) {
  const rows = await prisma.task_purchases.findMany({
    where:  { user_id: bUserId, status: 'PAID', completed_at: { not: null } },
    select: { task_id: true },
  });
  return new Set(rows.map(r => r.task_id));
}

// Creates the PENDING purchase row a payment is taken against. The amount
// is copied from the task so a later price change can't alter it.
export async function createPendingPurchase(userId, taskId, { provider = null } = {}) {
  const bUserId = BigInt(userId);
  const today = await getUserToday(bUserId);

  const task = await prisma.tasks.findUnique({ where: { id: BigInt(taskId) } });
  if (!task) throw new Error('TASK_NOT_FOUND');
  if (!task.is_paid) throw new Error('TASK_NOT_PAID');
  if (!onSaleOn(task, today)) throw new Error('TASK_NOT_ON_SALE');
  // Region-limited offer (tasks.regions): only sold where it's listed.
  if (!isTaskAvailableIn(task, await getUserCountry(bUserId))) throw new Error('TASK_NOT_IN_REGION');
  const existing = await prisma.task_purchases.findFirst({
    where:  { user_id: bUserId, task_id: task.id, ...activeOrCompleted(today) },
    select: { completed_at: true },
  });
  if (existing?.completed_at) throw new Error('ALREADY_COMPLETED');
  if (existing) throw new Error('ALREADY_PURCHASED');

  // A checkout the user opened and closed earlier is reused instead of
  // piling up abandoned rows — with today's price, in case it changed.
  const open = await prisma.task_purchases.findFirst({
    where:   { user_id: bUserId, task_id: task.id, status: 'PENDING' },
    orderBy: { created_at: 'desc' },
  });
  if (open) {
    return prisma.task_purchases.update({
      where: { id: open.id },
      data:  { amount: task.price, currency: task.currency, payment_provider: provider, updated_at: new Date() },
    });
  }

  return prisma.task_purchases.create({
    data: {
      user_id:          bUserId,
      task_id:          task.id,
      amount:           task.price,
      currency:         task.currency,
      payment_provider: provider,
    },
  });
}

// Called once the gateway confirms payment. Idempotent on an already-PAID
// row, so a retried webhook doesn't shift the access window.
export async function markPurchasePaid(purchaseId, { paymentRef = null } = {}) {
  const purchase = await prisma.task_purchases.findUnique({
    where:   { id: BigInt(purchaseId) },
    include: { tasks: { select: { title: true, task_type: true, end_date: true, is_active: true } } },
  });
  if (!purchase) throw new Error('PURCHASE_NOT_FOUND');
  if (purchase.status === 'PAID') return purchase;
  if (purchase.status !== 'PENDING') throw new Error('PURCHASE_NOT_PENDING');

  const accessStart = await getUserToday(purchase.user_id);
  const saleEnd = purchase.tasks.end_date;
  if (!purchase.tasks.is_active || !saleEnd || saleEnd.getTime() < accessStart.getTime())
    throw new Error('TASK_NOT_ON_SALE'); // offer ended between checkout and payment
  const accessEnd = accessEndFor(purchase.tasks, accessStart);

  const paid = await prisma.task_purchases.update({
    where: { id: purchase.id },
    data: {
      status:       'PAID',
      payment_ref:  paymentRef,
      access_start: accessStart,
      access_end:   accessEnd,
      paid_at:      new Date(),
      updated_at:   new Date(),
    },
  });

  // Unlock immediately instead of waiting for the nightly cron.
  await assignDailyTasks(purchase.user_id, accessStart);

  // Receipt push. The payment already went through, so a push failure
  // must never fail the webhook.
  await createNotification(
    prisma, purchase.user_id, 'PURCHASE_CONFIRMED',
    `✅ Quest unlocked: ${purchase.tasks.title}`,
    `Payment received. Your quest is ready — complete it by ${formatDay(accessEnd)}.`,
    { event: 'PURCHASE_CONFIRMED', purchase_id: String(purchase.id), task_id: String(purchase.task_id) },
    { dedupeKey: `purchase_paid:${purchase.id}` }
  ).catch((err) => logError(`Purchase push failed for purchase ${purchase.id}: ${err.message}`));

  return paid;
}

// Paid tasks on sale today that this user hasn't got access to — shown
// locked on the task list. Region-limited offers only to hunters in them.
export async function getLockedTasks(bUserId, date = null) {
  date ??= await getUserToday(bUserId);
  const [tasks, country] = await Promise.all([prisma.tasks.findMany({
    where: {
      is_active:  true,
      is_paid:    true,
      start_date: { lte: date },
      OR: [{ end_date: { gte: date } }, { end_date: null }],
      task_purchases: { none: { user_id: bUserId, ...activeOrCompleted(date) } },
    },
    orderBy: { created_at: 'desc' },
  }), getUserCountry(bUserId)]);
  return tasks.filter((t) => isTaskAvailableIn(t, country));
}

// Nightly: a paid task whose sale has ended (end_date passed) is flipped
// inactive once no buyer still has access. Until then it stays active so
// buyers keep it for their full period — the sale itself already stops at
// end_date (onSaleOn / getLockedTasks check the date, not is_active).
// `today` defaults to the date in UTC−12, the last zone to reach any given
// day, so a hunter still on the sale's last day anywhere keeps the task.
export async function deactivateExpiredPaidTasks(today = getLocalDateOnly('Etc/GMT+12')) {
  const { count } = await prisma.tasks.updateMany({
    where: {
      is_paid:   true,
      is_active: true,
      end_date:  { lt: today },
      task_purchases: { none: { status: 'PAID', completed_at: null, access_end: { gte: today } } },
    },
    data:  { is_active: false, updated_at: new Date() },
  });
  return count;
}
