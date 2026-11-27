// The hunter name rule (utils/hunterName.js): English letters only, never
// cleaned up to fit — and profile edits that keep an existing pre-rule name.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.REDIS_URL;

const { hunterNameError, onboardingNameError, HUNTER_NAME_ERROR } = await import('../src/utils/hunterName.js');

test('letters only: A–Z and a–z are accepted as typed', () => {
  for (const name of ['Shadow', 'hunter', 'ABC', 'a', 'Abcdefghijklmnopqrstuvwx']) assert.equal(hunterNameError(name), null, name);
  assert.equal(hunterNameError('  Shadow  '), null, 'surrounding spaces are trimmed, not an error');
});

test('digits, spaces, underscores, symbols, other scripts and emoji are rejected — never stripped', () => {
  for (const name of ['hxtest01', 'hx_test', 'John Smith', 'hunter!', 'O\'Neil', 'Zoë', 'தமிழ்', 'hunter😀', 'a-b', '123']) {
    assert.equal(hunterNameError(name), HUNTER_NAME_ERROR, name);
  }
});

test('empty and too-long names are rejected', () => {
  assert.match(hunterNameError(''), /Enter a username/);
  assert.match(hunterNameError('   '), /Enter a username/);
  assert.match(hunterNameError('a'.repeat(25)), /at most 24/);
});

test('onboarding: the name is question 1; other answers are not checked here', () => {
  assert.equal(onboardingNameError([{ questionId: 1, answer: 'Shadow' }, { questionId: 2, answer: 'male' }]), null);
  assert.equal(onboardingNameError([{ questionId: '1', answer: 'hx_01' }]), HUNTER_NAME_ERROR);
  assert.equal(onboardingNameError([{ questionId: 2, answer: 'male' }]), null);
  assert.equal(onboardingNameError(undefined), null);
});

const url = process.env.TEST_DATABASE_URL;
const dbName = url ? new URL(url).pathname.slice(1) : '';
const skip = !url ? 'TEST_DATABASE_URL not set' : !/test/i.test(dbName) ? `refusing "${dbName}" (name must contain "test")` : false;

describe('profile name edits (Postgres)', { skip }, () => {
  let prisma, pool, redis, auth;
  before(async () => {
    process.env.DATABASE_URL = url;
    process.env.REDIS_URL = 'redis://127.0.0.1:1';
    ({ default: prisma, pool } = await import('../src/config/prisma.js'));
    ({ default: redis } = await import('../src/config/redis.js'));
    auth = await import('../src/services/authService.js');
  });
  beforeEach(async () => {
    await prisma.$executeRawUnsafe('TRUNCATE users RESTART IDENTITY CASCADE');
    // An account from before the rule, with a digit and a space in its name.
    await prisma.users.create({ data: { id: 1n, hunter_id: 'HX00001', name: 'Old Hunter 7', referral_code: 'R00001', onboarding_done: true, role: 'USER' } });
    await prisma.user_progression.create({ data: { user_id: 1n } });
  });
  after(async () => {
    redis?.disconnect();
    await prisma?.$disconnect();
    await pool?.end();
  });

  const nameOf = async () => (await prisma.users.findUnique({ where: { id: 1n } })).name;

  test('a new name must be letters only; nothing is saved when it is not', async () => {
    await assert.rejects(auth.updateUserProfile(1n, { name: 'hx_test01' }), /INVALID_NAME_CHARS/);
    await assert.rejects(auth.updateUserProfile(1n, { name: 'New Name' }), /INVALID_NAME_CHARS/);
    assert.equal(await nameOf(), 'Old Hunter 7', 'not renamed, not cleaned up');
    await auth.updateUserProfile(1n, { name: 'Shadow' });
    assert.equal(await nameOf(), 'Shadow');
  });

  test('an existing pre-rule name is kept when the profile is saved with it unchanged', async () => {
    await auth.updateUserProfile(1n, { name: 'Old Hunter 7', gender: 'male' });
    assert.equal(await nameOf(), 'Old Hunter 7');
  });
});
