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

const SLAM_NAMES = [
    'australian open', 'roland garros', 'french open', 'wimbledon', 'us open',
];
// Two-week Masters named by the review. Length is chosen by year when it changed.
const TWO_WEEK_MASTERS = [
    'indian wells', 'miami', 'madrid', 'rome',
    'canada', 'canadian open', 'montreal', 'toronto',
    'cincinnati', 'shanghai',
];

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

function nameHasToken(normalized, token) {
    return normalized === token
        || normalized.startsWith(`${token} `)
        || normalized.endsWith(` ${token}`)
        || normalized.includes(` ${token} `);
}

function eventWindowDays(tournamentName, year) {
    const n = normalizeName(tournamentName);
    const y = Number(year) || 0;
    if (!n) return 8;
    if (SLAM_NAMES.some(token => nameHasToken(n, token))) return 15;
    if (TWO_WEEK_MASTERS.some(token => nameHasToken(n, token))) {
        // Madrid and Rome were one-week events before the longer combined draws.
        if ((nameHasToken(n, 'madrid') || nameHasToken(n, 'rome')) && y > 0 && y < 2009) return 8;
        return 15;
    }
    return 8;
}

function feedRound(match) {
    if (match?.roundId == null || match.roundId === '') return '';
    return FEED_ROUND[Number(match.roundId)] || '';
}

function setGames(score) {
    const text = String(score || '')
        .toUpperCase()
        .replace(/\bRET\b|\bDEF\b/g, ' ')
        .replace(/\(\d+\)/g, '');
    const sets = [];
    for (const part of text.split(/[\s,]+/).filter(Boolean)) {
        const m = part.match(/^(\d+)-(\d+)$/);
        if (!m) continue;
        sets.push([Number(m[1]), Number(m[2])]);
    }
    return sets;
}

export function scoresAgree(feedScore, logScore) {
    const left = setGames(feedScore);
    const right = setGames(logScore);
    if (!left.length || !right.length || left.length !== right.length) return false;
    const same = left.every((set, i) => set[0] === right[i][0] && set[1] === right[i][1]);
    const flipped = left.every((set, i) => set[0] === right[i][1] && set[1] === right[i][0]);
    return same || flipped;
}

function namesAgree(feedName, logName) {
    const left = normalizeName(feedName);
    const right = normalizeName(logName);
    return Boolean(left) && left === right;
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
    const year = Number(feedDate.slice(0, 4));
    const delta = daysBetween(start, feedDate);
    const windowDays = eventWindowDays(row.tournamentName, year);

    const wantRound = feedRound(match);
    const gotRound = String(row.round || '').trim().toUpperCase();
    const roundAgrees = Boolean(wantRound) && Boolean(gotRound) && wantRound === gotRound;
    if (wantRound && gotRound && wantRound !== gotRound) return false;

    const feedScore = match?.result || match?.score || '';
    const logScore = row.score || '';
    const scoreAgrees = Boolean(setGames(feedScore).length) && Boolean(setGames(logScore).length)
        && scoresAgree(feedScore, logScore);
    if (setGames(feedScore).length && setGames(logScore).length && !scoreAgrees) return false;

    const feedName = match?.tournament?.name || match?.tournamentName || '';
    const logName = row.tournamentName || '';
    const eventAgrees = namesAgree(feedName, logName);

    // A missing value on either side is not agreement.
    if (!roundAgrees && !scoreAgrees && !eventAgrees) return false;

    if (delta === -1) return roundAgrees || scoreAgrees;
    if (delta < 0 || delta > windowDays) return false;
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
