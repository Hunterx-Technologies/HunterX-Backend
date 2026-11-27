// src/utils/region.js — Region-limited tasks.
//
// tasks.regions lists the ISO 3166-1 alpha-2 countries a task is for
// (e.g. ['IN']); empty = worldwide. The admin panel lets admins pick whole
// continents or single countries, but always saves the country codes, so
// "Asia" is stored as every Asian country.
//
// A hunter's country is the one their phone's time zone belongs to
// (user_settings.timezone, kept current by the X-Timezone header on every
// request — see utils/userClock.js). That works for every existing user
// without an app update, follows them when they travel, and is a fair
// stand-in for where they actually are. A zone with no country (UTC,
// Etc/GMT+5…) gives null: such a hunter only gets worldwide tasks.

import { COUNTRY_CODES, ZONE_COUNTRY } from '../config/countries.js';
import { getUserTimezone } from './userClock.js';

export function countryForTimeZone(tz) {
  return (typeof tz === 'string' && ZONE_COUNTRY[tz]) || null;
}

// Can a hunter in `country` (null = unknown) get `task`?
export function isTaskAvailableIn(task, country) {
  const regions = task?.regions;
  if (!Array.isArray(regions) || regions.length === 0) return true;
  return Boolean(country) && regions.includes(country);
}

// Request value -> sorted, de-duplicated upper-case codes. Accepts an
// array or (multipart) a comma-separated string; null, '' or 'worldwide'
// (what the admin panel's multipart form sends, since an empty multipart
// field means "unchanged") = worldwide.
// Throws INVALID_REGIONS on anything that isn't a known country code.
export function parseRegions(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'worldwide') return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  const codes = new Set();
  for (const value of list) {
    const code = String(value).trim().toUpperCase();
    if (!code) continue;
    if (!COUNTRY_CODES.has(code)) throw new Error('INVALID_REGIONS');
    codes.add(code);
  }
  return [...codes].sort();
}

// The hunter's country right now (their saved time zone's), or null.
export async function getUserCountry(userId) {
  return countryForTimeZone(await getUserTimezone(userId));
}
