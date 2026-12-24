// Resolve a match surface from stored or static data. Missing or unrecognized
// courts stay unknown — callers must not treat that as hard.
//
// Sources, in order, none of which fetch an extra calendar season:
//   1. a surface already on the match or its nested tournament court
//   2. the career match log at tw:matches:v1:{tour}:{playerKey}, joined safely
//   3. matchup_matches, when that import has filled the table
//   4. stored calendar-year rows for the current year ±1, plus D1 tournaments
//   5. a static name map for events whose surface has been stable
//
// Log dates are tournament start dates, and log match keys / tournament names
// are not the RapidAPI feed's. A join uses opponent identity plus a tournament
// window. Conflicting candidates stay unknown. The log never adds or removes
// season matches — it only labels feed rows.

import { cache } from './cache.js';
import { readTournaments } from './d1Store.js';
import { readMatchLog } from './routes/playerMatches.js';

const KNOWN = new Set(['hard', 'clay', 'grass']);

// Distinctive tokens for tour events whose surface did not change across
// the seasons player-history returns. Ambiguous names are omitted on purpose.
const STATIC_SURFACES = [
    ['australian open', 'hard'],
    ['us open', 'hard'],
    ['u s open', 'hard'],
    ['indian wells', 'hard'],
    ['miami', 'hard'],
    ['canada', 'hard'],
    ['canadian open', 'hard'],
    ['montreal', 'hard'],
    ['toronto', 'hard'],
    ['cincinnati', 'hard'],
    ['shanghai', 'hard'],
    ['paris masters', 'hard'],
    ['rolex paris', 'hard'],
    ['tour finals', 'hard'],
    ['nitto', 'hard'],
    ['beijing', 'hard'],
    ['tokyo', 'hard'],
    ['dubai', 'hard'],
    ['doha', 'hard'],
    ['qatar', 'hard'],
    ['acapulco', 'hard'],
    ['basel', 'hard'],
    ['vienna', 'hard'],
    ['stockholm', 'hard'],
    ['metz', 'hard'],
    ['antwerp', 'hard'],
    ['winston salem', 'hard'],
    ['winston-salem', 'hard'],
    ['atlanta', 'hard'],
    ['washington', 'hard'],
    ['adelaide', 'hard'],
    ['brisbane', 'hard'],
    ['auckland', 'hard'],
    ['united cup', 'hard'],
    ['laver cup', 'hard'],
    ['roland garros', 'clay'],
    ['french open', 'clay'],
    ['rome', 'clay'],
    ['internazionali', 'clay'],
    ['madrid', 'clay'],
    ['monte carlo', 'clay'],
    ['monte-carlo', 'clay'],
    ['barcelona', 'clay'],
    ['munich', 'clay'],
    ['bmw open', 'clay'],
    ['hamburg', 'clay'],
    ['geneva', 'clay'],
    ['lyon', 'clay'],
    ['estoril', 'clay'],
    ['marrakech', 'clay'],
    ['buenos aires', 'clay'],
    ['rio', 'clay'],
    ['santiago', 'clay'],
    ['houston', 'clay'],
    ['bastad', 'clay'],
    ['gstaad', 'clay'],
    ['kitzbuhel', 'clay'],
    ['umag', 'clay'],
    ['charleston', 'clay'],
    ['stuttgart', 'clay'],
    ['wimbledon', 'grass'],
    ['halle', 'grass'],
    ['queen', 'grass'],
    ['queens', 'grass'],
    ['eastbourne', 'grass'],
    ['mallorca', 'grass'],
    ['newport', 'grass'],
    ['s hertogenbosch', 'grass'],
    ['hertogenbosch', 'grass'],
    ['berlin', 'grass'],
    ['bad homburg', 'grass'],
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

export function surfaceFromTournamentName(name) {
    const n = normalizeName(name);
    if (!n) return null;
    for (const [token, surface] of STATIC_SURFACES) {
        if (n.includes(token)) return surface;
    }
    return null;
}

function normalizeName(name) {
    return String(name || '')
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
    const surface = knownSurface(row.court?.name) || knownSurface(row.surface) || surfaceFromTournamentName(row.name);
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

const TOURNEY_WINDOW_DAYS = 21;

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

// Join a feed match to stored rows without using match keys or exact dates.
// Log / matchup dates are tournament starts. A candidate must share the
// opponent and fall inside that event window. One agreed surface wins;
// conflicting surfaces are ambiguous and stay unknown.
export function joinStoredSurface(match, rows, playerKey) {
    const feedDate = isoDate(match?.date);
    if (!feedDate) return { status: 'none' };

    const inWindow = storedRows(rows).filter(row => {
        const start = isoDate(row.date);
        if (!start) return false;
        const delta = daysBetween(start, feedDate);
        return delta >= 0 && delta <= TOURNEY_WINDOW_DAYS;
    });
    if (!inWindow.length) return { status: 'none' };

    const opp = opponentKey(match, playerKey);
    let hits = opp
        ? inWindow.filter(row => String(row.opponentKey ?? '').trim() === opp)
        : [];
    if (!hits.length) {
        const oppName = opponentName(match, playerKey);
        if (oppName) hits = inWindow.filter(row => namesEqual(row.opponentName, oppName));
    }
    if (!hits.length) return { status: 'none' };

    const surfaces = [...new Set(hits.map(row => knownSurface(row.surface)).filter(Boolean))];
    if (surfaces.length === 1) return { status: 'hit', surface: surfaces[0] };
    return { status: 'ambiguous' };
}

async function readMatchupSurfaces(env, tour, playerKey) {
    if (!env?.DB || typeof env.DB.prepare !== 'function') return [];
    try {
        const res = await env.DB.prepare(
            `SELECT match_date, surface, player_lo, player_hi
             FROM matchup_matches
             WHERE tour = ? AND (player_lo = ? OR player_hi = ?)`,
        ).bind(tour, String(playerKey), String(playerKey)).all();
        const rows = Array.isArray(res?.results) ? res.results : [];
        const mapped = rows.map(row => ({
            date: row.match_date,
            opponentKey: String(row.player_lo) === String(playerKey) ? row.player_hi : row.player_lo,
            surface: row.surface,
        }));
        return storedRows(mapped);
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
    return { index, logRows, matchupRows, playerKey: String(playerKey) };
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

export function resolveMatchSurface(match, context) {
    const direct = knownSurface(match?.surface)
        || knownSurface(match?.tournament?.court?.name)
        || knownSurface(match?.court?.name);
    if (direct) return direct;

    const fromLog = joinStoredSurface(match, context?.logRows, context?.playerKey);
    if (fromLog.status === 'hit') return fromLog.surface;
    if (fromLog.status === 'ambiguous') return null;

    const fromMatchup = joinStoredSurface(match, context?.matchupRows, context?.playerKey);
    if (fromMatchup.status === 'hit') return fromMatchup.surface;
    if (fromMatchup.status === 'ambiguous') return null;

    const info = tournamentInfoFor(match, context);
    if (info?.surface) return info.surface;

    return surfaceFromTournamentName(match?.tournament?.name)
        || surfaceFromTournamentName(info?.name)
        || null;
}

export function addSurfaceResult(split, surface, won) {
    const bucket = KNOWN.has(surface) ? split[surface] : split.unknown;
    if (won) bucket.wins++;
    else bucket.losses++;
}

// Cached history from before unknown existed painted unresolved matches as
// hard. Keep the season totals and titles; move every surface count to unknown
// so a capped refill cannot keep serving the false hard split.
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
            };
        }),
    };
}
