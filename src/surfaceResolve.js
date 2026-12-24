// Resolve a match surface from stored data. Missing or unrecognized courts
// stay unknown — callers must not treat that as hard.
//
// Season rules:
//   - 2026 and later: use the feed court, then a stored current-year calendar
//   - 2025 and earlier: join the career match log
// The log covers tour-level matches only. Unjoined feed matches stay unknown.
// Log rows whose score contains W/O are ignored. The log never changes
// season win-loss totals.

import { cache } from './cache.js';
import { readTournaments } from './d1Store.js';
import { readMatchLog } from './routes/playerMatches.js';

const KNOWN = new Set(['hard', 'clay', 'grass']);
export const LOG_SURFACE_THROUGH_YEAR = 2025;

const FEED_ROUND = {
    4: 'R128', 5: 'R64', 6: 'R32', 7: 'R16',
    8: 'RR', 9: 'QF', 10: 'SF', 11: 'BR', 12: 'F',
};

const SLAM_NAMES = new Set([
    'australian open', 'roland garros', 'french open', 'wimbledon', 'us open',
]);
const MASTERS_NAMES = new Set([
    'indian wells', 'miami', 'monte carlo', 'madrid', 'rome',
    'canada', 'canadian open', 'montreal', 'toronto', 'cincinnati',
    'shanghai', 'paris', 'paris masters',
]);

export function emptySurfaceSplit() {
    return {
        hard: { wins: 0, losses: 0 },
        clay: { wins: 0, losses: 0 },
        grass: { wins: 0, losses: 0 },
        unknown: { wins: 0, losses: 0 },
    };
}

export function knownSurface(raw) {
    if (raw == null) return null;
    const c = String(raw).trim().toLowerCase();
    if (!c) return null;
    if (c.includes('clay')) return 'clay';
    if (c.includes('grass')) return 'grass';
    if (c.includes('hard')) return 'hard';
    if (KNOWN.has(c)) return c;
    return null;
}

export function normalizeName(name) {
    return String(name || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function isoDate(raw) {
    if (raw == null) return '';
    const text = String(raw);
    return text.length >= 10 ? text.slice(0, 10) : '';
}

function calendarRows(payload) {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload.data)) return payload.data;
    return [];
}

async function readCalendarYearRows(env, tour, year) {
    const fresh = await cache.get(env, 'calendar-year', tour, String(year));
    const fromFresh = calendarRows(fresh?.data);
    if (fromFresh.length) return fromFresh;
    const stale = await cache.getStale(env, 'calendar-year', tour, String(year));
    return calendarRows(stale?.data);
}

function rememberTournament(index, row, yearHint) {
    if (!row || row.id == null || row.id === '') return;
    const id = String(row.id);
    const surface = knownSurface(row.court?.name) || knownSurface(row.surface);
    const year = yearHint
        || (row.date ? new Date(row.date).getFullYear() : null);
    const info = {
        name: row.name || '',
        surface,
        rankId: row.rankId ?? null,
        year: Number.isInteger(year) ? year : null,
    };
    if (info.year != null) index.byYearId.set(`${info.year}:${id}`, info);
    const prev = index.byId.get(id);
    if (!prev || (info.surface && !prev.surface)) index.byId.set(id, info);
}

function daysBetween(start, end) {
    const a = Date.parse(`${start}T00:00:00Z`);
    const b = Date.parse(`${end}T00:00:00Z`);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return Infinity;
    return Math.round((b - a) / 86_400_000);
}

function namesEqual(a, b) {
    const left = normalizeName(a);
    const right = normalizeName(b);
    return Boolean(left) && left === right;
}

function storedRows(rows) {
    return (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
}

function isWalkover(score) {
    return /W\/O/i.test(String(score || ''));
}

function eventWindowDays(tournamentName) {
    const n = normalizeName(tournamentName);
    if (!n) return 8;
    for (const slam of SLAM_NAMES) {
        if (n === slam || n.includes(` ${slam}`) || n.startsWith(`${slam} `) || n.endsWith(` ${slam}`)) return 16;
    }
    if (SLAM_NAMES.has(n)) return 16;
    for (const masters of MASTERS_NAMES) {
        if (n === masters || n.includes(masters)) return 16;
    }
    return 16;
}

function feedRound(match) {
    if (match?.roundId == null || match.roundId === '') return '';
    return FEED_ROUND[Number(match.roundId)] || '';
}

function normalizeScore(score) {
    return String(score || '')
        .toUpperCase()
        .replace(/RET|DEF/g, '')
        .replace(/[^0-9]+/g, ' ')
        .trim();
}

function opponentKey(match, playerKey) {
    const pid = String(playerKey);
    const p1 = match?.player1Id ?? match?.player1?.id;
    const p2 = match?.player2Id ?? match?.player2?.id;
    if (p1 != null && String(p1) !== pid) return String(p1);
    if (p2 != null && String(p2) !== pid) return String(p2);
    return '';
}

function opponentName(match, playerKey) {
    const pid = String(playerKey);
    const p1 = match?.player1Id ?? match?.player1?.id;
    const p2 = match?.player2Id ?? match?.player2?.id;
    if (p1 != null && String(p1) !== pid) return match?.player1?.name || '';
    if (p2 != null && String(p2) !== pid) return match?.player2?.name || '';
    return '';
}

function candidateFits(match, row) {
    const feedDate = isoDate(match?.date);
    const start = isoDate(row.date);
    if (!feedDate || !start) return false;
    const delta = daysBetween(start, feedDate);
    if (delta < 0 || delta > eventWindowDays(row.tournamentName)) return false;

    const wantRound = feedRound(match);
    const gotRound = String(row.round || '').trim().toUpperCase();
    if (wantRound && gotRound && wantRound !== gotRound) return false;

    const feedScore = normalizeScore(match?.result || match?.score);
    const logScore = normalizeScore(row.score);
    if (feedScore && logScore && feedScore !== logScore) return false;
    return true;
}

// Join a feed match to stored rows without using match keys or exact dates.
// Log dates are tournament starts. A candidate must share the opponent, fall
// inside that event's length, and agree on round and score when both sides
// have them. One remaining surface wins; anything else stays unknown.
export function joinStoredSurface(match, rows, playerKey) {
    const usable = storedRows(rows).filter(row => !isWalkover(row.score));
    if (!usable.length) return { status: 'none' };

    const opp = opponentKey(match, playerKey);
    let hits = opp
        ? usable.filter(row => String(row.opponentKey ?? '').trim() === opp && candidateFits(match, row))
        : [];
    if (!hits.length) {
        const oppName = opponentName(match, playerKey);
        if (oppName) {
            hits = usable.filter(row => namesEqual(row.opponentName, oppName) && candidateFits(match, row));
        }
    }
    if (!hits.length) return { status: 'none' };

    const surfaces = [...new Set(hits.map(row => knownSurface(row.surface)).filter(Boolean))];
    // Several overlapping rows are safe only when they agree on one surface.
    // A missing event must not inherit a different event's surface.
    if (surfaces.length === 1) return { status: 'hit', surface: surfaces[0] };
    return { status: 'ambiguous' };
}

async function readMatchupSurfaces(env, tour, playerKey) {
    if (!env?.DB || typeof env.DB.prepare !== 'function') return [];
    try {
        const res = await env.DB.prepare(
            `SELECT match_date, surface, player_lo, player_hi, round, score
             FROM matchup_matches
             WHERE tour = ? AND (player_lo = ? OR player_hi = ?)`,
        ).bind(tour, String(playerKey), String(playerKey)).all();
        const rows = Array.isArray(res?.results) ? res.results : [];
        return storedRows(rows.map(row => ({
            date: row.match_date,
            opponentKey: String(row.player_lo) === String(playerKey) ? row.player_hi : row.player_lo,
            surface: row.surface,
            round: row.round,
            score: row.score,
        })));
    } catch {
        return [];
    }
}

export async function loadSurfaceContext(env, tour, playerKey) {
    const year = new Date().getFullYear();
    const index = { byId: new Map(), byYearId: new Map() };

    const years = [year + 1, year, year - 1];
    const calendars = await Promise.all(years.map(y => readCalendarYearRows(env, tour, y)));
    calendars.forEach((rows, i) => {
        for (const row of rows) rememberTournament(index, row, years[i]);
    });

    try {
        const stored = await readTournaments(env, tour);
        for (const row of stored?.rows || []) rememberTournament(index, row, null);
    } catch {
        // D1 is optional. A missing binding must not block the split.
    }

    let logRows = [];
    try {
        logRows = storedRows(await readMatchLog(env, tour, playerKey));
    } catch {
        logRows = [];
    }

    const matchupRows = await readMatchupSurfaces(env, tour, playerKey);
    return {
        index,
        logRows,
        matchupRows,
        playerKey: String(playerKey),
        tour: String(tour || '').toUpperCase(),
    };
}

export function tournamentInfoFor(match, context) {
    const tId = match?.tournamentId ?? match?.tournament?.id;
    if (tId == null || !context?.index) return null;
    const id = String(tId);
    const year = match?.date ? new Date(match.date).getFullYear() : null;
    if (Number.isInteger(year)) {
        const hit = context.index.byYearId.get(`${year}:${id}`);
        if (hit) return hit;
    }
    return context.index.byId.get(id) || null;
}

export function matchYear(match) {
    if (!match?.date) return null;
    const year = new Date(match.date).getFullYear();
    return Number.isInteger(year) ? year : null;
}

export function surfaceScopeForYear(year) {
    return Number(year) <= LOG_SURFACE_THROUGH_YEAR ? 'tour-level' : 'feed';
}

export function resolveMatchSurface(match, context) {
    const year = matchYear(match);
    const direct = knownSurface(match?.surface)
        || knownSurface(match?.tournament?.court?.name)
        || knownSurface(match?.court?.name);

    if (year != null && year > LOG_SURFACE_THROUGH_YEAR) {
        if (direct) return direct;
        const info = tournamentInfoFor(match, context);
        return info?.surface || null;
    }

    if (direct) return direct;

    const fromLog = joinStoredSurface(match, context?.logRows, context?.playerKey);
    if (fromLog.status === 'hit') return fromLog.surface;
    if (fromLog.status === 'ambiguous') return null;

    const fromMatchup = joinStoredSurface(match, context?.matchupRows, context?.playerKey);
    if (fromMatchup.status === 'hit') return fromMatchup.surface;
    return null;
}

export function addSurfaceResult(split, surface, won) {
    const bucket = KNOWN.has(surface) ? split[surface] : split.unknown;
    if (won) bucket.wins++;
    else bucket.losses++;
}

export function historyWithUnknownSurfaces(data) {
    const seasons = Array.isArray(data?.seasons) ? data.seasons : [];
    return {
        careerTitles: Number(data?.careerTitles) || 0,
        seasons: seasons.map(season => {
            const wins = Number(season?.wins) || 0;
            const losses = Number(season?.losses) || 0;
            return {
                year: season.year,
                wins,
                losses,
                titles: Number(season?.titles) || 0,
                winPct: season?.winPct ?? ((wins + losses) > 0 ? Math.round((wins / (wins + losses)) * 100) : null),
                hard: { wins: 0, losses: 0 },
                clay: { wins: 0, losses: 0 },
                grass: { wins: 0, losses: 0 },
                unknown: { wins, losses },
                surfaceScope: surfaceScopeForYear(season.year),
            };
        }),
    };
}
