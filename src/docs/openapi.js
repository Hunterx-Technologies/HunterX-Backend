// src/docs/openapi.js — OpenAPI 3.0 description of the HunterX API.
//
// Served as JSON at GET /api/docs/openapi.json and as Swagger UI at
// GET /api/docs (see src/docs/index.js). test/openapi.test.js fails if a
// route is added to or removed from the Express routers without being
// added here, so keep the two in step.
//
// Request bodies list the fields the routes read. Response bodies use the
// standard envelope { success, message, data }; `data` is described in each
// operation's description where its shape matters to a client.

// ── Schema helpers ──────────────────────────────────────────
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const num = (description, extra = {}) => ({ type: 'number', description, ...extra });
const bool = (description, extra = {}) => ({ type: 'boolean', description, ...extra });
const id = (description = 'ID (a large number, sent as a string)') => ({ type: 'string', pattern: '^\\d+$', description });
const date = (description) => str(description, { format: 'date', example: '2026-12-04' });
const enm = (values, description) => ({ type: 'string', enum: values, description });
const arr = (items, description) => ({ type: 'array', items, description });
const obj = (properties, required = [], description) => ({
  type: 'object',
  ...(description ? { description } : {}),
  properties,
  ...(required.length ? { required } : {}),
});
const ids = (description = 'IDs to mark') => obj({ ids: arr(id(), description) }, ['ids']);

const Onboarding = arr(
  obj({ questionId: str('Onboarding question key'), answer: { description: 'The answer (string, number or array)' } }, ['questionId', 'answer']),
  'Onboarding answers from the setup wizard',
);
const TokenPair = obj({
  user: { $ref: '#/components/schemas/User' },
  access_token: str('Short-lived access token (default 15 minutes)'),
  refresh_token: str('Refresh token (default 30 days). Single use: each refresh returns a new one.'),
  isNew: bool('True when this call created the account'),
});

// ── Operation builder ───────────────────────────────────────
const ACCESS = {
  public: { security: [], note: 'Access: public (no token).' },
  user: { security: [{ bearerAuth: [] }], note: 'Access: any signed-in user.' },
  admin: { security: [{ bearerAuth: [] }], note: 'Access: admin only. Other users get 403.' },
};

const ERROR_RESPONSES = {
  400: 'BadRequest', 401: 'Unauthorized', 403: 'Forbidden', 404: 'NotFound',
  409: 'Conflict', 422: 'Unprocessable', 429: 'TooManyRequests',
};

const paths = {};

/**
 * Adds one operation. `path` uses OpenAPI {param} syntax, relative to /api.
 * def: { tag, access, summary, description?, body?, multipart?, query?, ok?, status?, data?, errors? }
 */
function route(method, path, def) {
  const access = ACCESS[def.access];
  const pathParams = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    name, in: 'path', required: true, schema: { type: 'string' },
  }));
  const query = Object.entries(def.query || {}).map(([name, schema]) => ({
    name, in: 'query', required: false, schema, description: schema.description,
  }));
  const status = String(def.status || 200);
  const errors = new Set([...(def.errors || []), ...(def.access === 'public' ? [] : [401]), ...(def.access === 'admin' ? [403] : [])]);
  const op = {
    tags: [def.tag],
    summary: def.summary,
    description: [def.description, access.note].filter(Boolean).join('\n\n'),
    operationId: `${method}${path.replace(/[{}]/g, '').replace(/[^a-zA-Z0-9]+(.)?/g, (_, c) => (c ? c.toUpperCase() : ''))}`,
    security: access.security,
    parameters: [...pathParams, ...query, ...(def.access === 'public' ? [] : [{ $ref: '#/components/parameters/Timezone' }])],
    responses: {
      [status]: {
        description: def.ok || 'Success',
        content: { 'application/json': { schema: envelope(def.data) } },
      },
      ...Object.fromEntries([...errors].sort().map((code) => [String(code), { $ref: `#/components/responses/${ERROR_RESPONSES[code]}` }])),
    },
  };
  if (def.body || def.multipart) {
    op.requestBody = { required: !def.bodyOptional, content: {} };
    if (def.body) op.requestBody.content['application/json'] = { schema: def.body };
    if (def.multipart) op.requestBody.content['multipart/form-data'] = { schema: def.multipart };
  }
  if (!op.parameters.length) delete op.parameters;
  paths[path] = paths[path] || {};
  paths[path][method] = op;
}

function envelope(data) {
  return {
    allOf: [
      { $ref: '#/components/schemas/Envelope' },
      ...(data ? [{ type: 'object', properties: { data } }] : []),
    ],
  };
}

// ── Health ──────────────────────────────────────────────────
route('get', '/health', {
  tag: 'Health', access: 'public', summary: 'Server and database status',
  description: '200 when healthy, 503 when the database is unreachable. This endpoint returns `{ success, message, timestamp, env, database }` without the usual `data` field.',
});

// ── Auth ────────────────────────────────────────────────────
const signupExtras = {
  referral_code: str('Invite code of the friend who invited this user'),
  routine_task_ids: arr(id(), 'Routine quests chosen during onboarding'),
};
route('post', '/auth/send-otp', {
  tag: 'Auth', access: 'public', summary: 'Email a sign-up verification code',
  description: 'Sends a 6-digit code, valid for 10 minutes. 409 `ACCOUNT_EXISTS` if the email already has an account; 409 `ACCOUNT_PENDING_DELETION_LOGIN_TO_RESTORE` if it is waiting to be deleted; 429 `OTP_COOLDOWN` (one code per email per minute).',
  body: obj({ email: str('Email address', { format: 'email' }) }, ['email']),
  errors: [400, 409, 429],
});
route('post', '/auth/verify-otp', {
  tag: 'Auth', access: 'public', summary: 'Check a sign-up verification code',
  description: 'Must succeed before POST /auth/register.',
  body: obj({ email: str('Email address', { format: 'email' }), otp: str('6-digit code', { pattern: '^\\d{6}$' }) }, ['email', 'otp']),
  errors: [400, 429],
});
route('post', '/auth/register', {
  tag: 'Auth', access: 'public', summary: 'Create an email and password account',
  description: 'Creates the account and saves the onboarding answers. 403 if the email has not been verified. Password: at least 8 characters, with an upper-case letter, a number and a special character. Hunter name: letters only (400 `INVALID_NAME`). camelCase field names are also accepted.',
  body: obj({ name: str('Hunter name'), email: str('Email', { format: 'email' }), password: str('Password', { format: 'password' }), onboarding: Onboarding, ...signupExtras }, ['name', 'email', 'password']),
  status: 201, ok: 'Account created', data: TokenPair, errors: [400, 403, 409, 429],
});
route('post', '/auth/login', {
  tag: 'Auth', access: 'public', summary: 'Sign in with email and password',
  description: 'Also used by the admin panel with an ADMIN account. 401 for wrong details; 429 `LOGIN_LOCKED` for 15 minutes after repeated wrong passwords; 403 `ACCOUNT_SUSPENDED` for banned users.',
  body: obj({ email: str('Email', { format: 'email' }), password: str('Password', { format: 'password' }) }, ['email', 'password']),
  data: TokenPair, errors: [400, 401, 403, 429],
});
route('post', '/auth/google', {
  tag: 'Auth', access: 'public', summary: 'Sign in with Google',
  description: 'Creates the account on first sign-in, otherwise signs in.',
  body: obj({ idToken: str('Google ID token'), onboarding: Onboarding, ...signupExtras }, ['idToken']),
  data: TokenPair, errors: [400, 401, 403, 429],
});
route('post', '/auth/apple', {
  tag: 'Auth', access: 'public', summary: 'Sign in with Apple',
  description: 'The authorization code lets the server revoke Apple access when the account is deleted.',
  body: obj({ idToken: str('Apple identity token'), nonce: str('Nonce used for the request'), authorization_code: str('Apple authorization code'), onboarding: Onboarding, ...signupExtras }, ['idToken']),
  data: TokenPair, errors: [400, 401, 403, 429],
});
route('post', '/auth/refresh', {
  tag: 'Auth', access: 'public', summary: 'Get a new token pair',
  description: 'Refresh tokens rotate: each can be used once. Reusing an old one ends that device\'s session. `refresh_token` is also accepted.',
  body: obj({ refreshToken: str('Refresh token') }, ['refreshToken']),
  data: obj({ access_token: str('New access token'), refresh_token: str('New refresh token') }),
  errors: [400, 401, 403, 429],
});
route('post', '/auth/logout', {
  tag: 'Auth', access: 'public', summary: 'End this device\'s session',
  description: 'Revokes the refresh token. Always succeeds.',
  body: obj({ refreshToken: str('Refresh token') }), bodyOptional: true, errors: [429],
});
route('post', '/auth/change-password', {
  tag: 'Auth', access: 'user', summary: 'Change password',
  description: 'Signs out every other device and returns a new token pair. 400 `NO_PASSWORD` for Google/Apple-only accounts; 400 `PASSWORD_MISMATCH`.',
  body: obj({ currentPassword: str('Current password', { format: 'password' }), newPassword: str('New password', { format: 'password' }), confirmPassword: str('New password again', { format: 'password' }) }, ['currentPassword', 'newPassword']),
  data: obj({ access_token: str('New access token'), refresh_token: str('New refresh token') }),
  errors: [400, 404, 429],
});
route('post', '/auth/forgot-password', {
  tag: 'Auth', access: 'public', summary: 'Email a password-reset link',
  description: '404 `ACCOUNT_NOT_FOUND`; 400 `SOCIAL_ACCOUNT` for Google/Apple-only accounts.',
  body: obj({ email: str('Email', { format: 'email' }) }, ['email']),
  errors: [400, 404, 429],
});
route('post', '/auth/reset-password', {
  tag: 'Auth', access: 'public', summary: 'Set a new password from the reset link',
  description: 'Signs out every device.',
  body: obj({ token: str('Token from the email link'), newPassword: str('New password', { format: 'password' }), confirmPassword: str('New password again', { format: 'password' }) }, ['token', 'newPassword']),
  errors: [400, 429],
});
route('post', '/auth/complete-onboarding', {
  tag: 'Auth', access: 'user', summary: 'Save onboarding answers for an existing account',
  description: 'For accounts created without the wizard (e.g. Google sign-in from the Login screen).',
  body: obj({ onboarding: Onboarding, ...signupExtras }, ['onboarding']),
  data: obj({ user: { $ref: '#/components/schemas/User' } }), errors: [400],
});
route('get', '/auth/me', {
  tag: 'Auth', access: 'user', summary: 'The signed-in user',
  description: 'Profile, progression (XP, level, rank, streak, lives) and settings flags.',
  data: obj({ user: { $ref: '#/components/schemas/User' } }), errors: [404],
});

// ── Users and settings ─────────────────────────────────────
const ProfileBody = obj({
  name: str('Hunter name (letters only)'),
  date_of_birth: date('Date of birth (age must be 18–80)'),
  gender: str('Gender'),
  height_cm: num('Height in centimetres'),
  weight_kg: num('Weight in kilograms'),
}, [], 'Any subset. Age, BMI and daily goals are recalculated.');
const ProfileOk = { data: obj({ user: { $ref: '#/components/schemas/User' } }), errors: [400] };
for (const p of ['/users/profile', '/auth/profile']) {
  const older = p === '/auth/profile' ? ' (older path, kept for compatibility)' : '';
  route('patch', p, { tag: 'Users', access: 'user', summary: `Update profile${older}`, body: ProfileBody, ...ProfileOk });
  route('put', p, { tag: 'Users', access: 'user', summary: `Update profile${older}`, body: ProfileBody, ...ProfileOk });
}
for (const p of ['/users/me/avatar', '/users/avatar']) {
  route('patch', p, {
    tag: 'Users', access: 'user', summary: p === '/users/avatar' ? 'Change avatar (older path)' : 'Change avatar',
    body: obj({ avatar_id: id('Avatar ID (or `avatarId`)') }, ['avatar_id']), ...ProfileOk,
  });
}
const EmailChange = {
  tag: 'Users', access: 'user',
  description: 'Two steps. Step 1 `{ email, currentPassword? }` returns 202 and emails a code to the new address (`currentPassword` is required for accounts with a password). Step 2 `{ email, otp }` returns 200 with the updated user. Errors: 409 `EMAIL_EXISTS`, 401 `INVALID_CURRENT_PASSWORD`, 429 `OTP_COOLDOWN`, 410 `OTP_EXPIRED`, 423 `OTP_TOO_MANY_ATTEMPTS`, 502 `EMAIL_SEND_FAILED`.',
  body: obj({ email: str('New email', { format: 'email' }), currentPassword: str('Current password (step 1)', { format: 'password' }), otp: str('6-digit code (step 2)', { pattern: '^\\d{6}$' }) }, ['email']),
  data: obj({ user: { $ref: '#/components/schemas/User' } }), errors: [400, 409, 429],
};
route('patch', '/users/me/email', { ...EmailChange, summary: 'Change email' });
route('patch', '/users/email', { ...EmailChange, summary: 'Change email (older path)' });
route('patch', '/auth/email', { ...EmailChange, summary: 'Change email (older path)' });
route('get', '/users/activity', {
  tag: 'Users', access: 'user', summary: 'Recent activity (Profile → Activities)',
  query: { page: int('Page (default 1)'), limit: int('Items per page (default 10)') },
});
route('get', '/users/me/streak-badges/unseen', {
  tag: 'Users', access: 'user', summary: 'Streak badges earned but not shown yet',
  data: obj({ badges: arr(obj({ id: id(), badge_id: str('Badge'), name: str('Name'), description: str('Description'), streak_days: int('Streak days'), earned_at: str('When earned', { format: 'date-time' }) })) }),
});
route('post', '/users/me/streak-badges/seen', { tag: 'Users', access: 'user', summary: 'Mark streak badges as shown', body: ids('Badge IDs shown'), errors: [400] });
route('get', '/users/me/level-up', {
  tag: 'Users', access: 'user', summary: 'A level-up the app has not shown yet',
  description: 'For example after a photo proof was approved. `null` when there is none.',
});
route('post', '/users/me/level-up/seen', { tag: 'Users', access: 'user', summary: 'Mark level-ups as shown', body: ids('Level-up event IDs shown'), errors: [400] });
const Settings = obj({
  notify_all: bool('Master switch for non-essential notifications (default true)'),
  notify_daily_motivation: bool('Daily motivation and "we miss you" (default true)'),
  notify_task_reminders: bool('Quest reminders and new-quest alerts (default true)'),
  notify_streak_preservation: bool('Streak-at-risk alerts (default true)'),
  notify_streak_milestones: bool('Streak badge alerts (default true)'),
  notify_streak_freeze: bool('Streak life used / streak broken (default true)'),
  notify_level_up: bool('Level-up alerts (default true)'),
  notify_reward_ready: bool('Reward ready / expiring (default true)'),
  notify_announcements: bool('Offers and announcements, opt-in (default false)'),
  notify_social: bool('Friend joined / friend requests (default true)'),
  notify_leaderboard: bool('Leaderboard position updates (default true)'),
  leaderboard_visible: bool('Show the user on leaderboards (default true)'),
  timezone: str('IANA time zone (default Asia/Kolkata)'),
  reminder_time: str('Daily reminder time, local HH:MM (default 19:00)', { pattern: '^\\d{2}:\\d{2}$' }),
});
route('get', '/users/me/settings', { tag: 'Users', access: 'user', summary: 'Notification and visibility settings', data: obj({ settings: Settings }) });
route('patch', '/users/me/settings', { tag: 'Users', access: 'user', summary: 'Update settings', body: Settings, data: obj({ settings: Settings }), errors: [400] });
route('post', '/users/me/devices', {
  tag: 'Users', access: 'user', summary: 'Register this phone\'s push token',
  description: 'Called after sign-in and on each app open.',
  body: obj({ token: str('Expo push token'), platform: enm(['IOS', 'ANDROID'], 'Platform'), app_version: str('App version'), timezone: str('IANA time zone') }, ['token', 'platform']),
  errors: [400],
});
route('delete', '/users/me/devices', {
  tag: 'Users', access: 'user', summary: 'Remove this phone\'s push token',
  description: 'Called on logout.',
  body: obj({ token: str('Expo push token') }, ['token']), errors: [400],
});
route('delete', '/users/me', {
  tag: 'Users', access: 'user', summary: 'Delete the account immediately',
  description: '**Permanent and immediate.** Not used by the current app, which uses the 30-day scheduled deletion (POST /account/delete/link). Kept for compatibility.',
});
route('get', '/users/me/data-export', {
  tag: 'Users', access: 'user', summary: 'Data export status',
  data: obj({ email: str('Masked email the export goes to'), lastRequestedAt: str('Last request', { format: 'date-time', nullable: true }), nextAvailableAt: str('When the next request is allowed', { format: 'date-time', nullable: true }) }),
});
route('post', '/users/me/data-export', {
  tag: 'Users', access: 'user', summary: 'Email the user a copy of their data',
  description: 'Sent as an Excel file. Once per 24 hours (429 otherwise).',
  errors: [429],
});

// ── Avatars ────────────────────────────────────────────────
route('get', '/avatars', { tag: 'Avatars', access: 'public', summary: 'Avatars the user can choose from' });

// ── Quests ─────────────────────────────────────────────────
route('get', '/tasks/today', {
  tag: 'Quests', access: 'user', summary: 'Today\'s quests',
  description: 'Daily routine, daily admin, weekly and monthly quests with status, XP and `day_complete_seen`.',
});
route('get', '/tasks/routine', { tag: 'Quests', access: 'user', summary: 'All routine quests, with `selected` for the user\'s list' });
route('put', '/tasks/routine', {
  tag: 'Quests', access: 'user', summary: 'Replace the user\'s routine quests',
  body: obj({ task_ids: arr(id(), 'At least one routine quest ID (or `taskIds`)') }, ['task_ids']), errors: [400],
});
route('put', '/tasks/{taskId}/complete', {
  tag: 'Quests', access: 'user', summary: 'Complete, partly complete or skip a quest',
  description: 'Returns XP gained, streak, level-up, rewards earned and the updated `user` (same shape as GET /auth/me). A completed quest cannot be changed again. Refused while the account is waiting to be deleted.',
  body: obj({ status: enm(['COMPLETED', 'PARTIAL', 'SKIPPED'], 'New status'), progress_value: num('Progress toward the quest target, where the quest has one') }, ['status']),
  errors: [400, 403, 404, 409],
});
route('post', '/tasks/{taskId}/proof', {
  tag: 'Quests', access: 'user', summary: 'Submit photo proof',
  description: 'Upload the photos to Cloudinary first (POST /media/signature), then send their URLs. The quest becomes `IN_REVIEW`; XP is paid after an admin approves. Errors: `INVALID_PROOF`, `PROOF_NOT_REQUIRED`, `TASK_IN_REVIEW`, `TASK_PROOF_REJECTED`, `TASK_ALREADY_COMPLETED`.',
  body: obj({ proof_urls: arr(str('Cloudinary image URL', { format: 'uri' }), '1 to 5 photo URLs, as many as the quest requires') }, ['proof_urls']),
  errors: [400, 403, 404, 409],
});
route('put', '/tasks/{taskId}/reopen', {
  tag: 'Quests', access: 'user', summary: 'Undo a skipped quest',
  description: 'Only works on skipped quests.', errors: [400, 403, 404, 409],
});
route('post', '/tasks/streak/resolve', {
  tag: 'Quests', access: 'user', summary: 'Resolve missed days',
  description: '`USE_LIVES` keeps the streak by spending streak lives; `DROP` ends the streak now.',
  body: obj({ action: enm(['USE_LIVES', 'DROP'], 'What to do') }, ['action']), errors: [400, 403, 409],
});
route('get', '/tasks/streak/events', {
  tag: 'Quests', access: 'user', summary: 'Streak events not shown yet',
  data: obj({ events: arr(obj({ id: id(), type: enm(['LIFE_USED', 'STREAK_BROKEN'], 'Event'), lives_lost: int('Lives used'), lives_left: int('Lives left'), streak_days: int('Streak days'), created_at: str('When', { format: 'date-time' }) })) }),
});
route('post', '/tasks/streak/events/seen', { tag: 'Quests', access: 'user', summary: 'Mark streak events as shown', body: ids('Streak event IDs shown'), errors: [400] });
route('post', '/tasks/day-complete/seen', {
  tag: 'Quests', access: 'user', summary: 'Mark the "Day Complete" screen as shown',
  body: obj({ date: date('The day (defaults to today in the user\'s time zone)') }), bodyOptional: true,
});
route('get', '/tasks/activity', {
  tag: 'Quests', access: 'user', summary: 'Activity figures and quest history',
  query: { page: int('Page (default 1)'), limit: int('Items per page (default 10)') },
});

// ── Rewards ────────────────────────────────────────────────
route('get', '/rewards', {
  tag: 'Rewards', access: 'user', summary: 'The user\'s rewards',
  description: 'Newest first, 20 per page: `{ items, next_cursor, counts }`. Prize details appear only after scratching.',
  query: { tab: enm(['ACTIVE', 'USED', 'EXPIRED'], 'Which list (default ACTIVE)'), cursor: str('`next_cursor` from the previous page') },
});
route('get', '/rewards/unseen', { tag: 'Rewards', access: 'user', summary: 'Scratch cards not shown yet', data: obj({ rewards: arr({ type: 'object' }) }) });
route('post', '/rewards/{id}/seen', { tag: 'Rewards', access: 'user', summary: 'Mark a scratch card as shown', errors: [404, 429] });
route('post', '/rewards/{id}/scratch', {
  tag: 'Rewards', access: 'user', summary: 'Reveal the prize',
  description: 'Returns the same prize on every call. 409 `REWARD_EXPIRED` / `REWARD_USED`; 422 `NO_COUPON_AVAILABLE`.',
  errors: [403, 404, 409, 422, 429],
});
route('post', '/rewards/{id}/use', { tag: 'Rewards', access: 'user', summary: 'Mark a scratched reward as used', errors: [403, 404, 409, 429] });

// ── Leaderboard, referrals and friends ─────────────────────
route('get', '/leaderboard', {
  tag: 'Leaderboard', access: 'user', summary: 'Users ranked by all-time XP',
  description: 'Includes the caller\'s own position. Users who hid themselves are excluded.',
  query: { scope: enm(['global', 'friends'], 'Which leaderboard'), limit: int('Page size'), cursor: str('Cursor from the previous page') },
  errors: [400, 429],
});
route('get', '/referrals/invited', {
  tag: 'Leaderboard', access: 'user', summary: 'Users who joined with the caller\'s invite code',
  description: 'Up to 200, most recent first; `count` covers all of them. Users with leaderboard visibility off appear as `{ id, visible: false }`. No emails or Hunter IDs. Invites do not give XP or rewards.',
  data: obj({ count: int('Total invited users who joined'), friends: arr(obj({ id: id(), visible: bool('Shown on leaderboards'), name: str('Name'), avatarUrl: str('Avatar URL'), rankName: str('Rank'), level: int('Level') })) }),
  errors: [429],
});
const friend = (method, path, summary, description, errors = []) =>
  route(method, path, { tag: 'Friends', access: 'user', summary, description, errors: [404, 429, ...errors] });
friend('get', '/friends/card/{userId}', 'A user\'s hunter card', 'Name, avatar, level, rank, best streak, join month and friendship status.');
friend('get', '/friends/card/code/{code}', 'Hunter card by friend or invite code');
friend('get', '/friends/requests', 'Incoming and outgoing friend requests');
friend('post', '/friends/requests/{userId}', 'Send a friend request', 'Daily cap on requests. Refused while the account is waiting to be deleted.', [400, 403, 409]);
friend('post', '/friends/requests/{userId}/accept', 'Accept a friend request', undefined, [403, 409]);
friend('post', '/friends/requests/{userId}/decline', 'Decline a friend request');
friend('delete', '/friends/requests/{userId}', 'Cancel a request you sent');
friend('post', '/friends/link/{code}', 'Become friends using an invite or friend code', undefined, [400, 403, 409]);
friend('delete', '/friends/{userId}', 'Remove a friend');
friend('get', '/friends/blocks', 'Users you have blocked');
friend('post', '/friends/blocks/{userId}', 'Block a user', 'The blocked user is not told.', [400]);
friend('delete', '/friends/blocks/{userId}', 'Unblock a user');

// ── Notifications inbox ────────────────────────────────────
route('get', '/notifications', {
  tag: 'Notifications', access: 'user', summary: 'Notification inbox',
  description: 'Newest first: `{ notifications, next_cursor, unread_count }`. Each item has a `url` (the app screen to open).',
  query: { cursor: str('Cursor from the previous page'), limit: int('Page size (default 20)') },
});
route('get', '/notifications/unread-count', { tag: 'Notifications', access: 'user', summary: 'Unread count for the bell badge', data: obj({ unread_count: int('Unread notifications') }) });
route('post', '/notifications/read', {
  tag: 'Notifications', access: 'user', summary: 'Mark notifications as read',
  body: obj({ ids: arr(id(), 'Notification IDs'), all: bool('Mark everything read') }),
  data: obj({ unread_count: int('Unread notifications left') }), errors: [400],
});
route('post', '/notifications/test', {
  tag: 'Notifications', access: 'user', summary: 'Send the caller a test push (testing only)',
  description: 'Returns 404 in production unless switched on in the server settings.',
  body: { type: 'object', description: 'Optional test options' }, bodyOptional: true, errors: [404],
});

// ── Media, feedback, ratings ───────────────────────────────
route('post', '/media/signature', {
  tag: 'Media', access: 'user', summary: 'Signed Cloudinary upload permission',
  description: 'Short-lived. The app uploads the image straight to Cloudinary, then sends the resulting URL to the relevant endpoint (quest proof, feedback, avatar).',
  body: obj({ folder: enm(['avatars', 'guest-pass', 'task-proof', 'misc'], 'Upload folder (default misc)') }), bodyOptional: true,
  errors: [400, 429],
});
route('post', '/feedback', {
  tag: 'Feedback', access: 'user', summary: 'Send feedback',
  description: 'Saved, then posted to the team\'s private Discord channel.',
  body: obj({ category: enm(['bug_report', 'suggestion', 'other'], 'Category'), message: str('Message'), attachmentUrl: str('Screenshot URL (from /media/signature upload)', { format: 'uri' }), allowFollowup: bool('The team may follow up'), app_version: str('App version'), device_os: str('Device OS') }, ['category', 'message']),
  status: 201, errors: [400],
});
route('get', '/feedback/mine', { tag: 'Feedback', access: 'user', summary: 'The user\'s feedback and its status' });
route('post', '/ratings', {
  tag: 'Feedback', access: 'user', summary: 'Rate HunterX',
  description: 'One rating per user; a new one replaces the old.',
  body: obj({ stars: int('1 to 5', { minimum: 1, maximum: 5 }), category: enm(['quests_xp', 'ui_design', 'performance', 'notifications', 'other'], 'What the rating is about'), comment: str('Comment'), app_version: str('App version'), device_os: str('Device OS') }, ['stars']),
  errors: [400],
});

// ── Public (website and sign-up) ───────────────────────────
route('get', '/public/referral/{code}', {
  tag: 'Public', access: 'public', summary: 'Check an invite code',
  description: 'Used by the website invite page. Exposes only the inviter\'s display name.',
  data: obj({ valid: bool('Whether the code exists'), inviterName: str('Inviter display name (when valid)') }), errors: [429],
});
route('get', '/public/routine-tasks', { tag: 'Public', access: 'public', summary: 'Routine quests offered during onboarding' });
const deletionOtp = obj({ email: str('Account email', { format: 'email' }), otp: str('6-digit code', { pattern: '^\\d{6}$' }) }, ['email', 'otp']);
route('post', '/public/account-deletion/request', {
  tag: 'Account deletion', access: 'public', summary: 'Email a code to delete, or cancel deleting, an account',
  description: 'Same answer whether or not the email has an account.',
  body: obj({ email: str('Account email', { format: 'email' }), purpose: enm(['delete', 'cancel'], 'What the code is for') }, ['email', 'purpose']),
  errors: [400, 429],
});
route('post', '/public/account-deletion/confirm', {
  tag: 'Account deletion', access: 'public', summary: 'Schedule deletion with an emailed code',
  description: 'The account is deleted 30 days later unless the user signs in or cancels.',
  body: deletionOtp, data: obj({ scheduledFor: str('Deletion date', { format: 'date-time' }) }), errors: [400, 429],
});
route('post', '/public/account-deletion/confirm-token', {
  tag: 'Account deletion', access: 'public', summary: 'Schedule deletion with the app\'s one-time link',
  body: obj({ token: str('Token from POST /account/delete/link') }, ['token']),
  data: obj({ scheduledFor: str('Deletion date', { format: 'date-time' }) }), errors: [400, 429],
});
route('post', '/public/account-deletion/cancel', { tag: 'Account deletion', access: 'public', summary: 'Cancel a scheduled deletion', body: deletionOtp, errors: [400, 429] });
route('post', '/account/delete/link', {
  tag: 'Account deletion', access: 'user', summary: 'One-time link to the website delete-account page',
  description: 'Valid for 10 minutes. The user confirms on the website.',
  data: obj({ url: str('Link', { format: 'uri' }), expiresInSeconds: int('Seconds until the link expires') }), errors: [429],
});
route('post', '/account/delete/cancel', { tag: 'Account deletion', access: 'user', summary: '"Keep my account": cancel a scheduled deletion' });

// ── Admin: dashboard ───────────────────────────────────────
const DASHBOARD = {
  kpis: 'Headline figures', subscriptions: 'Subscriptions (no data in MVP 1)', 'mrr-trend': 'Revenue trend (no data in MVP 1)',
  transactions: 'Transactions (no data in MVP 1)', referrals: 'Referral totals', 'top-referrers': 'Top referrers',
  'referral-activity': 'Referral activity', coupons: 'Coupon totals', 'coupon-activity': 'Coupon activity',
  'dau-trend': 'Daily active users trend', 'rank-distribution': 'Users per rank', 'streak-dropoff': 'Where streaks end',
  'needs-attention': 'Items needing attention (proof reviews, open feedback)',
};
const dashboardQuery = {
  range: enm(['7d', '30d', '60d', '90d', '6m', '1y', '3y'], 'Date range (default 7d)'),
  from: date('Start date, IST (instead of range)'), to: date('End date, IST (instead of range)'),
  page: int('Page (list widgets)'), limit: int('Page size (list widgets)'), sort: str('Sort order (list widgets)'),
};
for (const [widget, summary] of Object.entries(DASHBOARD)) {
  route('get', `/admin/dashboard/${widget}`, { tag: 'Admin: dashboard', access: 'admin', summary, query: dashboardQuery, errors: [400] });
}

// ── Admin: users ───────────────────────────────────────────
route('get', '/admin/users/stats', { tag: 'Admin: users', access: 'admin', summary: 'Summary cards: total users, active today, average level and streak' });
route('get', '/admin/users/ranks', { tag: 'Admin: users', access: 'admin', summary: 'Ranks for the filter dropdown' });
route('get', '/admin/users', {
  tag: 'Admin: users', access: 'admin', summary: 'Search and filter users',
  query: {
    search: str('Name, email or Hunter ID'), rank: str('Rank'), level: str('Level range, e.g. 1-10'),
    status: enm(['ACTIVE', 'BANNED'], 'Account status'), date_preset: enm(['7d', '30d', '90d', 'all'], 'Sign-up date preset'),
    start_date: date('Sign-up from'), end_date: date('Sign-up to'),
    sort_by: enm(['signup_date', 'name', 'level', 'streak'], 'Sort'), deletion: enm(['PENDING'], 'Only accounts waiting to be deleted'),
    page: int('Page'), limit: int('Page size (max 100)', { maximum: 100 }),
  },
  errors: [400],
});
route('get', '/admin/users/{id}', { tag: 'Admin: users', access: 'admin', summary: 'Full detail for one user', errors: [404] });
route('patch', '/admin/users/{id}/ban', {
  tag: 'Admin: users', access: 'admin', summary: 'Suspend a user',
  description: 'Admins cannot be banned.', body: obj({ reason: str('Reason shown to the user', { maxLength: 500 }) }), bodyOptional: true, errors: [400, 404],
});
route('patch', '/admin/users/{id}/unban', { tag: 'Admin: users', access: 'admin', summary: 'Lift a suspension (progress is kept)', errors: [404] });
route('post', '/admin/users/{id}/reset-streak', { tag: 'Admin: users', access: 'admin', summary: 'Set the current streak to 0', description: 'Longest streak and lives are kept.', errors: [404] });
route('post', '/admin/admins', {
  tag: 'Admin: users', access: 'admin', summary: 'Create another admin account',
  description: 'The password must meet the normal password rules.',
  body: obj({ name: str('Name'), email: str('Email', { format: 'email' }), password: str('Password', { format: 'password' }) }, ['name', 'email', 'password']),
  status: 201, errors: [400, 409],
});

// ── Admin: quests ──────────────────────────────────────────
const TaskFields = {
  title: str('Title'),
  task_type: enm(['DAILY_ADMIN', 'WEEKLY', 'MONTHLY'], 'Quest type'),
  is_recurring: bool('Repeats (true) or one-time (false)'),
  start_date: date('First day; cannot be in the past'),
  end_date: date('Last day (one-time quests derive it when omitted)'),
  description: str('Description'), tag: str('Tag'),
  image_url: str('Image URL', { format: 'uri' }), image_url_male: str('Image URL for men', { format: 'uri' }), image_url_female: str('Image URL for women', { format: 'uri' }),
  xp_reward: int('XP; capped at 10 (daily), 70 (weekly), 300 (monthly)'),
  allows_partial: bool('Allow partial completion (half XP)'),
  target_value: num('Target to log progress toward'), target_unit: str('Unit of the target'),
  special_reward_id: { ...id('Special reward given on completion'), nullable: true },
  proof_count: int('Photos required as proof, 0–5', { minimum: 0, maximum: 5 }),
  regions: arr(str('ISO 3166-1 alpha-2 country code'), 'Countries the quest is for; empty = worldwide (country is estimated from the phone\'s time zone)'),
};
const TaskMultipart = obj({
  ...TaskFields,
  image_male: str('Image file for men (≤2 MB)', { format: 'binary' }),
  image_female: str('Image file for women (≤2 MB)', { format: 'binary' }),
  regions: str('Comma-separated country codes, or `worldwide`'),
  special_reward_id: str('Special reward ID, or `none`'),
});
route('get', '/admin/tasks', { tag: 'Admin: quests', access: 'admin', summary: 'All quests, newest first' });
route('post', '/admin/tasks', {
  tag: 'Admin: quests', access: 'admin', summary: 'Create a quest',
  body: obj(TaskFields, ['title', 'task_type', 'is_recurring', 'start_date', 'xp_reward']), multipart: TaskMultipart,
  status: 201, errors: [400],
});
route('patch', '/admin/tasks/{id}', {
  tag: 'Admin: quests', access: 'admin', summary: 'Edit a quest',
  description: 'Same fields as create. Built-in routine quests accept only `is_active`.',
  body: obj({ ...TaskFields, is_active: bool('Active') }), multipart: TaskMultipart, errors: [400, 404],
});
route('delete', '/admin/tasks/{id}', {
  tag: 'Admin: quests', access: 'admin', summary: 'Delete an unused quest',
  description: '409 `TASK_IN_USE` once anyone has had the quest; deactivate it instead.', errors: [404, 409],
});
route('get', '/admin/tasks/{id}/assignment-stats', {
  tag: 'Admin: quests', access: 'admin', summary: 'How many users got and completed a quest',
  data: obj({ users_assigned: int('Users assigned'), shown_today: int('Shown today'), first_shown_on: date('First shown'), last_shown_on: date('Last shown'), users_completed: int('Users who completed'), completions: int('Completions'), completion_rate: num('Completion rate') }),
  errors: [404],
});
route('get', '/admin/tasks/review-queue', {
  tag: 'Admin: quests', access: 'admin', summary: 'Photo-proof review queue',
  description: '`IN_REVIEW` is the queue (oldest first); the other statuses are past decisions. Returns `{ items, next_cursor, counts }`. Approval is refused (409 `USER_PENDING_DELETION`) while the user is waiting to be deleted.',
  query: { status: enm(['IN_REVIEW', 'RESUBMIT', 'REJECTED', 'COMPLETED'], 'Which list (default IN_REVIEW)'), cursor: str('Cursor from the previous page'), deletion: enm(['PENDING'], 'Only users waiting to be deleted') },
});
route('post', '/admin/tasks/review-queue/{id}/decision', {
  tag: 'Admin: quests', access: 'admin', summary: 'Approve, ask for new photos, or reject a proof',
  description: '`APPROVE` completes the quest and pays XP. `RESUBMIT` asks for new photos. `REJECT` is final for that period. The user is notified.',
  body: obj({ decision: enm(['APPROVE', 'RESUBMIT', 'REJECT'], 'Decision'), note: str('Reason shown to the user; required for RESUBMIT and REJECT', { maxLength: 300 }) }, ['decision']),
  errors: [400, 404, 409],
});

// ── Admin: rewards and coupons ─────────────────────────────
const CouponFields = {
  title: str('Offer title'), coupon_code: str('Coupon code'),
  discount_type: enm(['PERCENT', 'FLAT'], 'Discount type'), discount_value: num('Discount value'),
  currency: str('Currency (FLAT discounts)'),
  chance_percent: num('Chance of being won, 0–100 (required on create); a reward\'s active coupons add up to at most 100'),
  total_quantity: { ...int('Stock; null = unlimited'), nullable: true },
  valid_from: str('Valid from', { format: 'date-time' }), valid_until: str('Valid until', { format: 'date-time' }),
  valid_days_after_award: int('Days valid after it is won'),
  description: str('Description'), product_name: str('Product name'), product_category: str('Product category'),
  redeem_url: str('Partner website to redeem on'), is_active: bool('Active'),
};
const CouponMultipart = obj({ ...CouponFields, product_image: str('Product image (≤2 MB)', { format: 'binary' }), remove_product_image: bool('Remove the current image (edit only)') });
const KIND_LABEL = { streaks: 'streak-milestone', levels: 'level-up', birthday: 'birthday', special: 'special (quest)' };
for (const kind of Object.keys(KIND_LABEL)) {
  const base = `/admin/rewards/${kind}`;
  const label = KIND_LABEL[kind] || kind;
  const tag = 'Admin: rewards';
  route('get', base, { tag, access: 'admin', summary: `List ${label} rewards`, description: 'Each with its allocation figures.' });
  route('post', base, {
    tag, access: 'admin', summary: `Create a ${label} reward`,
    description: kind === 'birthday' ? 'No body: there is at most one birthday reward.' : kind === 'special' ? '`description` is the reward\'s name.' : `\`value\` is the ${kind === 'streaks' ? 'streak length in days' : 'level number'}.`,
    body: obj({ value: int('Trigger value'), description: str('Description / name'), activated_at: str('Only completions from then count (default now)', { format: 'date-time' }) }),
    bodyOptional: true, status: 201, errors: [400, 409],
  });
  route('patch', `${base}/{id}`, {
    tag, access: 'admin', summary: `Edit a ${label} reward`,
    description: 'Switch it off to stop new cards.',
    body: obj({ is_active: bool('Active'), activated_at: str('Activated at', { format: 'date-time' }), description: str('Description / name'), value: int('Trigger value') }),
    errors: [400, 404, 409],
  });
  route('delete', `${base}/{id}`, { tag, access: 'admin', summary: `Delete a ${label} reward`, description: 'Only while it has never given anyone a card. Deletes its coupons too.', errors: [404, 409] });
  route('post', `${base}/{id}/coupons`, {
    tag, access: 'admin', summary: `Add a coupon to a ${label} reward`,
    body: obj(CouponFields, ['title', 'coupon_code', 'discount_type', 'discount_value', 'chance_percent']), multipart: CouponMultipart,
    status: 201, errors: [400, 404],
  });
  route('get', `${base}/{id}/history`, { tag, access: 'admin', summary: `Configuration history of a ${label} reward`, data: obj({ history: arr({ type: 'object' }) }), errors: [404] });
  route('put', `${base}/{id}/chances`, {
    tag, access: 'admin', summary: `Set coupon chances for a ${label} reward`,
    description: 'Every active coupon\'s chance at once, adding up to at most 100.',
    body: obj({ chances: arr(obj({ id: id('Coupon ID'), chance_percent: num('Chance, 0–100') }, ['id', 'chance_percent'])) }, ['chances']),
    errors: [400, 404],
  });
}
route('patch', '/admin/rewards/coupons/{id}', { tag: 'Admin: rewards', access: 'admin', summary: 'Edit a coupon', body: obj(CouponFields), multipart: CouponMultipart, errors: [400, 404] });
route('delete', '/admin/rewards/coupons/{id}', { tag: 'Admin: rewards', access: 'admin', summary: 'Delete a coupon', description: 'Deactivates it instead if it has already been won.', errors: [404] });

// ── Admin: notifications ───────────────────────────────────
const BroadcastFields = {
  title: str('Title', { maxLength: 65 }), body: str('Message', { maxLength: 240 }),
  url: str('App screen to open, e.g. /rewards'),
  audience: enm(['all', 'inactive'], 'Who receives it'),
  inactive_days: int('Days inactive (audience = inactive)', { minimum: 1, maximum: 365 }),
};
const ScheduleBody = obj({
  ...BroadcastFields,
  send_date: date('Send date'), send_time: str('Send time, HH:MM', { pattern: '^\\d{2}:\\d{2}$' }),
  recurrence: enm(['NONE', 'DAILY', 'WEEKLY', 'MONTHLY'], 'Repeat'),
});
route('post', '/admin/notifications/broadcast', {
  tag: 'Admin: notifications', access: 'admin', summary: 'Send a push and inbox message now',
  description: 'Users who turned off announcements are excluded. `dry_run: true` returns recipient counts without sending.',
  body: obj({ ...BroadcastFields, dry_run: bool('Count recipients only') }, ['title', 'body', 'audience']),
  errors: [400],
});
route('get', '/admin/notifications/broadcasts', {
  tag: 'Admin: notifications', access: 'admin', summary: 'Past broadcasts with delivery and read counts',
  query: { page: int('Page'), limit: int('Page size') },
});
route('get', '/admin/notifications/schedules', {
  tag: 'Admin: notifications', access: 'admin', summary: 'Scheduled broadcasts',
  query: { scope: enm(['active', 'all'], 'Which schedules'), page: int('Page'), limit: int('Page size') },
});
route('post', '/admin/notifications/schedules', {
  tag: 'Admin: notifications', access: 'admin', summary: 'Schedule a broadcast',
  body: { ...ScheduleBody, required: ['title', 'body', 'audience', 'send_date', 'send_time', 'recurrence'] }, status: 201, errors: [400],
});
route('patch', '/admin/notifications/schedules/{id}', { tag: 'Admin: notifications', access: 'admin', summary: 'Edit a scheduled broadcast', body: ScheduleBody, errors: [400, 404] });
for (const action of ['pause', 'resume', 'cancel']) {
  route('post', `/admin/notifications/schedules/{id}/${action}`, {
    tag: 'Admin: notifications', access: 'admin', summary: `${action[0].toUpperCase()}${action.slice(1)} a scheduled broadcast`, errors: [404, 409],
  });
}

// ── Admin: feedback ────────────────────────────────────────
route('patch', '/admin/feedback/{id}/status', {
  tag: 'Admin: feedback', access: 'admin', summary: 'Update a feedback item\'s status',
  description: 'If the user allowed follow-up, they get a notification.',
  body: obj({ status: enm(['received', 'in_review', 'resolved'], 'New status') }, ['status']), errors: [400, 404],
});

// ── Document ───────────────────────────────────────────────
const errorResponse = (description) => ({
  description,
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
});

export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'HunterX API',
    version: '1.0.0',
    description: [
      'The server API used by the HunterX mobile app, admin panel and website.',
      '',
      '**Sign in:** call `POST /auth/login`, copy `data.access_token`, then press **Authorize** and paste it. Admin endpoints need an ADMIN account.',
      '',
      'Every response uses the envelope `{ success, message, data }`. Errors add `error: { code }` when there is a machine-readable code. IDs are sent and returned as strings. Most endpoints also accept camelCase field names.',
      '',
      'Rate limits apply per client; over the limit returns 429.',
    ].join('\n'),
  },
  servers: [
    { url: '/api', description: 'This server' },
    { url: 'https://api-uat.hunterx.co.in/api', description: 'UAT' },
    { url: 'https://api.hunterx.co.in/api', description: 'Production' },
  ],
  tags: [
    'Health', 'Auth', 'Users', 'Avatars', 'Quests', 'Rewards', 'Leaderboard', 'Friends', 'Notifications', 'Media',
    'Feedback', 'Public', 'Account deletion', 'Admin: dashboard', 'Admin: users', 'Admin: quests', 'Admin: rewards',
    'Admin: notifications', 'Admin: feedback',
  ].map((name) => ({ name })),
  paths,
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Access token from POST /auth/login (or /auth/refresh)' },
    },
    parameters: {
      Timezone: {
        name: 'X-Timezone', in: 'header', required: false, schema: { type: 'string', example: 'Asia/Kolkata' },
        description: 'The phone\'s IANA time zone. Sent by the app on every request; it decides the user\'s "day" for quests and streaks.',
      },
    },
    schemas: {
      Envelope: obj({ success: bool('True on success'), message: str('Human-readable message'), data: { nullable: true, description: 'The result' } }, ['success', 'message']),
      Error: obj({
        success: bool('Always false', { example: false }), message: str('Show this to the user'), data: { nullable: true, example: null },
        error: obj({ code: str('Machine-readable code, e.g. LOGIN_LOCKED'), message: str('Message') }),
      }, ['success', 'message']),
      User: { type: 'object', additionalProperties: true, description: 'The signed-in user: profile, progression (XP, level, rank, streak, lives) and settings flags. Same shape as GET /auth/me.' },
    },
    responses: {
      BadRequest: errorResponse('Invalid input; the message says which field'),
      Unauthorized: errorResponse('Missing, invalid or expired access token'),
      Forbidden: errorResponse('Not allowed: banned (ACCOUNT_SUSPENDED), admin only, or the account is waiting to be deleted'),
      NotFound: errorResponse('Not found'),
      Conflict: errorResponse('Conflict, e.g. ACCOUNT_EXISTS, TASK_IN_REVIEW, REWARD_USED, TASK_IN_USE'),
      Unprocessable: errorResponse('Valid request that cannot be done, e.g. NO_COUPON_AVAILABLE'),
      TooManyRequests: errorResponse('Rate limit reached, or a cooldown such as OTP_COOLDOWN or LOGIN_LOCKED'),
    },
  },
};
