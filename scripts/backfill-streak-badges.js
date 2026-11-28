// scripts/backfill-streak-badges.js
//
// One-off backfill for the streak badges added on 2026-11-28 (17 badges,
// up from 7: Habit Forged at 21 days, Night Vigil at 45, Blade Unbroken at
// 75, and so on — see STREAK_MILESTONE_BADGES in rewardService.js).
// Badges are only awarded on the day a streak reaches a milestone, so
// anyone whose streak was already past a new milestone would never get it,
// and the app would show it locked between badges they hold. This grants
// every streak badge a hunter's longest_streak has reached and they're
// missing.
//
// Granted badges are marked seen, so the app doesn't queue a crack-the-seal
// popup for each one; no notifications are sent. Badge rows missing from
// the badges table are created (same as rewardService does on a grant).
//
// Safe to re-run: user_badges is unique per (user, badge) and existing rows
// are skipped.
//
// Usage: node scripts/backfill-streak-badges.js           (dry run, prints counts)
//        node scripts/backfill-streak-badges.js --apply   (writes)

import 'dotenv/config'; // standalone script — src/index.js normally does this
import prisma from '../src/config/prisma.js';
import { STREAK_MILESTONE_BADGES } from '../src/services/rewardService.js';

const APPLY = process.argv.includes('--apply');

async function main() {
  const milestones = Object.entries(STREAK_MILESTONE_BADGES)
    .map(([days, b]) => ({ days: Number(days), ...b }))
    .sort((a, b) => a.days - b.days);

  // Badge rows, by name; missing ones are created only when applying.
  const badgeIds = new Map();
  for (const m of milestones) {
    let badge = await prisma.badges.findUnique({ where: { name: m.name } });
    if (!badge && APPLY) {
      badge = await prisma.badges.create({ data: { name: m.name, description: m.description, badge_type: 'STREAK' } });
    }
    if (badge) badgeIds.set(m.name, badge.id);
  }

  const hunters = await prisma.user_progression.findMany({
    where: { longest_streak: { gte: milestones[0].days } },
    select: { user_id: true, longest_streak: true },
  });

  let granted = 0;
  const perBadge = {};
  for (const { user_id, longest_streak } of hunters) {
    const owned = new Set(
      (await prisma.user_badges.findMany({ where: { user_id }, select: { badges: { select: { name: true } } } })).map(
        (r) => r.badges.name
      )
    );
    const missing = milestones.filter((m) => m.days <= longest_streak && !owned.has(m.name));
    for (const m of missing) {
      perBadge[m.name] = (perBadge[m.name] ?? 0) + 1;
      granted++;
      if (!APPLY) continue;
      const now = new Date();
      await prisma.user_badges.upsert({
        where: { user_id_badge_id: { user_id, badge_id: badgeIds.get(m.name) } },
        create: { user_id, badge_id: badgeIds.get(m.name), earned_at: now, seen_at: now },
        update: {},
      });
    }
  }

  console.log(`${APPLY ? 'Granted' : 'Would grant'} ${granted} badge(s) across ${hunters.length} hunter(s) with a 7+ day longest streak.`);
  for (const m of milestones) if (perBadge[m.name]) console.log(`  ${m.days}d ${m.name}: ${perBadge[m.name]}`);
  if (!APPLY) console.log('Dry run. Re-run with --apply to write.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  // rewardService pulls in services that keep connections open, so exit
  // explicitly once the database work is done.
  .finally(async () => {
    await prisma.$disconnect();
    process.exit();
  });
