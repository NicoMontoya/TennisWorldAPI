import { cache }                from '../cache.js';
import { apiTennis }            from '../apiClient.js';
import { transformTournaments, usableTournaments } from '../transforms/index.js';
import { TTL, EVENT_TYPES }     from '../config.js';
import { tagAsOf } from '../asOf.js';
import { parseTour } from '../security.js';
import { readApiTennisList, readTournaments, rememberApiTennisList } from '../d1Store.js';

const HOLD_RESOURCE = 'tournaments-hold';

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

async function fillHoldActive(env, tour) {
    try {
        const edge = await cache.getEdge(HOLD_RESOURCE, tour);
        if (edge?.data?.hold === 'error') return true;
    } catch { /* fall through to the blank hold */ }
    try {
        const held = await cache.get(env, HOLD_RESOURCE, tour);
        return held?.data?.hold === 'blank';
    } catch {
        return false;
    }
}

async function writeFillHold(env, tour, kind) {
    try {
        if (kind === 'error') {
            await cache.setEdge(TTL.tournamentsError, { hold: 'error' }, HOLD_RESOURCE, tour);
            return;
        }
        await cache.set(env, TTL.tournaments, { hold: 'blank' }, HOLD_RESOURCE, tour, { skipStale: true });
    } catch { /* stored copies still serve */ }
}

async function clearFillHold(env, tour) {
    try { await cache.deleteEdge(HOLD_RESOURCE, tour); } catch { /* next good cache hit is enough */ }
    try { await cache.invalidate(env, HOLD_RESOURCE, tour); } catch { /* next good cache hit is enough */ }
}

// GET /api/tournaments?tour=ATP|WTA
export async function handleTournaments(request, env) {
    const { searchParams } = new URL(request.url);
    const tour = parseTour(searchParams.get('tour'));

    const cached = await cachedTournaments(env, tour);
    if (cached) return cached;
    // Unusable cache rows are ignored on later visits.

    if (await fillHoldActive(env, tour)) {
        return serveStoredTournaments(env, tour);
    }

    try {
        const raw  = await apiTennis.tournaments(env, EVENT_TYPES[tour]);
        const data = transformTournaments(raw);
        if (data.length) {
            try { await rememberApiTennisList(env, 'tournaments', tour, data); } catch { /* last-good is best-effort */ }
            await cache.set(env, TTL.tournaments, data, 'tournaments', tour);
            await clearFillHold(env, tour);
            return data;
        }
        await writeFillHold(env, tour, 'blank');
    } catch {
        await writeFillHold(env, tour, 'error');
    }

    return serveStoredTournaments(env, tour);
}
