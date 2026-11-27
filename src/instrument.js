// src/instrument.js — Sentry error tracking
//
// Loaded ahead of the app with `node --import ./src/instrument.js` (see the
// start scripts and railway.json) so Sentry can hook http/express before
// they're imported — that's what gives every request its own scope, so the
// user set in middleware/auth.js stays on that request's errors only.
//
// Without SENTRY_DSN nothing is initialised and every Sentry call in the
// app is a no-op (local dev, tests).

import 'dotenv/config';
import * as Sentry from '@sentry/node';

const dsn = process.env.SENTRY_DSN;

// Railway sets RAILWAY_ENVIRONMENT_NAME (production / uat) and the deployed
// commit, so issues are split per environment and per deploy.
const environment = process.env.SENTRY_ENVIRONMENT
  || process.env.RAILWAY_ENVIRONMENT_NAME
  || process.env.NODE_ENV
  || 'development';

// Performance traces: every request locally, 10% on Railway to keep the span
// quota low. SENTRY_TRACES_SAMPLE_RATE (0–1) overrides; 0 turns tracing off.
const tracesOverride = process.env.SENTRY_TRACES_SAMPLE_RATE;
const tracesSampleRate = tracesOverride !== undefined && tracesOverride !== ''
  ? Number(tracesOverride)
  : environment === 'development' ? 1.0 : 0.1;

if (dsn) {
  Sentry.init({
    dsn,
    environment,
    release: process.env.RAILWAY_GIT_COMMIT_SHA || undefined,
    // Errors are always sent.
    tracesSampleRate,
    // No IPs or cookies. Users are identified only by what auth.js sets.
    sendDefaultPii: false,
    beforeSend(event) {
      // Bearer tokens and request bodies (passwords, OTPs) never leave the server.
      const headers = event.request?.headers;
      if (headers) {
        for (const name of Object.keys(headers)) {
          if (/^(authorization|cookie)$/i.test(name)) delete headers[name];
        }
      }
      if (event.request) delete event.request.data;
      // The SDK fills in the client IP even with sendDefaultPii off.
      if (event.user) delete event.user.ip_address;
      return event;
    },
  });
}
