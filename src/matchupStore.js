// D1 reads and upserts for the matchup tables. Statements stay on this list
// so a request cannot grow extra queries. Writes are upserts: a re-run
// replaces the same key and does not insert a second row.

import { reserveD1Writes } from './d1Store.js';

const SELECT_ROSTER = `SELECT tour, player_key, payload FROM standings WHERE tour IN ('ATP', 'WTA') AND player_key IN (?, ?)`;
const SELECT_MAP = `SELECT tour, sackmann_id, player_id, name FROM matchup_id_map WHERE player_id = ? OR player_id = ?`;
const SELECT_META = `SELECT value FROM matchup_meta WHERE key = ?`;
const SELECT_MATCHES = `SELECT * FROM matchup_matches WHERE player_lo = ? AND player_hi = ?`;
const SELECT_YEARS = `SELECT * FROM matchup_player_year WHERE player_id = ? OR player_id = ?`;

const INSERT_MATCH = `INSERT INTO matchup_matches (
    tour, match_key, player_lo, player_hi, winner_id, match_date, event, surface, round, score, has_stats, level,
    lo_svpt, lo_first_in, lo_first_won, lo_second_won, lo_sv_gms, lo_ace, lo_df, lo_bp_saved, lo_bp_faced,
    hi_svpt, hi_first_in, hi_first_won, hi_second_won, hi_sv_gms, hi_ace, hi_df, hi_bp_saved, hi_bp_faced
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const INSERT_YEAR = `INSERT INTO matchup_player_year (
    player_id, surface, year, month, matches,
    svpt, first_in, first_won, second_won, sv_gms, ace, df, bp_saved, bp_faced,
    opp_svpt, opp_first_won, opp_second_won, opp_sv_gms, opp_bp_saved, opp_bp_faced
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const INSERT_MAP = `INSERT INTO matchup_id_map (tour, sackmann_id, player_id, name) VALUES (?, ?, ?, ?)`;
const INSERT_META = `INSERT INTO matchup_meta (key, value) VALUES (?, ?)`;

export const STATS_THROUGH_KEY = 'stats_through';

function hasDb(env) {
    return !!(env?.DB && typeof env.DB.prepare === 'function');
}

function loadError() {
    return Object.assign(new Error("Couldn't load this matchup. Try again."), { status: 500 });
}

async function all(env, sql, ...binds) {
    try {
        const res = await env.DB.prepare(sql).bind(...binds).all();
        return Array.isArray(res?.results) ? res.results : [];
    } catch (err) {
        if (err?.status) throw err;
        throw loadError();
    }
}

async function first(env, sql, ...binds) {
    try {
        return await env.DB.prepare(sql).bind(...binds).first();
    } catch (err) {
        if (err?.status) throw err;
        throw loadError();
    }
}

function parsePayload(raw) {
    if (raw == null) return null;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch { return null; }
}

export async function readRosterProfiles(env, idA, idB) {
    if (!hasDb(env)) {
        const empty = new Map();
        empty.tours = new Map();
        empty.byTour = new Map();
        return empty;
    }
    const rows = await all(env, SELECT_ROSTER, idA, idB);
    const profiles = new Map();
    const tours = new Map();
    profiles.byTour = new Map();
    for (const row of rows) {
        const payload = parsePayload(row.payload);
        const id = String(row.player_key || payload?.playerKey || '');
        if (!id) continue;
        const tour = String(row.tour || '').toUpperCase();
        if (tour === 'ATP' || tour === 'WTA') {
            if (!tours.has(id)) tours.set(id, new Set());
            tours.get(id).add(tour);
        }
        const rank = Number(payload?.rank);
        const next = {
            id,
            name: typeof payload?.name === 'string' ? payload.name : '',
            rank: Number.isInteger(rank) && rank > 0 ? rank : null,
        };
        if (!profiles.byTour.has(id)) profiles.byTour.set(id, new Map());
        const onTour = profiles.byTour.get(id);
        const prevTour = tour === 'ATP' || tour === 'WTA' ? onTour.get(tour) : null;
        if (!prevTour || (next.rank != null && (prevTour.rank == null || next.rank < prevTour.rank))) {
            if (tour === 'ATP' || tour === 'WTA') onTour.set(tour, next);
        }
        const prev = profiles.get(id);
        if (!prev || (next.rank != null && (prev.rank == null || next.rank < prev.rank))) {
            profiles.set(id, next);
        }
    }
    profiles.tours = tours;
    return profiles;
}

export async function readIdMapProfiles(env, idA, idB) {
    if (!hasDb(env)) {
        const empty = new Map();
        empty.tours = new Map();
        empty.byTour = new Map();
        return empty;
    }
    const rows = await all(env, SELECT_MAP, idA, idB);
    const profiles = new Map();
    const tours = new Map();
    profiles.byTour = new Map();
    for (const row of rows) {
        const id = String(row.player_id || '');
        if (!id) continue;
        const tour = String(row.tour || '').toUpperCase();
        const next = {
            id,
            name: typeof row.name === 'string' ? row.name : '',
            rank: null,
        };
        if (tour === 'ATP' || tour === 'WTA') {
            if (!tours.has(id)) tours.set(id, new Set());
            tours.get(id).add(tour);
            if (!profiles.byTour.has(id)) profiles.byTour.set(id, new Map());
            if (!profiles.byTour.get(id).has(tour)) profiles.byTour.get(id).set(tour, next);
        }
        if (profiles.has(id)) continue;
        profiles.set(id, next);
    }
    profiles.tours = tours;
    return profiles;
}

export async function readStatsThrough(env) {
    if (!hasDb(env)) return null;
    const row = await first(env, SELECT_META, STATS_THROUGH_KEY);
    const value = row?.value;
    return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

export async function readPairMatches(env, lo, hi) {
    if (!hasDb(env)) return [];
    return all(env, SELECT_MATCHES, lo, hi);
}

export async function readPlayerYears(env, idA, idB) {
    if (!hasDb(env)) return [];
    return all(env, SELECT_YEARS, idA, idB);
}

async function runAll(env, statements) {
    if (typeof env.DB.batch === 'function') {
        for (let i = 0; i < statements.length; i += 40) {
            await env.DB.batch(statements.slice(i, i + 40));
        }
        return;
    }
    for (const stmt of statements) await stmt.run();
}

// Whole chunk or nothing, so a short daily budget cannot leave a partial pair
// that the caller thinks it finished.
export async function writeMatchRows(env, rows, statsThrough) {
    if (!hasDb(env)) return { written: 0, budget: true };
    const extra = statsThrough ? 1 : 0;
    const grant = await reserveD1Writes(env, rows.length + extra, { allOrNothing: true });
    if (grant <= 0) return { written: 0, budget: true };
    const statements = rows.map(row => env.DB.prepare(INSERT_MATCH).bind(
        row.tour, row.matchKey, row.playerLo, row.playerHi, row.winnerId,
        row.date, row.event, row.surface, row.round, row.score, row.hasStats ? 1 : 0, row.level,
        ...statBinds(row.hasStats ? row.lo : null),
        ...statBinds(row.hasStats ? row.hi : null),
    ));
    if (statsThrough) {
        statements.push(env.DB.prepare(INSERT_META).bind(STATS_THROUGH_KEY, statsThrough));
    }
    await runAll(env, statements);
    return { written: rows.length, budget: false };
}

export async function writeYearRows(env, rows) {
    if (!hasDb(env)) return { written: 0, budget: true };
    const grant = await reserveD1Writes(env, rows.length, { allOrNothing: true });
    if (grant <= 0) return { written: 0, budget: true };
    const statements = rows.map(row => env.DB.prepare(INSERT_YEAR).bind(
        row.playerId, row.surface, row.year, row.month, row.matches,
        row.svpt, row.firstIn, row.firstWon, row.secondWon, row.svGms,
        row.ace, row.df, row.bpSaved, row.bpFaced,
        row.oppSvpt, row.oppFirstWon, row.oppSecondWon, row.oppSvGms,
        row.oppBpSaved, row.oppBpFaced,
    ));
    await runAll(env, statements);
    return { written: rows.length, budget: false };
}

export async function writeIdMapRows(env, tour, rows) {
    if (!hasDb(env)) return { written: 0, budget: true };
    if (!rows.length) return { written: 0, budget: false };
    const grant = await reserveD1Writes(env, rows.length, { allOrNothing: true });
    if (grant <= 0) return { written: 0, budget: true };
    const statements = rows.map(row => env.DB.prepare(INSERT_MAP).bind(
        tour, row.sackmannId, row.playerId, row.name,
    ));
    await runAll(env, statements);
    return { written: rows.length, budget: false };
}

function statBinds(side) {
    if (!side) return [null, null, null, null, null, null, null, null, null];
    return [
        side.svpt, side.firstIn, side.firstWon, side.secondWon, side.svGms,
        side.ace, side.df, side.bpSaved, side.bpFaced,
    ];
}

// Null when `date` is missing or not newer than the stored value, so the
// caller does not rewrite the meta row with an older date.
export async function raiseStatsThrough(env, date) {
    if (!date) return null;
    const current = await readStatsThrough(env);
    if (current && current >= date) return null;
    return date;
}
