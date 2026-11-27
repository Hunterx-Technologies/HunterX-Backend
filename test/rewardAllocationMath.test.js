// The arithmetic behind immediate, percentage-based reward allocation
// (rewardService.js): cumulative targets (total rounded to nearest, split by
// largest remainder), quota, stock and status per coupon, and the
// quota-weighted pick. No database — see rewardAllocation.db.test.js for
// the transactional behaviour.
import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.REDIS_URL;

const { allocationTargets, couponAllocationStates, pickWeightedByQuota } = await import('../src/services/rewardService.js');

const coupon = (id, chance, extra = {}) => ({
  id, is_active: true, chance_percent: chance, total_quantity: null, awarded_count: 0, valid_from: null, valid_until: null, ...extra,
});
const coupons = (...chances) => chances.map((c, i) => coupon(i + 1, c));
const byOrder = (_c, index) => index; // deterministic tie-break
const targetsOf = (population, list, assigned = new Map()) => [...allocationTargets(population, list, assigned, byOrder).values()];
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

// Runs `hunters` completions through the same steps allocateTriggerCard
// takes (targets → AVAILABLE coupons → quota-weighted pick → claim a unit
// of stock), one hunter at a time. Returns each hunter's coupon id (or
// null) and the per-coupon counts.
function simulate(list, hunters, { random = Math.random, onHunter } = {}) {
  const assigned = new Map();
  const got = [];
  for (let population = 1; population <= hunters; population++) {
    const states = couponAllocationStates(list, population, assigned, new Date(), () => Math.floor(random() * 0xffffffff));
    const candidates = list.map((c, i) => ({ coupon: c, ...states[i] })).filter((s) => s.status === 'AVAILABLE');
    const chosen = pickWeightedByQuota(candidates, (n) => Math.floor(random() * n));
    if (chosen) {
      assigned.set(chosen.coupon.id, (assigned.get(chosen.coupon.id) ?? 0) + 1);
      chosen.coupon.awarded_count += 1;
    }
    got.push(chosen ? chosen.coupon.id : null);
    onHunter?.(population, assigned);
  }
  return { got, assigned };
}

// A seeded RNG, so a failure can be reproduced.
function seeded(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

// ── Targets ────────────────────────────────────────────────────

test('at 100% the targets add up to every eligible hunter, from the first one on', () => {
  for (const chances of [[20, 20, 20, 20, 20], [50, 50], [33.33, 33.33, 33.34], [25, 25, 25, 25], [99.99, 0.01], [100], [12.5, 37.5, 50]]) {
    for (let population = 0; population <= 2000; population++) {
      assert.equal(sum(targetsOf(population, coupons(...chances))), population, `${chances} at ${population}`);
    }
  }
});

test('the regression: five 20% coupons and the first hunter — the old per-coupon floor gave every target 0', () => {
  const t = targetsOf(1, coupons(20, 20, 20, 20, 20));
  assert.equal(sum(t), 1);
  assert.deepEqual(t.sort(), [0, 0, 0, 0, 1]);
});

test('below 100%: the total is the exact share rounded to the nearest hunter, and never more than the population', () => {
  const list = coupons(25, 30, 20, 10); // 85%
  for (let population = 0; population <= 2000; population++) {
    const total = sum(targetsOf(population, list));
    assert.equal(total, Math.floor((population * 8500 + 5000) / 10_000), `population ${population}`);
    assert.ok(total <= population);
  }
  assert.deepEqual(targetsOf(1000, list), [250, 300, 200, 100], 'the brief: 1,000 eligible hunters');
});

test('every target is its exact share rounded down or up (largest remainder), never further off', () => {
  for (const chances of [[20, 20, 20, 20, 20], [33.33, 33.33, 33.34], [25, 30, 20, 10], [0.29, 17.5, 41.21], [1]]) {
    const list = coupons(...chances);
    for (let population = 0; population <= 1500; population++) {
      targetsOf(population, list).forEach((target, i) => {
        const exact = (population * Math.round(chances[i] * 100)) / 10_000;
        assert.ok(target === Math.floor(exact) || target === Math.ceil(exact), `${chances[i]}% of ${population}: ${target} vs ${exact}`);
      });
    }
  }
});

test('one 1% coupon: its first target is at the 50th hunter (0.5 rounds up), then every 100', () => {
  const list = coupons(1);
  const firstAt = (target) => { let p = 0; while (targetsOf(p, list)[0] < target) p++; return p; };
  assert.deepEqual([1, 2, 3, 10].map(firstAt), [50, 150, 250, 950]);
  assert.equal(targetsOf(49, list)[0], 0);
});

test('33.33 / 33.33 / 33.34: the larger share takes the first leftover hunter; level shares are split by tie-break', () => {
  const list = coupons(33.33, 33.33, 33.34);
  assert.deepEqual(targetsOf(1, list), [0, 0, 1]);
  assert.deepEqual(targetsOf(3, list), [1, 1, 1]);
  assert.deepEqual(targetsOf(10_000, list), [3333, 3333, 3334]);
});

test('ties go first to the coupon already assigned more, so the targets agree with what has happened', () => {
  const list = coupons(20, 20, 20, 20, 20);
  // Hunter 1 got coupon 4: at P=1 the one leftover hunter is coupon 4's.
  assert.deepEqual(targetsOf(1, list, new Map([[4, 1]])), [0, 0, 0, 1, 0]);
  // P=2: coupon 4 keeps its hunter, the second leftover goes to another.
  const t = targetsOf(2, list, new Map([[4, 1]]));
  assert.equal(t[3], 1);
  assert.equal(sum(t), 2);
});

test('switched-off and 0% coupons take no share; out-of-stock and out-of-date ones keep theirs', () => {
  const now = new Date('2026-11-21T12:00:00Z');
  const list = [
    coupon(1, 50, { is_active: false }),
    coupon(2, 0),
    coupon(3, 20, { total_quantity: 1, awarded_count: 1 }),
    coupon(4, 20, { valid_until: now }),
    coupon(5, 60),
  ];
  assert.deepEqual(targetsOf(100, list), [0, 0, 20, 20, 60]);
});

test('Prisma Decimal-like and string percentages are read exactly (no float drift)', () => {
  assert.deepEqual(targetsOf(10_000, [coupon(1, '0.29')]), [29]);
  assert.deepEqual(targetsOf(100, [coupon(1, { toString: () => '33.33', valueOf: () => 33.33 })]), [33]);
});

// ── The allocation, hunter by hunter ───────────────────────────

test('five coupons at 20%: the first five hunters each get exactly one, all five different', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const { got } = simulate(coupons(20, 20, 20, 20, 20), 5, { random: seeded(seed) });
    assert.ok(got.every((id) => id !== null), `seed ${seed}: ${got}`);
    assert.equal(new Set(got).size, 5, `seed ${seed}: ${got}`);
  }
});

test('five coupons at 20%: which coupon the first hunter gets is random, not always the same one', () => {
  const first = new Map();
  for (let seed = 1; seed <= 500; seed++) {
    const [id] = simulate(coupons(20, 20, 20, 20, 20), 1, { random: seeded(seed) }).got;
    first.set(id, (first.get(id) ?? 0) + 1);
  }
  assert.equal(first.size, 5);
  for (const n of first.values()) assert.ok(n > 50, `first-hunter spread ${[...first.values()]}`);
});

test('two coupons at 50%: the first two hunters each get one, one of each', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const { got } = simulate(coupons(50, 50), 2, { random: seeded(seed) });
    assert.ok(got.every((id) => id !== null));
    assert.equal(new Set(got).size, 2);
  }
});

test('33.33 / 33.33 / 33.34: every hunter gets one; each coupon stays within one hunter of its share', () => {
  const chances = [33.33, 33.33, 33.34];
  const { got, assigned } = simulate(coupons(...chances), 3000, {
    random: seeded(7),
    onHunter: (population, counts) => chances.forEach((c, i) => {
      assert.ok(Math.abs((counts.get(i + 1) ?? 0) - (population * c) / 100) < 1, `P ${population}`);
    }),
  });
  assert.ok(got.every((id) => id !== null));
  assert.deepEqual([1, 2, 3].map((id) => assigned.get(id)), [1000, 1000, 1000]);
});

test('at 100% every hunter gets exactly one coupon, for any split, and each coupon tracks its share', () => {
  for (const chances of [[20, 20, 20, 20, 20], [50, 50], [70, 30], [12.5, 37.5, 50], [99.99, 0.01], [10, 10, 10, 10, 10, 10, 10, 10, 10, 10]]) {
    const { got } = simulate(coupons(...chances), 1000, {
      random: seeded(chances.length),
      onHunter: (population, counts) => chances.forEach((c, i) => {
        assert.ok(Math.abs((counts.get(i + 1) ?? 0) - (population * c) / 100) < 1, `${chances} at ${population}`);
      }),
    });
    assert.equal(got.filter((id) => id === null).length, 0, `${chances}`);
  }
});

test('one 1% coupon: hunters 50, 150, 250 … get it, nobody else', () => {
  const { got } = simulate(coupons(1), 1000, { random: seeded(3) });
  const winners = got.flatMap((id, i) => (id ? [i + 1] : []));
  assert.deepEqual(winners, [50, 150, 250, 350, 450, 550, 650, 750, 850, 950]);
});

test('below 100%: the unallocated share stays unallocated, and each coupon lands on its exact share', () => {
  const { got, assigned } = simulate(coupons(25, 30, 20, 10), 1000, { random: seeded(11) });
  assert.equal(got.filter((id) => id === null).length, 150);
  assert.deepEqual([1, 2, 3, 4].map((id) => assigned.get(id)), [250, 300, 200, 100]);
});

test('limited stock: never more than the quantity, and its share is not handed to the other coupons', () => {
  const list = coupons(20, 20, 20, 20, 20);
  list[4].total_quantity = 2;
  const { got, assigned } = simulate(list, 20, { random: seeded(5) });
  assert.equal(assigned.get(5), 2);
  assert.deepEqual([1, 2, 3, 4].map((id) => assigned.get(id)), [4, 4, 4, 4], 'the others stay at their 20%');
  assert.equal(got.filter((id) => id === null).length, 2, "coupon 5's missing 2 go to nobody");
});

// ── States ─────────────────────────────────────────────────────

const statesOf = (list, population, assigned = new Map(), now = new Date()) => couponAllocationStates(list, population, assigned, now, byOrder);

test('state: nobody eligible yet → WAITING_FOR_HUNTERS, not QUOTA_REACHED', () => {
  for (const s of statesOf(coupons(20, 20, 20, 20, 20), 0)) {
    assert.deepEqual(s, { target: 0, assigned: 0, remaining_quota: 0, available_stock: null, status: 'WAITING_FOR_HUNTERS' });
  }
});

test('state: a target of 0 with hunters eligible is PENDING_ALLOCATION; at its share it is QUOTA_REACHED', () => {
  // One hunter, who got coupon 1.
  const states = statesOf(coupons(20, 20, 20, 20, 20), 1, new Map([[1, 1]]));
  assert.equal(states[0].status, 'QUOTA_REACHED');
  assert.deepEqual(states.slice(1).map((s) => [s.target, s.status]), [[0, 'PENDING_ALLOCATION'], [0, 'PENDING_ALLOCATION'], [0, 'PENDING_ALLOCATION'], [0, 'PENDING_ALLOCATION']]);
  // A 1% coupon with 10 hunters and none assigned: still pending, not reached.
  assert.equal(statesOf(coupons(1), 10)[0].status, 'PENDING_ALLOCATION');
});

test('state: owed now (target above assigned) and assignable → AVAILABLE, with the remaining quota', () => {
  assert.deepEqual(statesOf(coupons(25), 100, new Map([[1, 10]]))[0], {
    target: 25, assigned: 10, remaining_quota: 15, available_stock: null, status: 'AVAILABLE',
  });
  // Over target after an admin lowered the chance: quota is 0, never negative.
  const over = statesOf(coupons(5), 100, new Map([[1, 25]]))[0];
  assert.equal(over.remaining_quota, 0);
  assert.equal(over.status, 'QUOTA_REACHED');
});

test('state: limited stock caps it; the unmet target is kept, not handed to others', () => {
  const s = statesOf([coupon(1, 25, { total_quantity: 100, awarded_count: 100 })], 1000, new Map([[1, 100]]))[0];
  assert.equal(s.target, 250);
  assert.equal(s.remaining_quota, 150);
  assert.equal(s.available_stock, 0);
  assert.equal(s.status, 'OUT_OF_STOCK');
  // Restocked: available again while its target still has room.
  assert.equal(statesOf([coupon(1, 25, { total_quantity: 150, awarded_count: 100 })], 1000, new Map([[1, 100]]))[0].status, 'AVAILABLE');
});

test('state: inactive, 0%, not started and ended coupons are never available', () => {
  const now = new Date('2026-11-21T12:00:00Z');
  const one = (extra) => statesOf([coupon(1, 25, extra)], 100, new Map(), now)[0].status;
  assert.equal(one({ is_active: false }), 'INACTIVE');
  assert.equal(one({ chance_percent: 0 }), 'NO_CHANCE');
  assert.equal(one({ valid_from: new Date('2026-11-22T00:00:00Z') }), 'NOT_STARTED');
  assert.equal(one({ valid_until: now }), 'ENDED');
});

// ── The pick ───────────────────────────────────────────────────

test('pick: weighted by remaining quota, never a coupon without quota', () => {
  const states = [
    { id: 'a', remaining_quota: 1 },
    { id: 'b', remaining_quota: 0 },
    { id: 'c', remaining_quota: 3 },
  ];
  const pickWith = (roll) => pickWeightedByQuota(states, (n) => { assert.equal(n, 4); return roll; }).id;
  assert.deepEqual([0, 1, 2, 3].map(pickWith), ['a', 'c', 'c', 'c']);
  assert.equal(pickWeightedByQuota([{ remaining_quota: 0 }]), null);
  assert.equal(pickWeightedByQuota([]), null);
});

test('pick: the real RNG lands in proportion to remaining quota', () => {
  const states = [{ id: 'a', remaining_quota: 1 }, { id: 'b', remaining_quota: 3 }];
  let b = 0;
  for (let i = 0; i < 4000; i++) if (pickWeightedByQuota(states).id === 'b') b++;
  assert.ok(b > 2800 && b < 3200, `b picked ${b}/4000`);
});
