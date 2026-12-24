import { cache } from './cache.js';
import { rapidAPI } from './apiClient.js';
import { TTL } from './config.js';
import { parseTour } from './security.js';
import { rememberTournaments } from './d1Store.js';

// Full-year tournament calendar, shared by livescore, hub, /api/calendar,
// the cron warm, and (for in-window seasons) the player tournament maps.
// One RapidAPI calendar() per tour+year, then 24h on KV and the edge.
// The key is only a tour that passed parseTour and a 4-digit year inside
// the current year ±1. Anything else throws 400 before a cache read or write.

export const CALENDAR_YEAR_TTL = 24 * 60 * 60;
// Empty or failed next-year answers stay off the 24h year key. Six hours
// matches the cron, so a newly published season is picked up the same day
// without retrying on every request.
export const NEXT_YEAR_MISS_TTL = 6 * 60 * 60;
const KEY = 'calendar-year';
const MISS_KEY = 'calendar-year-miss';

function httpError(status, message) {
    throw Object.assign(new Error(message), { status });
}

function utcYear(now) {
    return now.getUTCFullYear();
}

function isNextYear(year, now) {
    return Number(year) === utcYear(now) + 1;
}

/** Years livescore and hub need around New Year: previous in January, next in December. */
export function calendarYearsAround(now = new Date()) {
    const year = utcYear(now);
    const month = now.getUTCMonth();
    const years = [];
    if (month === 0) years.push(year - 1);
    years.push(year);
    if (month === 11) years.push(year + 1);
    return years;
}

/** Cron fills this season and the next so December rollover needs no code change. */
export function calendarYearsToWarm(now = new Date()) {
    const year = utcYear(now);
    return [year, year + 1];
}

/** 'YYYY' when year is four digits and within now's calendar year ±1, else null. */
export function calendarYearInWindow(yearRaw, now = new Date()) {
    const year = String(yearRaw ?? '').trim();
    if (!/^\d{4}$/.test(year)) return null;
    const current = utcYear(now);
    const n = Number(year);
    if (n < current - 1 || n > current + 1) return null;
    return year;
}

async function nextYearMissFresh(env, tour, year) {
    try {
        const miss = await cache.get(env, MISS_KEY, tour, year);
        return !!(miss?.data);
    } catch {
        return false;
    }
}

async function rememberNextYearMiss(env, tour, year) {
    try {
        await cache.set(env, NEXT_YEAR_MISS_TTL, { empty: true }, MISS_KEY, tour, year, { skipStale: true });
    } catch { /* miss backoff is best-effort */ }
}

export async function getCalendarYear(env, tourRaw, yearRaw, now = new Date()) {
    const tour = parseTour(tourRaw);
    const year = calendarYearInWindow(yearRaw, now);
    if (!year) httpError(400, 'Invalid year. Expected the current year ±1.');

    const cached = await cache.get(env, KEY, tour, year);
    if (cached?.data) return cached.data;

    const nextYear = isNextYear(year, now);
    if (nextYear && await nextYearMissFresh(env, tour, year)) {
        const stale = await cache.getStale(env, KEY, tour, year);
        if (stale?.data && typeof stale.data === 'object') {
            return {
                ...stale.data,
                source: 'stale',
                fetchedAt: stale.cachedAt || null,
            };
        }
        return { data: [] };
    }

    try {
        const cal = await rapidAPI.calendar(env, tour, year);
        const rows = Array.isArray(cal?.data) ? cal.data : (Array.isArray(cal) ? cal : []);
        const payload = { data: rows };
        // An empty upstream page must not pin a blank year for 24h. A short
        // edge miss lets the next fill try again without a KV write.
        if (!rows.length) {
            if (nextYear) await rememberNextYearMiss(env, tour, year);
            else await cache.setEdge(TTL.edgeMiss, payload, KEY, tour, year);
            return payload;
        }
        try {
            await rememberTournaments(env, tour, rows, { replace: true, year });
        } catch {
            console.warn('[d1] calendar write skipped');
        }
        await cache.set(env, CALENDAR_YEAR_TTL, payload, KEY, tour, year);
        return payload;
    } catch (err) {
        const stale = await cache.getStale(env, KEY, tour, year);
        if (stale?.data && typeof stale.data === 'object') {
            return {
                ...stale.data,
                source: 'stale',
                fetchedAt: stale.cachedAt || null,
            };
        }
        // A failed next-year pull must not fail the current season sitting
        // beside it, and must not retry on every request.
        if (nextYear) {
            await rememberNextYearMiss(env, tour, year);
            return { data: [] };
        }
        throw err;
    }
}

// Tournament maps and the vintage tier map also need seasons older than
// current ±1. Those years stay on calendar() and never mint a calendar-year
// key. In-window years share getCalendarYear. A bad tour still 400s — the
// fallback is only for a year outside the window.
export function calendarYearFor(env, tour, year, now = new Date()) {
    if (!calendarYearInWindow(year, now)) return rapidAPI.calendar(env, tour, year);
    return getCalendarYear(env, tour, year, now);
}
