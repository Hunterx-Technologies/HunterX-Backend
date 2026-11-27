// src/utils/hunterName.js — The rule for a hunter name (users.name) the
// hunter types: English letters only, A–Z and a–z — no digits, spaces,
// underscores or other characters. Input is never cleaned up to fit: a
// name that breaks the rule is rejected with HUNTER_NAME_ERROR, so what is
// saved is exactly what the hunter typed (trimmed).
//
// Checked where a hunter sets their name: email sign-up (body.name and
// onboarding Q1), Google / Apple sign-up and completing onboarding
// (onboarding Q1), and profile edits. A profile save that sends back the
// name the account already has is accepted, so existing accounts whose
// names predate the rule keep them and are never renamed. The app applies
// the same rule (HunterX-Mobile utils/textInput.ts#hunterNameError).

export const HUNTER_NAME_MAX = 24;
export const HUNTER_NAME_RE = /^[A-Za-z]+$/;
export const HUNTER_NAME_RULE = 'Username can contain letters only. Numbers, spaces and special characters are not allowed.';
export const HUNTER_NAME_ERROR = 'Please use letters only for your username.';

// null when `raw` is a valid hunter name, else the message to show.
export function hunterNameError(raw) {
  const name = String(raw ?? '').trim();
  if (!name) return 'Enter a username.';
  if (!HUNTER_NAME_RE.test(name)) return HUNTER_NAME_ERROR;
  if (name.length > HUNTER_NAME_MAX) return `Username can be at most ${HUNTER_NAME_MAX} letters.`;
  return null;
}

// The onboarding answers' hunter name (question 1), if there is one.
export function onboardingNameError(onboarding) {
  const q1 = Array.isArray(onboarding) ? onboarding.find((a) => Number(a?.questionId) === 1) : null;
  return q1 ? hunterNameError(q1.answer) : null;
}
