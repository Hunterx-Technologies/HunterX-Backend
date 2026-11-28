// MEDIA_ROOT keeps UAT uploads apart from production in the shared
// Cloudinary account (config/mediaRoot.js). It's read once at import, so
// each case runs in its own process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const rootFor = (value) => execFileSync(process.execPath, [
  '--input-type=module', '-e',
  "const { MEDIA_ROOT } = await import('./src/config/mediaRoot.js'); process.stdout.write(MEDIA_ROOT);",
], { env: { ...process.env, CLOUDINARY_FOLDER: value ?? '' } }).toString();

test('production (unset) keeps the existing hunterx root', () => {
  assert.equal(rootFor(undefined), 'hunterx');
});

test('UAT gets its own root; stray slashes are trimmed', () => {
  assert.equal(rootFor('hunterx-uat'), 'hunterx-uat');
  assert.equal(rootFor('/hunterx-uat/'), 'hunterx-uat');
});

test('stray whitespace from the env var is trimmed (Cloudinary rejects it)', () => {
  assert.equal(rootFor('hunterx-uat '), 'hunterx-uat');
  assert.equal(rootFor(' hunterx-uat/\n'), 'hunterx-uat');
});
