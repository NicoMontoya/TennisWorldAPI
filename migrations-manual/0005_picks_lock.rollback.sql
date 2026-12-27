-- 0005_picks_lock.rollback.sql (manual; keep OUTSIDE migrations/, because
-- wrangler applies every .sql file in migrations/ in name order).
-- Roll the Worker back to the previous build first.
-- If 0003 or this migration was never applied, DROP TABLE IF EXISTS does
-- nothing and ALTER TABLE picks DROP COLUMN fails with "no such table: picks"
-- or "no such column"; nothing else changes.
DROP TRIGGER IF EXISTS pick_matches_swap_permanent;
DROP TRIGGER IF EXISTS pick_matches_locked_at_permanent;
DROP TABLE IF EXISTS pick_matches;
ALTER TABLE picks DROP COLUMN count_eligible;
ALTER TABLE picks DROP COLUMN under_match_lock;
ALTER TABLE picks DROP COLUMN picked_at;
ALTER TABLE picks DROP COLUMN pick_player_hi;
ALTER TABLE picks DROP COLUMN pick_player_lo;
ALTER TABLE picks DROP COLUMN pick_tour;
