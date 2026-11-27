// Region-limited tasks (utils/region.js): countries come from time zones,
// and an admin's region list is validated to ISO country codes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countryForTimeZone, isTaskAvailableIn, parseRegions } from '../src/utils/region.js';

test('a time zone maps to its country, old zone names included', () => {
  assert.equal(countryForTimeZone('Asia/Kolkata'), 'IN');
  assert.equal(countryForTimeZone('Asia/Calcutta'), 'IN');
  assert.equal(countryForTimeZone('Asia/Dubai'), 'AE');
  assert.equal(countryForTimeZone('America/New_York'), 'US');
  assert.equal(countryForTimeZone('US/Pacific'), 'US');
  assert.equal(countryForTimeZone('UTC'), null);
  assert.equal(countryForTimeZone(undefined), null);
});

test('worldwide tasks go to everyone; region-limited ones only to their countries', () => {
  assert.equal(isTaskAvailableIn({ regions: [] }, null), true);
  assert.equal(isTaskAvailableIn({}, 'US'), true);
  assert.equal(isTaskAvailableIn({ regions: ['IN', 'AE'] }, 'AE'), true);
  assert.equal(isTaskAvailableIn({ regions: ['IN'] }, 'US'), false);
  assert.equal(isTaskAvailableIn({ regions: ['IN'] }, null), false); // unknown country: worldwide only
});

test('regions are normalised and validated', () => {
  assert.deepEqual(parseRegions(['in', 'AE', 'IN']), ['AE', 'IN']);
  assert.deepEqual(parseRegions('in, ae'), ['AE', 'IN']); // multipart
  assert.deepEqual(parseRegions('worldwide'), []);
  assert.deepEqual(parseRegions(null), []);
  assert.deepEqual(parseRegions([]), []);
  assert.throws(() => parseRegions(['XX']), /INVALID_REGIONS/);
  assert.throws(() => parseRegions(['India']), /INVALID_REGIONS/);
});
