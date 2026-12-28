-- 0005_picks_lock.sql
-- Permanent match lock for Picks and the pair saved at pick time.
-- Additive only. Nico applies it; the Worker does not migrate itself.
--
-- Requires migrations 0001 and 0003 (picks). If 0003 is not applied, the
-- ALTER TABLE picks statements fail with "no such table: picks". D1 runs a
-- migration file as one transaction, so nothing from this file is kept and it
-- is not recorded as applied. Apply 0003 first, then this file.
--
-- Deploy order: apply this migration, then deploy the lock Worker. The Worker
-- that is live before it writes picks without the new columns; those rows get
-- the defaults below.
--
-- Timestamps are unix milliseconds on the server clock, as in 0003.

-- 1. One permanent lock per match, keyed by tour + match_key.
--    picks is keyed (member_id, match_key) without tour, so a member cannot
--    hold two picks with the same match_key on different tours.
--
--  lock_at     planned lock instant, early close included. Moves while open.
--  locked_at   the permanent lock. NULL = open. Never changes once set.
CREATE TABLE IF NOT EXISTS pick_matches (
    tour TEXT NOT NULL,
    match_key TEXT NOT NULL,
    lock_at INTEGER,
    lock_kind TEXT NOT NULL DEFAULT '' CHECK (lock_kind IN ('', 'start', 'slot', 'day_start', 'status', 'score', 'time', 'unknown')),
    locked_at INTEGER,
    lock_reason TEXT NOT NULL DEFAULT '' CHECK (lock_reason IN ('', 'time', 'status', 'score', 'off_board', 'backfill_locked', 'backfill_time', 'backfill_graded')),
    lock_pair_lo TEXT NOT NULL DEFAULT '',
    lock_pair_hi TEXT NOT NULL DEFAULT '',
    played_lo TEXT NOT NULL DEFAULT '',
    played_hi TEXT NOT NULL DEFAULT '',
    swap_seen_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (tour, match_key)
);

CREATE TRIGGER IF NOT EXISTS pick_matches_locked_at_permanent
BEFORE UPDATE OF locked_at ON pick_matches
WHEN OLD.locked_at IS NOT NULL AND (NEW.locked_at IS NULL OR NEW.locked_at <> OLD.locked_at)
BEGIN
    SELECT RAISE(ABORT, 'pick_matches.locked_at is permanent');
END;

CREATE TRIGGER IF NOT EXISTS pick_matches_swap_permanent
BEFORE UPDATE OF swap_seen_at ON pick_matches
WHEN OLD.swap_seen_at IS NOT NULL AND (NEW.swap_seen_at IS NULL OR NEW.swap_seen_at <> OLD.swap_seen_at)
BEGIN
    SELECT RAISE(ABORT, 'pick_matches.swap_seen_at is permanent');
END;

-- 2. picks columns.
--  pick_tour        tour of the match when the pick was saved.
--  pick_player_lo/hi unordered pair at pick time.
--  picked_at        server time of the latest accepted save of this pick.
--  under_match_lock 1 when saved by the lock Worker.
--  count_eligible   1 when counting may include this pick. Stays 0 here.
ALTER TABLE picks ADD COLUMN pick_tour TEXT NOT NULL DEFAULT '';
ALTER TABLE picks ADD COLUMN pick_player_lo TEXT NOT NULL DEFAULT '';
ALTER TABLE picks ADD COLUMN pick_player_hi TEXT NOT NULL DEFAULT '';
ALTER TABLE picks ADD COLUMN picked_at INTEGER;
ALTER TABLE picks ADD COLUMN under_match_lock INTEGER NOT NULL DEFAULT 0;
ALTER TABLE picks ADD COLUMN count_eligible INTEGER NOT NULL DEFAULT 0;

-- 3. Backfill. Safe on an empty picks table: every statement touches 0 rows.
UPDATE picks SET picked_at = updated_at WHERE picked_at IS NULL;
UPDATE picks SET pick_tour = tour WHERE pick_tour = '' AND tour <> '';

UPDATE picks
   SET pick_player_lo = MIN(player1_key, player2_key),
       pick_player_hi = MAX(player1_key, player2_key)
 WHERE pick_player_lo = '' AND player1_key <> '' AND player2_key <> '';

UPDATE picks
   SET (pick_player_lo, pick_player_hi) = (
           SELECT MIN(CAST(json_extract(f.payload, '$.player1Key') AS TEXT), CAST(json_extract(f.payload, '$.player2Key') AS TEXT)),
                  MAX(CAST(json_extract(f.payload, '$.player1Key') AS TEXT), CAST(json_extract(f.payload, '$.player2Key') AS TEXT))
             FROM fixtures f
            WHERE f.match_key = picks.match_key
              AND (picks.pick_tour = '' OR f.tour = picks.pick_tour)
              AND COALESCE(json_extract(f.payload, '$.player1Key'), '') <> ''
              AND COALESCE(json_extract(f.payload, '$.player2Key'), '') <> ''
            LIMIT 1)
 WHERE pick_player_lo = ''
   AND EXISTS (
           SELECT 1 FROM fixtures f
            WHERE f.match_key = picks.match_key
              AND (picks.pick_tour = '' OR f.tour = picks.pick_tour)
              AND COALESCE(json_extract(f.payload, '$.player1Key'), '') <> ''
              AND COALESCE(json_extract(f.payload, '$.player2Key'), '') <> '');

INSERT OR IGNORE INTO pick_matches (tour, match_key, lock_at, lock_kind, created_at, updated_at)
SELECT COALESCE(NULLIF(pick_tour, ''), 'unknown'), match_key, MIN(lock_at), 'unknown',
       CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM picks
 GROUP BY COALESCE(NULLIF(pick_tour, ''), 'unknown'), match_key;

UPDATE pick_matches
   SET locked_at = COALESCE(
           (SELECT MIN(p.locked_at) FROM picks p
             WHERE p.match_key = pick_matches.match_key
               AND COALESCE(NULLIF(p.pick_tour, ''), 'unknown') = pick_matches.tour
               AND p.locked_at IS NOT NULL),
           CAST(unixepoch('subsec') * 1000 AS INTEGER)),
       lock_reason = CASE
           WHEN EXISTS (SELECT 1 FROM picks p
                         WHERE p.match_key = pick_matches.match_key
                           AND COALESCE(NULLIF(p.pick_tour, ''), 'unknown') = pick_matches.tour
                           AND p.locked_at IS NOT NULL)
               THEN 'backfill_locked' ELSE 'backfill_graded' END
 WHERE locked_at IS NULL
   AND EXISTS (SELECT 1 FROM picks p
                WHERE p.match_key = pick_matches.match_key
                  AND COALESCE(NULLIF(p.pick_tour, ''), 'unknown') = pick_matches.tour
                  AND (p.locked_at IS NOT NULL OR p.result <> 'pending'));

UPDATE pick_matches
   SET locked_at = CAST(unixepoch('subsec') * 1000 AS INTEGER),
       lock_reason = 'backfill_time'
 WHERE locked_at IS NULL
   AND lock_at IS NOT NULL
   AND lock_at <= CAST(unixepoch('subsec') * 1000 AS INTEGER);

UPDATE pick_matches
   SET (lock_pair_lo, lock_pair_hi) = (
           SELECT MIN(p.player1_key, p.player2_key), MAX(p.player1_key, p.player2_key)
             FROM picks p
            WHERE p.match_key = pick_matches.match_key
              AND COALESCE(NULLIF(p.pick_tour, ''), 'unknown') = pick_matches.tour
              AND p.player1_key <> '' AND p.player2_key <> ''
            LIMIT 1)
 WHERE lock_pair_lo = ''
   AND EXISTS (SELECT 1 FROM picks p
                WHERE p.match_key = pick_matches.match_key
                  AND COALESCE(NULLIF(p.pick_tour, ''), 'unknown') = pick_matches.tour
                  AND p.player1_key <> '' AND p.player2_key <> '');
