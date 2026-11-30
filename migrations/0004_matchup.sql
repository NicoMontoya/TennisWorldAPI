-- Matchup detail (v1). Nico applies this; the Worker does not migrate itself.
--   npx wrangler d1 migrations apply tennisworld --remote
--
-- Do not apply this from CI or from a cloud agent. One import pass after the
-- migration fills the tables. Re-runs upsert; they do not insert a second copy.
--
-- Carpet is stored as hard. That mapping is wrong for older matchups (carpet
-- was its own surface). v1 has no carpet filter; do not add one in this file.
--
-- matchup_player_year is one row per player, surface, and calendar month.
-- A year is the sum of its months. Month grain is what makes "last 12 months"
-- and "last 2 years" answerable; a year-only key cannot. The head-to-head
-- face-off does not read this table — it sums matchup_matches.

CREATE TABLE IF NOT EXISTS matchup_matches (
    tour TEXT NOT NULL CHECK (tour IN ('ATP', 'WTA', 'ATPCH', 'WTACH')),
    match_key TEXT NOT NULL,
    player_lo TEXT NOT NULL,
    player_hi TEXT NOT NULL,
    winner_id TEXT NOT NULL,
    match_date TEXT NOT NULL,
    event TEXT NOT NULL,
    surface TEXT NOT NULL CHECK (surface IN ('hard', 'clay', 'grass')),
    round TEXT NOT NULL,
    score TEXT NOT NULL,
    has_stats INTEGER NOT NULL CHECK (has_stats IN (0, 1)),
    -- tour meetings feed the record and the head-to-head stat blocks.
    -- challenger meetings stay in the meetings list and in tour averages.
    level TEXT NOT NULL CHECK (level IN ('tour', 'challenger')),
    lo_svpt INTEGER,
    lo_first_in INTEGER,
    lo_first_won INTEGER,
    lo_second_won INTEGER,
    lo_sv_gms INTEGER,
    lo_ace INTEGER,
    lo_df INTEGER,
    lo_bp_saved INTEGER,
    lo_bp_faced INTEGER,
    hi_svpt INTEGER,
    hi_first_in INTEGER,
    hi_first_won INTEGER,
    hi_second_won INTEGER,
    hi_sv_gms INTEGER,
    hi_ace INTEGER,
    hi_df INTEGER,
    hi_bp_saved INTEGER,
    hi_bp_faced INTEGER,
    PRIMARY KEY (tour, match_key),
    CHECK (player_lo <> player_hi),
    CHECK (winner_id = player_lo OR winner_id = player_hi)
);

CREATE INDEX IF NOT EXISTS matchup_matches_pair
    ON matchup_matches (player_lo, player_hi, match_date);

-- Tour-average source. Absolute totals, replaced on re-import (not incremented).
CREATE TABLE IF NOT EXISTS matchup_player_year (
    player_id TEXT NOT NULL,
    surface TEXT NOT NULL CHECK (surface IN ('hard', 'clay', 'grass')),
    year INTEGER NOT NULL,
    month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
    matches INTEGER NOT NULL,
    svpt INTEGER NOT NULL,
    first_in INTEGER NOT NULL,
    first_won INTEGER NOT NULL,
    second_won INTEGER NOT NULL,
    sv_gms INTEGER NOT NULL,
    ace INTEGER NOT NULL,
    df INTEGER NOT NULL,
    bp_saved INTEGER NOT NULL,
    bp_faced INTEGER NOT NULL,
    opp_svpt INTEGER NOT NULL,
    opp_first_won INTEGER NOT NULL,
    opp_second_won INTEGER NOT NULL,
    opp_sv_gms INTEGER NOT NULL,
    opp_bp_saved INTEGER NOT NULL,
    opp_bp_faced INTEGER NOT NULL,
    PRIMARY KEY (player_id, surface, year, month)
);

CREATE INDEX IF NOT EXISTS matchup_player_year_player
    ON matchup_player_year (player_id);

-- Sackmann id → the id our pages use (RapidAPI key, or s+Sackmann id).
-- Ambiguous names are not stored. The import response lists them.
CREATE TABLE IF NOT EXISTS matchup_id_map (
    tour TEXT NOT NULL CHECK (tour IN ('ATP', 'WTA')),
    sackmann_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (tour, sackmann_id)
);

CREATE INDEX IF NOT EXISTS matchup_id_map_player
    ON matchup_id_map (player_id);

-- stats_through is the newest tour-level match_date imported with has_stats = 1.
-- Challenger rows do not move it. It is never a hard-coded date.
CREATE TABLE IF NOT EXISTS matchup_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
