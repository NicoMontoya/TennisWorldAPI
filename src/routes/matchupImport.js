// POST /api/admin/import-matchup
//
// Admin-only Sackmann import. x-admin-secret, same HMAC compare as requireAdmin.
// Three chunk kinds, each capped by D1_BACKFILL_BATCH (default 40, never above
// 200). Upserts are keyed, so a re-run replaces a row and does not insert
// another. This route never calls RapidAPI.
//
//   { kind: "id-map", tour: "ATP"|"WTA", roster: [{playerId,name,rank}], byName, offset? }
//   { kind: "summaries", rows: [absolute month totals] }
//   { kind: "matches", matches: [match rows] }
//
// Run summaries before matches. A match chunk drops the edge cache for the
// pairs it writes, so the next GET rebuilds tour averages from the summary
// table. id-map's response lists every unmatched or ambiguous player in the
// current top 200. Ambiguous names are not stored.
//
// Carpet in a match surface is stored as hard. There is no carpet filter.

import { requireAdmin } from '../adminAuth.js';
import { d1BackfillBatch } from '../d1Store.js';
import { cache } from '../cache.js';
import { MATCHUP_CACHE_VERSION } from './matchup.js';
import {
    PLAYER_ID_RE,
    classifySackmannRow,
    cleanText,
    linkRoster,
    normMatchupSurface,
    shortenRound,
    sortPair,
} from '../matchupStats.js';
import {
    raiseStatsThrough,
    writeIdMapRows,
    writeMatchRows,
    writeYearRows,
} from '../matchupStore.js';

const MATCH_TOURS = new Set(['ATP', 'WTA', 'ATPCH', 'WTACH']);
const MAP_TOURS = new Set(['ATP', 'WTA']);
const SURFACES = new Set(['hard', 'clay', 'grass']);
const SIDE_FIELDS = ['svpt', 'firstIn', 'firstWon', 'secondWon', 'svGms', 'ace', 'df', 'bpSaved', 'bpFaced'];
const YEAR_FIELDS = [
    'matches', 'svpt', 'firstIn', 'firstWon', 'secondWon', 'svGms', 'ace', 'df', 'bpSaved', 'bpFaced',
    'oppSvpt', 'oppFirstWon', 'oppSecondWon', 'oppSvGms', 'oppBpSaved', 'oppBpFaced',
];

function httpError(status, message) {
    throw Object.assign(new Error(message), { status });
}

function hasDb(env) {
    return !!(env?.DB && typeof env.DB.prepare === 'function');
}

function intField(value, max = 1_000_000_000) {
    if (!Number.isInteger(value) || value < 0 || value > max) return null;
    return value;
}

function parseSide(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const side = {};
    for (const field of SIDE_FIELDS) {
        const n = intField(raw[field]);
        if (n == null) return null;
        side[field] = n;
    }
    return side;
}

function matchLevel(raw, tour) {
    const explicit = String(raw || '').trim().toLowerCase();
    if (explicit === 'challenger' || explicit === 'c') return 'challenger';
    if (explicit === 'tour') return 'tour';
    if (tour === 'ATPCH' || tour === 'WTACH') return 'challenger';
    return 'tour';
}

function parseMatch(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const tour = String(raw.tour || '').trim().toUpperCase();
    if (!MATCH_TOURS.has(tour)) return null;
    const matchKey = cleanText(raw.matchKey, 120);
    if (!/^[A-Za-z0-9-]{1,120}$/.test(matchKey)) return null;
    const playerA = String(raw.playerA || '').trim();
    const playerB = String(raw.playerB || '').trim();
    if (!PLAYER_ID_RE.test(playerA) || !PLAYER_ID_RE.test(playerB) || playerA === playerB) return null;
    const winnerId = String(raw.winnerId || '').trim();
    if (winnerId !== playerA && winnerId !== playerB) return null;
    const date = String(raw.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const year = Number(date.slice(0, 4));
    if (year < 1968 || year > 2035) return null;
    const hasStats = raw.hasStats === true || raw.hasStats === 1;
    let sideA = null;
    let sideB = null;
    if (hasStats) {
        sideA = parseSide(raw.a);
        sideB = parseSide(raw.b);
        if (!sideA || !sideB) return null;
    }
    const [playerLo, playerHi] = sortPair(playerA, playerB);
    const aIsLo = playerA === playerLo;
    const classified = classifySackmannRow(raw.tourneyLevel, raw.round);
    // Qualifying (Q1, Q2, …) is not a meeting. The caller may still fold it
    // into tour-average summaries.
    if (classified === 'qualifying') return { omit: true };
    const level = classified === 'tour' || classified === 'challenger'
        ? classified
        : matchLevel(raw.level, tour);
    return {
        tour,
        matchKey,
        playerLo,
        playerHi,
        winnerId,
        date,
        event: cleanText(raw.event, 200),
        level,
        // Carpet, indoor hard, and blank all become hard. No carpet value is stored.
        surface: normMatchupSurface(raw.surface),
        round: shortenRound(raw.round),
        score: cleanText(raw.score, 80),
        hasStats,
        lo: hasStats ? (aIsLo ? sideA : sideB) : null,
        hi: hasStats ? (aIsLo ? sideB : sideA) : null,
    };
}

function parseYear(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const playerId = String(raw.playerId || '').trim();
    if (!PLAYER_ID_RE.test(playerId)) return null;
    const surface = String(raw.surface || '').trim().toLowerCase();
    if (!SURFACES.has(surface)) return null;
    const year = intField(raw.year, 2035);
    const month = intField(raw.month, 12);
    if (year == null || year < 1991 || month == null || month < 1) return null;
    const row = { playerId, surface, year, month };
    for (const field of YEAR_FIELDS) {
        const n = intField(raw[field]);
        if (n == null) return null;
        row[field] = n;
    }
    if (row.matches < 1) return null;
    return row;
}

function collapse(rows, keyFn) {
    const map = new Map();
    for (const row of rows) map.set(keyFn(row), row);
    return [...map.values()];
}

async function importMatches(env, body) {
    if (!Array.isArray(body?.matches)) httpError(400, 'Invalid import');
    const cap = d1BackfillBatch(env);
    if (body.matches.length > cap) httpError(400, `Too many rows. Send at most ${cap} per request.`);
    const parsed = [];
    let skipped = 0;
    let omitted = 0;
    for (const raw of body.matches) {
        const row = parseMatch(raw);
        if (row?.omit) { omitted += 1; continue; }
        if (!row) skipped += 1;
        else parsed.push(row);
    }
    const rows = collapse(parsed, row => `${row.tour}\0${row.matchKey}`);
    if (!rows.length) return { kind: 'matches', written: 0, skipped, omitted, budget: false };

    let maxStatDate = '';
    for (const row of rows) {
        if (row.level === 'tour' && row.hasStats && row.date > maxStatDate) maxStatDate = row.date;
    }
    const statsThrough = await raiseStatsThrough(env, maxStatDate || null);
    let saved;
    try {
        saved = await writeMatchRows(env, rows, statsThrough);
    } catch (err) {
        if (err?.status) throw err;
        httpError(500, 'Request failed');
    }
    if (!saved.budget) {
        const pairs = new Set(rows.map(row => `${row.playerLo}\0${row.playerHi}`));
        for (const pair of pairs) {
            const [lo, hi] = pair.split('\0');
            for (const tour of ['ATP', 'WTA']) {
                try { await cache.deleteEdge(MATCHUP_CACHE_VERSION, tour, lo, hi); } catch { /* local dev */ }
            }
        }
    }
    return {
        kind: 'matches',
        written: saved.written,
        skipped,
        omitted,
        budget: saved.budget === true,
    };
}

async function importSummaries(env, body) {
    if (!Array.isArray(body?.rows)) httpError(400, 'Invalid import');
    const cap = d1BackfillBatch(env);
    if (body.rows.length > cap) httpError(400, `Too many rows. Send at most ${cap} per request.`);
    const parsed = [];
    let skipped = 0;
    for (const raw of body.rows) {
        const row = parseYear(raw);
        if (!row) skipped += 1;
        else parsed.push(row);
    }
    const rows = collapse(parsed, row => `${row.playerId}\0${row.surface}\0${row.year}\0${row.month}`);
    if (!rows.length) return { kind: 'summaries', written: 0, skipped, budget: false };
    let saved;
    try {
        saved = await writeYearRows(env, rows);
    } catch (err) {
        if (err?.status) throw err;
        httpError(500, 'Request failed');
    }
    return {
        kind: 'summaries',
        written: saved.written,
        skipped,
        budget: saved.budget === true,
    };
}

async function importIdMap(env, body) {
    const tour = String(body?.tour || '').trim().toUpperCase();
    if (!MAP_TOURS.has(tour)) httpError(400, 'Invalid import');
    if (!Array.isArray(body?.roster) || body.roster.length > 2500) httpError(400, 'Invalid import');
    if (body.byName != null && (typeof body.byName !== 'object' || Array.isArray(body.byName))) {
        httpError(400, 'Invalid import');
    }
    if (body.byName && Object.keys(body.byName).length > 5000) httpError(400, 'Invalid import');
    const offset = body.offset == null ? 0 : body.offset;
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000) httpError(400, 'Invalid import');

    const linked = linkRoster(body.roster, body.byName || {});
    const cap = d1BackfillBatch(env);
    const slice = linked.mapped.slice(offset, offset + cap);
    let saved = { written: 0, budget: false };
    if (slice.length) {
        try {
            saved = await writeIdMapRows(env, tour, slice);
        } catch (err) {
            if (err?.status) throw err;
            httpError(500, 'Request failed');
        }
    }
    const advanced = saved.budget ? offset : offset + saved.written;
    return {
        kind: 'id-map',
        tour,
        written: saved.written,
        mapped: linked.mapped.length,
        nextOffset: advanced < linked.mapped.length ? advanced : null,
        budget: saved.budget === true,
        unmatchedTop200: linked.unmatchedTop200,
        ambiguousTop200: linked.ambiguousTop200,
    };
}

export async function handleImportMatchup(request, env) {
    requireAdmin(request, env);
    if (!hasDb(env)) httpError(503, 'Request failed');
    let body;
    try {
        body = await request.json();
    } catch {
        httpError(400, 'Invalid JSON');
    }
    if (!body || typeof body !== 'object') httpError(400, 'Invalid import');
    const kind = body.kind;
    if (kind === 'matches') return importMatches(env, body);
    if (kind === 'summaries') return importSummaries(env, body);
    if (kind === 'id-map') return importIdMap(env, body);
    httpError(400, 'Invalid import');
}
