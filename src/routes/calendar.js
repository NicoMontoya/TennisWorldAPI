import { getCalendarYear } from '../calendarYear.js';
import { parseTour } from '../security.js';
import { tagAsOf } from '../asOf.js';
import { readFixtureMinDates, readFixtures, readTournaments } from '../d1Store.js';
import { withEffectiveStart } from '../effectiveStart.js';
import { isMainTourTier } from '../transforms/matchstatLive.js';

// court.name → surface label
function parseSurface(courtName) {
    if (!courtName) return 'Hard';
    const c = courtName.toLowerCase();
    if (c.includes('clay'))  return 'Clay';
    if (c.includes('grass')) return 'Grass';
    if (c.includes('carpet'))return 'Carpet';
    return 'Hard';
}

// Derive tournament status relative to today
function deriveStatus(startDateStr) {
    if (!startDateStr) return 'upcoming';
    const start   = new Date(startDateStr);
    const now     = new Date();
    const msSince = now - start;
    const daysSince = msSince / 86_400_000;
    if (daysSince < 0)  return 'upcoming';
    if (daysSince < 14) return 'live';      // rough: tournament window ≈ 1–2 weeks
    return 'completed';
}

// Tier priority: lower = more important (shown first)
const TIER_ORDER = {
    'Grand Slam':      1,
    'ATP Masters 1000':2, 'WTA 1000': 2,
    'ATP 500':         3, 'WTA 500':  3,
    'ATP 250':         4, 'WTA 250':  4,
    'Finals':          4,
};
function tierPriority(tier) {
    if (!tier) return 99;
    for (const [key, val] of Object.entries(TIER_ORDER)) {
        if (tier.includes(key)) return val;
    }
    return tier.includes('Challenger') ? 5 : 9; // Challenger=5, Future/ITF=9
}

function pageRows(page) {
    return page?.data || (Array.isArray(page) ? page : []);
}

// Main-tour week (or requested window) from raw calendar rows.
export function shapeCalendar(allTournaments, dateStart, dateStop) {
    const rangeStart = new Date(dateStart + 'T00:00:00Z');
    const rangeStop  = new Date(dateStop  + 'T23:59:59Z');
    const MAX_DURATION_MS = 21 * 86_400_000;

    const filtered = (allTournaments || []).filter(t => {
        const startRaw = t?.date || t?.startDate;
        if (!startRaw) return false;
        if (!isMainTourTier(t.tier || t.rank?.name, t.name)) return false;
        const start = new Date(startRaw);
        const end   = new Date(start.getTime() + MAX_DURATION_MS);
        return start <= rangeStop && end >= rangeStart;
    });

    const tournaments = filtered.map(t => {
        const startRaw = t.date || t.startDate;
        const status = deriveStatus(startRaw);
        return {
            tournamentKey: String(t.id),
            name:          t.name || '',
            surface:       parseSurface(t.court?.name),
            season:        new Date(startRaw || Date.now()).getFullYear(),
            startDate:     startRaw ? String(startRaw).split('T')[0] : '',
            endDate:       '',
            status,
            tier:          t.tier || '',
            country:       t.coutry?.name  || '',
            countryCode:   t.coutry?.acronym || '',
            finished:      status === 'completed' ? 1 : 0,
            live:          status === 'live'      ? 1 : 0,
            upcoming:      status === 'upcoming'  ? 1 : 0,
            totalMatches:  t.draw_size || 0,
        };
    });

    tournaments.sort((a, b) => {
        const ta = tierPriority(a.tier), tb = tierPriority(b.tier);
        if (ta !== tb) return ta - tb;
        if (a.status === 'live' && b.status !== 'live') return -1;
        if (b.status === 'live' && a.status !== 'live') return 1;
        return (b.startDate || '').localeCompare(a.startDate || '');
    });

    return tournaments;
}

function weekWindow(searchParams) {
    let dateStart = searchParams.get('dateStart');
    let dateStop  = searchParams.get('dateStop');
    if (!dateStart || !dateStop) {
        const today     = new Date();
        const dayOfWeek = today.getDay();
        const monday    = new Date(today);
        monday.setDate(today.getDate() - ((dayOfWeek + 6) % 7));
        const sunday = new Date(monday);
        sunday.setDate(monday.getDate() + 6);
        dateStart = monday.toISOString().split('T')[0];
        dateStop  = sunday.toISOString().split('T')[0];
    }
    return { dateStart, dateStop };
}

// GET /api/calendar?tour=ATP|WTA&dateStart=YYYY-MM-DD&dateStop=YYYY-MM-DD
// The body is still the filtered week (or the requested window). The upstream
// read is the shared yearly cache; dateStart/dateStop are applied in memory
// and are not part of any cache key. A failed or hard-stopped pull serves the
// last D1 copy (then the KV stale year) with asOf, or [] when nothing was stored.
export async function handleCalendar(request, env) {
    const { searchParams } = new URL(request.url);
    const tour = parseTour(searchParams.get('tour'));
    const { dateStart, dateStop } = weekWindow(searchParams);

    const startYear = Number(String(dateStart).slice(0, 4));
    const stopYear  = Number(String(dateStop).slice(0, 4));
    const years     = [...new Set([startYear, stopYear])];

    let pages = [];
    try {
        pages = await Promise.all(years.map(y => getCalendarYear(env, tour, y)));
    } catch (err) {
        if (err?.status === 400) throw err;
        return serveStoredCalendar(env, tour, dateStart, dateStop, []);
    }

    if (pages.some(page => page?.source === 'stale')) {
        return serveStoredCalendar(env, tour, dateStart, dateStop, pages);
    }

    const merged = pages.flatMap(pageRows);
    if (!merged.length) return serveStoredCalendar(env, tour, dateStart, dateStop, pages);
    return shapeCalendar(await withStoredFixtureStarts(env, tour, merged, dateStart, dateStop), dateStart, dateStop);
}

async function withStoredFixtureStarts(env, tour, rows, dateStart, dateStop) {
    let fixtures = [];
    try {
        const saved = await readFixtures(env, { tour, dateStart, dateStop });
        if (saved?.rows) fixtures = saved.rows;
    } catch { /* calendar dates stay as stored */ }
    try {
        const ids = (rows || []).map(row => row?.id ?? row?.tournamentKey);
        const mins = await readFixtureMinDates(env, tour, ids);
        for (const [tournamentKey, date] of mins) fixtures.push({ tournamentKey, date });
    } catch { /* earliest stored day is optional */ }
    return (rows || []).map(row => withEffectiveStart(row, fixtures));
}

async function serveStoredCalendar(env, tour, dateStart, dateStop, pages) {
    const saved = await readTournaments(env, tour);
    if (saved?.hadRows) {
        return tagAsOf(shapeCalendar(await withStoredFixtureStarts(env, tour, saved.rows, dateStart, dateStop), dateStart, dateStop), saved.asOf);
    }
    const staleRows = (pages || []).flatMap(pageRows);
    if (staleRows.length) {
        const asOf = (pages || []).map(page => page?.fetchedAt).filter(Boolean).sort().at(-1);
        const shaped = shapeCalendar(await withStoredFixtureStarts(env, tour, staleRows, dateStart, dateStop), dateStart, dateStop);
        return asOf ? tagAsOf(shaped, asOf) : shaped;
    }
    return [];
}
