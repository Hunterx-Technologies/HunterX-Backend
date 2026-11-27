-- Percentage-based, immediate reward allocation (rewardService.js#allocateTriggerCard).
--
-- * reward_triggers.activated_at — a reward (campaign) only considers
--   completions at or after this moment. NULL = not activated yet.
-- * reward_coupons.chance_percent — the share of eligible hunters this
--   coupon targets (0–100, a reward's active coupons add up to at most
--   100; the rest is "unallocated"). Replaces the relative weight, which
--   is kept but no longer read.
-- * reward_allocations — one row per eligible completion of a reward,
--   whether or not it got a coupon. It is the eligible population, the
--   per-coupon assignment count, and the guarantee that a hunter is
--   considered once per reward (UNIQUE user/trigger/period).
-- * reward_config_audit — every admin change to a reward's configuration.
--
-- Nothing existing is deleted or rewritten: user_rewards, coupons and
-- their awarded_count are untouched.

ALTER TABLE "reward_triggers" ADD COLUMN "activated_at" TIMESTAMP(6);
ALTER TABLE "reward_coupons"  ADD COLUMN "chance_percent" DECIMAL(5,2) NOT NULL DEFAULT 0;
ALTER TABLE "reward_coupons"  ADD CONSTRAINT "ck_reward_coupons_chance" CHECK ("chance_percent" >= 0 AND "chance_percent" <= 100);
ALTER TABLE "reward_coupons"  ADD CONSTRAINT "ck_reward_coupons_stock"  CHECK ("total_quantity" IS NULL OR "total_quantity" >= "awarded_count") NOT VALID;
-- NOT VALID: enforced on every write from now on, without failing the
-- deploy over a legacy row (the app has always kept this true).

-- Existing rewards keep running from the moment this ships: completions
-- before it are never considered (no retroactive allocation).
UPDATE "reward_triggers" SET "activated_at" = CURRENT_TIMESTAMP;

-- Weights become percentages only where that is unambiguous: a reward
-- whose active coupons' weights add up to exactly 100 (what "Set chances"
-- enforced) already meant them as percentages. Every other reward's
-- coupons start at 0% — it hands out nothing until an admin sets chances.
UPDATE "reward_coupons" c SET "chance_percent" = c."weight"
WHERE c."is_active" = true
  AND c."trigger_id" IN (
    SELECT "trigger_id" FROM "reward_coupons"
    WHERE "is_active" = true
    GROUP BY "trigger_id"
    HAVING SUM("weight") = 100
  );

CREATE TYPE "reward_allocation_outcome" AS ENUM ('ASSIGNED', 'NO_ALLOCATION_AVAILABLE');

CREATE TABLE "reward_allocations" (
  "id"             BIGSERIAL PRIMARY KEY,
  "trigger_id"     BIGINT NOT NULL REFERENCES "reward_triggers"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  "user_id"        BIGINT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION,
  "period"         INTEGER NOT NULL DEFAULT 0,
  "completed_at"   TIMESTAMP(6) NOT NULL,
  "outcome"        "reward_allocation_outcome" NOT NULL,
  "coupon_id"      BIGINT REFERENCES "reward_coupons"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  "user_reward_id" BIGINT UNIQUE REFERENCES "user_rewards"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
  "created_at"     TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ck_reward_allocations_coupon" CHECK (("outcome" = 'ASSIGNED') = ("coupon_id" IS NOT NULL))
);
CREATE UNIQUE INDEX "uq_reward_allocations_user_trigger" ON "reward_allocations"("user_id", "trigger_id", "period");
CREATE INDEX "idx_reward_allocations_trigger_completed" ON "reward_allocations"("trigger_id", "completed_at");
CREATE INDEX "idx_reward_allocations_coupon" ON "reward_allocations"("coupon_id") WHERE "coupon_id" IS NOT NULL;

CREATE TABLE "reward_config_audit" (
  "id"         BIGSERIAL PRIMARY KEY,
  "trigger_id" BIGINT REFERENCES "reward_triggers"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
  "coupon_id"  BIGINT REFERENCES "reward_coupons"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
  "admin_id"   BIGINT REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
  "action"     VARCHAR(40) NOT NULL,
  "before"     JSONB,
  "after"      JSONB,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "idx_reward_config_audit_trigger" ON "reward_config_audit"("trigger_id", "created_at");
