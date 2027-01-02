// Public GET checks that run before a route handler. Unknown ids and dates
// return stored data or an empty payload. They do not start an upstream call.

import { cache } from './cache.js';
import { parseTour, parseTourForId, parseTournamentKey, rateLimit } from './security.js';
import { readDraw, readStandings, readTournaments } from './d1Store.js';
import { calendarYearInWindow } from './calendarYear.js';

const PLAYER_KEY_RE = /^\d{1,10}$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DATE_SPAN_DAYS = 31;

const ALREADY_LIMITED = new Set([
    '/api/livescore',
    '/api/matchup',
    '/api/hub',
    '/api/player-stats',
    '/api/player-history',
    '/api/rankings/surface-form',
    '/api/vintage-rank-by-age',
]);

const PLAYER_ROUTES = new Set([
    '/api/players',
    '/api/player-stats',
    '/api/player-history',
    '/api/player-vintage',
    '/api/player-ranking-history',
    '/api/vintage-rank-by-age',
]);

const TOURNAMENT_ROUTES = new Set([
    '/api/draws',
    '/api/livescore',
    '/api/fixtures',
]);

function httpError(status, message) {
    throw Object.assign(new Error(message), { status });
}

function emptyFor(pathname) {
    if (pathname === '/api/standings' || pathname === '/api/fixtures' || pathname === '/api/livescore'
        || pathname === '/api/calendar' || pathname === '/api/tournaments') {
        return [];
    }
    if (pathname === '/api/draws') {
        return { tournamentKey: '', name: '', totalMatches: 0, rounds: [] };
    }
    if (pathname === '/api/hub') {
        return { tournament: null, featuredMatch: null, h2h: null };
    }
    if (pathname === '/api/players') return null;
    if (pathname === '/api/player-stats') {
        return {
            titles: 0, form: [], wins: 0, losses: 0, winPct: null,
            surface: { hard: { wins: 0, losses: 0 }, clay: { wins: 0, losses: 0 }, grass: { wins: 0, losses: 0 } },
            birthday: null,
        };
    }
    if (pathname === '/api/player-history') return { seasons: [], careerTitles: 0 };
    if (pathname === '/api/player-vintage') {
        return { player: { id: null, name: null }, points: [], totals: { wins: 0, matches: 0 }, error: 'not-loaded' };
    }
    if (pathname === '/api/vintage-roster') return { roster: [] };
    if (pathname === '/api/h2h') {
        return { h2hMatches: [], surfaceSplits: { all: { p1wins: 0, p2wins: 0 } } };
    }
    if (pathname === '/api/predict') {
        return { probA: null, probB: null, confidence: 'low', drivers: [], modelVersion: 'v0.1.1', partial: true };
    }
    if (pathname === '/api/player-ranking-history') return { history: [] };
    if (pathname === '/api/rankings-history') {
        return { date: null, requestedDate: null, tour: null, prevDate: null, nextDate: null, count: 0, rankings: [] };
    }
    if (pathname === '/api/vintage-rank-by-age') {
        return { available: false, reason: 'not-loaded', years: [] };
    }
    if (pathname === '/api/rankings/surface-form') return { rows: [] };
    if (pathname === '/api/matchup') return null;
    return [];
}

export function isEmptyPublicPayload(data) {
    if (data == null) return true;
    if (Array.isArray(data)) return data.length === 0;
    if (typeof data !== 'object') return false;
    if (Array.isArray(data.rounds) && data.rounds.length === 0 && !data.name) return true;
    if (Array.isArray(data.h2hMatches) && data.h2hMatches.length === 0) return true;
    if (Array.isArray(data.seasons) && data.seasons.length === 0) return true;
    if (Array.isArray(data.roster) && data.roster.length === 0) return true;
    if (Array.isArray(data.history) && data.history.length === 0) return true;
    if (Array.isArray(data.rankings) && data.rankings.length === 0) return true;
    if (Array.isArray(data.rows) && data.rows.length === 0) return true;
    if (Array.isArray(data.points) && data.points.length === 0) return true;
    if (data.featuredMatch == null && data.tournament == null && 'featuredMatch' in data) return true;
    if (data.probA == null && data.probB == null && 'probA' in data) return true;
    if ('titles' in data && 'wins' in data && data.wins === 0 && data.losses === 0
        && Array.isArray(data.form) && data.form.length === 0) return true;
    return false;
}

async function knownPlayer(env, tour, playerKey) {
    try {
        const fresh = await cache.get(env, 'standings2', tour);
        if (Array.isArray(fresh?.data) && fresh.data.some(row => String(row?.playerKey) === playerKey)) return true;
    } catch { /* stored copy only */ }
    try {
        const stale = await cache.getStale(env, 'standings2', tour);
        if (Array.isArray(stale?.data) && stale.data.some(row => String(row?.playerKey) === playerKey)) return true;
    } catch { /* stored copy only */ }
    try {
        const saved = await readStandings(env, tour);
        if (saved?.rows?.some(row => String(row?.playerKey) === playerKey)) return true;
    } catch { /* stored copy only */ }
    try {
        const log = await env?.TENNIS_CACHE?.get(`tw:matches:v1:${tour}:${playerKey}`, { type: 'json' });
        if (Array.isArray(log)) return true;
    } catch { /* stored copy only */ }
    try {
        const past = await cache.get(env, 'player-past-matches-200', tour, playerKey);
        if (Array.isArray(past?.data) && past.data.length) return true;
    } catch { /* stored copy only */ }
    try {
        const stale = await cache.getStale(env, 'player-history-v1', tour, playerKey);
        if (stale?.data?.seasons?.length) return true;
    } catch { /* stored copy only */ }
    try {
        const history = await env?.TENNIS_CACHE?.get(`tw:rank-history:v1:${tour}:${playerKey}`, { type: 'json' });
        if (Array.isArray(history) && history.length) return true;
    } catch { /* stored copy only */ }
    try {
        const rankAge = await env?.TENNIS_CACHE?.get(`tw:vintage-rank-by-age:v1:${tour}:${playerKey}`, 'json');
        if (rankAge && typeof rankAge === 'object') return true;
    } catch { /* stored copy only */ }
    return false;
}

async function knownTournament(env, tour, tournamentKey) {
    try {
        const saved = await readTournaments(env, tour);
        if (saved?.rows?.some(row => String(row?.id ?? row?.tournamentKey) === tournamentKey)) return true;
    } catch { /* stored copy only */ }
    try {
        const draw = await readDraw(env, tour, tournamentKey);
        if (draw?.payload) return true;
    } catch { /* stored copy only */ }
    const year = new Date().getUTCFullYear();
    for (const y of [year - 1, year, year + 1]) {
        try {
            const cached = await cache.get(env, 'calendar-year', tour, String(y));
            const rows = Array.isArray(cached?.data) ? cached.data : (Array.isArray(cached?.data?.data) ? cached.data.data : []);
            if (rows.some(row => String(row?.id) === tournamentKey)) return true;
        } catch { /* stored copy only */ }
    }
    return false;
}

function parseOptionalDay(raw) {
    if (raw == null || String(raw).trim() === '') return null;
    const day = String(raw).trim();
    if (!ISO_DAY.test(day)) httpError(400, 'Invalid date. Expected YYYY-MM-DD.');
    return day;
}

function spanDays(start, stop) {
    const a = Date.parse(`${start}T00:00:00Z`);
    const b = Date.parse(`${stop}T00:00:00Z`);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return Infinity;
    return Math.abs(b - a) / 86_400_000;
}

function dateInWindow(day, now = new Date()) {
    const year = Number(String(day).slice(0, 4));
    return calendarYearInWindow(year, now) != null;
}

export async function guardPublicGet(request, env, pathname) {
    if (typeof caches !== 'undefined' && caches?.default && pathname !== '/api/h2h' && pathname !== '/api/predict') {
        const bucket = pathname.replace(/^\/api\//, '');
        await rateLimit(env, request, bucket, {
            retryAfter: true,
            message: (seconds) => `Too many requests. Try again in ${seconds}s.`,
        });
    }

    const params = new URL(request.url).searchParams;
    if (params.has('tour') || pathname.startsWith('/api/')) {
        if (params.get('tour') != null || [
            '/api/standings', '/api/calendar', '/api/tournaments', '/api/hub', '/api/livescore',
            '/api/fixtures', '/api/draws', '/api/vintage-roster',
            '/api/rankings-history',
        ].includes(pathname)) {
            parseTour(params.get('tour'));
        }
    }

    const tournamentKeyParam = params.get('tournamentKey');
    const keyed = tournamentKeyParam != null && /^\d{1,20}$/.test(String(tournamentKeyParam).trim());
    const tour = keyed
        ? parseTourForId(params.get('tour'))
        : parseTour(params.get('tour'));

    if (pathname === '/api/calendar' || pathname === '/api/fixtures') {
        const start = parseOptionalDay(params.get('dateStart'));
        const stop = parseOptionalDay(params.get('dateStop'));
        if ((start && !dateInWindow(start)) || (stop && !dateInWindow(stop))) {
            return { empty: true, data: emptyFor(pathname) };
        }
        if (start && stop && spanDays(start, stop) > MAX_DATE_SPAN_DAYS) {
            httpError(400, 'Invalid date range.');
        }
    }

    if (pathname === '/api/rankings-history' && params.get('date')) {
        const day = parseOptionalDay(params.get('date'));
        if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
            return { empty: true, data: emptyFor(pathname) };
        }
    }

    if (PLAYER_ROUTES.has(pathname)) {
        const keys = [params.get('playerKey')];
        for (const raw of keys) {
            if (raw == null || String(raw).trim() === '') httpError(400, 'playerKey is required');
            const key = String(raw).trim();
            if (pathname === '/api/player-vintage' || pathname === '/api/vintage-rank-by-age') {
                if (!/^(?:s\d{1,10}|\d{1,10})$/i.test(key)) httpError(400, 'Invalid playerKey.');
                if (/^s/i.test(key)) continue;
            } else if (pathname === '/api/player-ranking-history') {
                if (!/^(?:s\d{1,10}|\d{1,10})$/i.test(key)) httpError(400, 'Invalid playerKey.');
            } else if (!PLAYER_KEY_RE.test(key)) {
                httpError(400, 'Invalid playerKey.');
            }
            if (pathname === '/api/player-ranking-history') continue;
            if (!(await knownPlayer(env, tour, key))) {
                return { empty: true, data: emptyFor(pathname) };
            }
        }
    }

    if (TOURNAMENT_ROUTES.has(pathname) && params.get('tournamentKey') != null && String(params.get('tournamentKey')).trim() !== '') {
        const tournamentKey = parseTournamentKey(params.get('tournamentKey'), { required: pathname === '/api/draws' });
        if (tournamentKey && !(await knownTournament(env, tour, tournamentKey))) {
            return { empty: true, data: emptyFor(pathname) };
        }
    }

    if (pathname === '/api/draws') {
        parseTournamentKey(params.get('tournamentKey'), { required: true });
    }

    return null;
}

export { emptyFor };
