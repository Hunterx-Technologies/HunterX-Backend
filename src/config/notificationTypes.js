// src/config/notificationTypes.js — Per-type push behaviour, single source
// of truth for settings gating, Android channel, deep link and guardrails.
//
//   setting    — user_settings column that must be true (plus notify_all);
//                null = transactional, always sent
//   channel    — Android notification channel id (created by the mobile app)
//   url        — expo-router path the app opens on tap (overridable per
//                notification via data.url)
//   capped     — counts toward / is blocked by the daily push cap

export const DAILY_PUSH_CAP    = 3;  // capped types, rolling 24h

export const NOTIFICATION_TYPES = {
  DAILY_MOTIVATION:   { setting: 'notify_daily_motivation',    channel: 'reminders', url: '/(tabs)',         capped: true },
  // Not capped: the two daily reminders (07:00, 20:00) must both get through.
  TASK_REMINDER:      { setting: 'notify_task_reminders',      channel: 'reminders', url: '/(tabs)',         capped: false },
  NEW_QUEST:          { setting: 'notify_task_reminders',      channel: 'reminders', url: '/(tabs)',         capped: false },
  STREAK_AT_RISK:     { setting: 'notify_streak_preservation', channel: 'streaks',   url: '/(tabs)',         capped: false },
  STREAK_MILESTONE:   { setting: 'notify_streak_milestones',   channel: 'streaks',   url: '/(tabs)',         capped: false }, // home shows the badge popup
  STREAK_FREEZE_USED: { setting: 'notify_streak_freeze',       channel: 'streaks',   url: '/(tabs)',         capped: false },
  STREAK_BROKEN:      { setting: 'notify_streak_freeze',       channel: 'streaks',   url: '/(tabs)',         capped: false },
  LEVEL_UP:           { setting: 'notify_level_up',            channel: 'rewards',   url: '/(tabs)',         capped: false },
  REWARD_READY:       { setting: 'notify_reward_ready',        channel: 'rewards',   url: '/rewards',        capped: false },
  BROADCAST:          { setting: 'notify_announcements',       channel: 'system',    url: '/(tabs)',         capped: false },
  FRIEND_JOINED:      { setting: 'notify_social',              channel: 'social',    url: '/(tabs)/leaderboard', capped: false },
  // Friend requests between existing hunters (friendService.js). Not capped:
  // the sender is waiting on an answer, and requests are rate-limited.
  FRIEND_REQUEST:     { setting: 'notify_social',              channel: 'social',    url: '/invite-friends', capped: false },
  FRIEND_ACCEPTED:    { setting: 'notify_social',              channel: 'social',    url: '/(tabs)/leaderboard?tab=friends', capped: false },
  LEADERBOARD_UPDATE: { setting: 'notify_leaderboard',         channel: 'social',    url: '/(tabs)/leaderboard', capped: true },
  FEEDBACK_UPDATE:    { setting: null,                         channel: 'system',    url: '/feedback',       capped: false },
  HEALTH_SYNC:        { setting: 'notify_task_reminders',      channel: 'system',    url: '/(tabs)/metrics', capped: true },
  WIN_BACK:           { setting: 'notify_daily_motivation',    channel: 'reminders', url: '/(tabs)',         capped: true },
  QUEST_COMPLETED:    { setting: 'notify_level_up',            channel: 'rewards',   url: '/(tabs)',         capped: false },
  DAY_COMPLETE:       { setting: 'notify_streak_milestones',   channel: 'streaks',   url: '/(tabs)',         capped: false },
  ACCOUNT_UPDATE:     { setting: null,                         channel: 'system',    url: '/(tabs)',         capped: false },
  // Proof review outcome (approved / new proof needed / rejected) — transactional.
  TASK_REVIEW:        { setting: null,                         channel: 'system',    url: '/(tabs)',         capped: false },
  // Account deletion (accountDeletionService.js) — transactional.
  ACCOUNT_DELETION:          { setting: null, channel: 'system', url: '/(tabs)/profile', capped: false },
  ACCOUNT_DELETION_REMINDER: { setting: null, channel: 'system', url: '/(tabs)/profile', capped: false },
};

// The only types still pushed while an account waits to be deleted —
// everything else (reminders, streaks, broadcasts…) is held back.
// ACCOUNT_UPDATE too: a ban (or unban) must reach the hunter whatever else is held back.
export const PENDING_DELETION_TYPES = new Set(['ACCOUNT_DELETION', 'ACCOUNT_DELETION_REMINDER', 'ACCOUNT_UPDATE']);

const FALLBACK = { setting: null, channel: 'system', url: '/(tabs)', capped: false };

export function getNotificationTypeConfig(type) {
  return NOTIFICATION_TYPES[type] ?? FALLBACK;
}

export const CAPPED_TYPES = Object.keys(NOTIFICATION_TYPES).filter((t) => NOTIFICATION_TYPES[t].capped);
