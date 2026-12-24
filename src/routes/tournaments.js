import { cache }                from '../cache.js';
import { usableTournaments }    from '../transforms/index.js';
import { EVENT_TYPES }          from '../config.js';
import { tagAsOf } from '../asOf.js';
import { parseTour } from '../security.js';
import { readApiTennisList, readTournaments } from '../d1Store.js';

function parseSurface(courtName) {
    if (!courtName) return '';
    const c = String(courtName).toLowerCase();
    if (c.includes('clay'))  return 'Clay';
    if (c.includes('grass')) return 'Grass';
    if (c.includes('carpet')) return 'Carpet';
    if (c.includes('hard')) return 'Hard';
    return String(courtName);
}

function mapStoredCalendarRow(row, tour) {
    if (!row || typeof row !== 'object') return null;
    const key = row.tournamentKey ?? row.id;
    const name = String(row.name || '').trim();
    if (key == null || String(key).trim() === '' || !name) return null;
    return {
        tournamentKey: String(key).trim(),
        name,
        eventTypeKey:  EVENT_TYPES[tour] || '',
        eventType:     tour,
        surface:       parseSurface(row.court?.name || row.surface),
    };
}

function calendarYearRows(payload) {
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload?.data)) return payload.data;
    return [];
}

async function readStoredCalendarTournaments(env, tour) {
    const saved = await readTournaments(env, tour);
    if (saved?.rows?.length) {
        const rows = usableTournaments(saved.rows.map(row => mapStoredCalendarRow(row, tour)).filter(Boolean));
        if (rows.length) return { rows, asOf: saved.asOf };
    }
    const year = String(new Date().getUTCFullYear());
    try {
        const cached = await cache.get(env, 'calendar-year', tour, year);
        const mapped = usableTournaments(
            calendarYearRows(cached?.data).map(row => mapStoredCalendarRow(row, tour)).filter(Boolean),
        );
        if (mapped.length) {
            return { rows: mapped, asOf: cached.cachedAt || cached.fetchedAt || '' };
        }
    } catch { /* D1 miss already handled */ }
    try {
        const stale = await cache.getStale(env, 'calendar-year', tour, year);
        const mapped = usableTournaments(
            calendarYearRows(stale?.data).map(row => mapStoredCalendarRow(row, tour)).filter(Boolean),
        );
        if (mapped.length) {
            return { rows: mapped, asOf: stale.cachedAt || stale.fetchedAt || '' };
        }
    } catch { /* empty below */ }
    return null;
}

async function serveStoredTournaments(env, tour) {
    const saved = await readApiTennisList(env, 'tournaments', tour);
    const lastGood = usableTournaments(saved?.rows);
    if (lastGood.length) return tagAsOf(lastGood, saved.asOf);

    const calendar = await readStoredCalendarTournaments(env, tour);
    if (calendar?.rows?.length) return tagAsOf(calendar.rows, calendar.asOf);

    try {
        const stale = await cache.getStale(env, 'tournaments', tour);
        const staleRows = usableTournaments(stale?.data);
        if (staleRows.length) {
            return tagAsOf(staleRows, stale.cachedAt || stale.fetchedAt);
        }
    } catch { /* empty list below */ }
    return [];
}

async function cachedTournaments(env, tour) {
    const cached = await cache.get(env, 'tournaments', tour);
    if (!cached) return null;
    const rows = usableTournaments(cached.data);
    return rows.length ? rows : null;
}

// GET /api/tournaments?tour=ATP|WTA
// A visit reads the stored list or the stored calendar. It does not call API-Tennis.
export async function handleTournaments(request, env) {
    const { searchParams } = new URL(request.url);
    const tour = parseTour(searchParams.get('tour'));

    const cached = await cachedTournaments(env, tour);
    if (cached) return cached;

    return serveStoredTournaments(env, tour);
}
