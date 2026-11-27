// src/utils/logger.js — Console logger with timestamps

import * as Sentry from '@sentry/node';

export function info(message) {
  console.log(`[${new Date().toISOString()}] INFO: ${message}`);
}

// Also kept as a Sentry breadcrumb, so the errors logged just before a
// reported exception show up alongside it (no-op without SENTRY_DSN).
export function logError(message) {
  console.error(`[${new Date().toISOString()}] ERROR: ${message}`);
  Sentry.addBreadcrumb({ category: 'log', level: 'error', message: String(message) });
}
