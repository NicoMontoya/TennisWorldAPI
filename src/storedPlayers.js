// Stored-only player identity for public H2H and predict reads.
// Never calls RapidAPI. Missing D1 tables (matchup import not run) count as empty.

import { cache } from './cache.js';
import { readStandings } from './d1Store.js';

export const PLAYER_KEY_RE = /^(?:s\d{1,10}|\d{1,10})$/;

const SURFACES = new Set(['hard', 'clay', 'grass']);

// Draw, hub, H2H, and ISA labels. Canonical form is what enters the cache key.
const ROUND_CANON = new Map([
    ['final', 'Final'],
    ['f', 'Final'],
    ['semi-finals', 'Semi-finals'],
    ['semi-final', 'Semi-finals'],
    ['semifinal', 'Semifinal'],
    ['sf', 'Semifinal'],
    ['quarter-finals', 'Quarter-finals'],
    ['quarter-final', 'Quarter-finals'],
    ['quarterfinal', 'Quarterfinal'],
    ['qf', 'Quarterfinal'],
    ['round of 16', 'Round of 16'],
    ['r16', 'Round of 16'],
    ['round of 32', 'Round of 32'],
    ['r32', 'Round of 32'],
    ['round of 64', 'Round of 64'],
    ['r64', 'Round of 64'],
    ['round of 128', 'Round of 128'],
    ['r128', 'Round of 128'],
    ['round robin', 'Round Robin'],
    ['rr', 'Round Robin'],
    ['bronze play-off', 'Bronze Play-off'],
    ['bronze medal', 'Bronze Medal'],
    ['br', 'Bronze Medal'],
    ['pre-qualifying', 'Pre-Qualifying'],
    ['q1', 'Q1'],
    ['q2', 'Q2'],
    ['q3', 'Q3'],
    ['r1', 'R1'],
    ['r2', 'R2'],
    ['r3', 'R3'],
    ['r4', 'R4'],
]);

function httpError(status, message) {
    throw Object.assign(new Error(message), { status });
}

export function parsePlayerKey(raw, name) {
    if (raw == null || String(raw).trim() === '') {
        httpError(400, `${name} is required`);
    }
    const key = String(raw).trim();
    if (!PLAYER_KEY_RE.test(key.toLowerCase()) || !/^(?:[sS]\d{1,10}|\d{1,10})$/.test(key)) {
        httpError(400, `Invalid ${name}.`);
    }
    return key.toLowerCase();
}

export function parseSurfaceParam(raw) {
    if (raw == null || String(raw).trim() === '') return null;
    const surface = String(raw).trim().toLowerCase();
    if (!SURFACES.has(surface)) {
        httpError(400, 'Invalid surface. Expected hard, clay, or grass.');
    }
    return surface;
}

export function parseRoundParam(raw) {
    if (raw == null || String(raw).trim() === '') return null;
    const canon = ROUND_CANON.get(String(raw).trim().toLowerCase());
    if (!canon) httpError(400, 'Invalid round.');
    return canon;
}

function hasDb(env) {
    return !!(env?.DB && typeof env.DB.prepare === 'function');
}

async function d1Rows(env, sql, ...binds) {
    if (!hasDb(env)) return [];
    try {
        const res = await env.DB.prepare(sql).bind(...binds).all();
        return Array.isArray(res?.results) ? res.results : [];
    } catch {
        return [];
    }
}

function parsePayload(raw) {
    if (raw == null) return null;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch { return null; }
}

async function standingRow(env, tour, playerKey) {
    const d1 = await d1Rows(
        env,
        'SELECT tour, player_key, payload FROM standings WHERE player_key = ? OR player_key = ?',
        playerKey,
        playerKey,
    );
    for (const row of d1) {
        if (String(row.tour) !== tour) continue;
        if (String(row.player_key) !== playerKey) continue;
        const payload = parsePayload(row.payload);
        return {
            playerKey,
            name: typeof payload?.name === 'string' ? payload.name : '',
            rank: Number.isInteger(Number(payload?.rank)) && Number(payload.rank) > 0
                ? Number(payload.rank)
                : null,
        };
    }

    const lists = [];
    try {
        const fresh = await cache.get(env, 'standings2', tour);
        if (Array.isArray(fresh?.data)) lists.push(fresh.data);
    } catch { /* stored copy only */ }
    try {
        const stale = await cache.getStale(env, 'standings2', tour);
        if (Array.isArray(stale?.data)) lists.push(stale.data);
    } catch { /* stored copy only */ }
    try {
        const saved = await readStandings(env, tour);
        if (Array.isArray(saved?.rows)) lists.push(saved.rows);
    } catch { /* stored copy only */ }

    for (const list of lists) {
        const row = list.find(item => String(item?.playerKey) === playerKey);
        if (!row) continue;
        const rank = Number(row.rank);
        return {
            playerKey,
            name: typeof row.name === 'string' ? row.name : '',
            rank: Number.isInteger(rank) && rank > 0 ? rank : null,
        };
    }
    return null;
}

async function matchLogPresent(env, tour, playerKey) {
    if (!env?.TENNIS_CACHE || typeof env.TENNIS_CACHE.get !== 'function') return false;
    try {
        const raw = await env.TENNIS_CACHE.get(`tw:matches:v1:${tour}:${playerKey}`, { type: 'json' });
        return Array.isArray(raw);
    } catch {
        return false;
    }
}

async function idMapHit(env, tour, playerKey) {
    const rows = await d1Rows(
        env,
        'SELECT tour, sackmann_id, player_id, name FROM matchup_id_map WHERE player_id = ? OR player_id = ?',
        playerKey,
        playerKey,
    );
    return rows.some(row => String(row.player_id) === playerKey && String(row.tour) === tour);
}

async function retiredOnTour(env, tour, playerKey) {
    if (!/^s\d{1,10}$/.test(playerKey)) return null;
    try {
        const legends = await env?.TENNIS_CACHE?.get(`tw:vintage-legends:v1:${tour}`, { type: 'json' });
        const hit = Array.isArray(legends)
            ? legends.find(row => String(row?.id || '').toLowerCase() === playerKey)
            : null;
        if (hit) {
            return {
                playerKey,
                name: typeof hit.name === 'string' ? hit.name : '',
                rank: null,
            };
        }
    } catch { /* stored copy only */ }
    return null;
}

export async function lookupStoredPlayer(env, tour, playerKey) {
    if (/^s\d{1,10}$/.test(playerKey)) {
        const retired = await retiredOnTour(env, tour, playerKey);
        if (retired) return retired;
        if (await matchLogPresent(env, tour, playerKey)) {
            return { playerKey, name: '', rank: null };
        }
        return null;
    }
    const standing = await standingRow(env, tour, playerKey);
    if (standing) return standing;
    if (await matchLogPresent(env, tour, playerKey)) {
        return { playerKey, name: '', rank: null };
    }
    if (await idMapHit(env, tour, playerKey)) {
        return { playerKey, name: '', rank: null };
    }
    return null;
}

export async function requireKnownPlayers(env, tour, playerKeyA, playerKeyB) {
    const [a, b] = await Promise.all([
        lookupStoredPlayer(env, tour, playerKeyA),
        lookupStoredPlayer(env, tour, playerKeyB),
    ]);
    if (!a || !b) httpError(404, "We couldn't find this player.");
    return { a, b };
}

export async function readStoredStandings(env, tour) {
    try {
        const fresh = await cache.get(env, 'standings2', tour);
        if (Array.isArray(fresh?.data) && fresh.data.length) return fresh.data;
    } catch { /* stored copy only */ }
    try {
        const stale = await cache.getStale(env, 'standings2', tour);
        if (Array.isArray(stale?.data) && stale.data.length) return stale.data;
    } catch { /* stored copy only */ }
    try {
        const saved = await readStandings(env, tour);
        if (Array.isArray(saved?.rows) && saved.rows.length) return saved.rows;
    } catch { /* stored copy only */ }
    return [];
}
