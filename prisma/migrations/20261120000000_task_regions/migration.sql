-- Region-limited tasks: the ISO 3166-1 alpha-2 countries a task is for.
-- Empty (the default, so every existing task) = worldwide. See
-- src/utils/region.js.
ALTER TABLE "tasks" ADD COLUMN "regions" VARCHAR(2)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(2)[];
