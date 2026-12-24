import { cache }                from '../cache.js';
import { apiTennis }            from '../apiClient.js';
import { transformTournaments } from '../transforms/index.js';
import { TTL, EVENT_TYPES }     from '../config.js';
import { tagAsOf } from '../asOf.js';
import { readApiTennisList, rememberApiTennisList } from '../d1Store.js';

function usableTournaments(rows) {
    return (Array.isArray(rows) ? rows : []).filter(row => {
        const key = String(row?.tournamentKey || '').trim();
        const name = String(row?.name || '').trim();
        return key && name;
    });
}

// GET /api/tournaments?tour=ATP|WTA
export async function handleTournaments(request, env) {
    const { searchParams } = new URL(request.url);
    const tour = (searchParams.get('tour') || 'ATP').toUpperCase();

    const cached = await cache.get(env, 'tournaments', tour);
    const cachedRows = usableTournaments(cached?.data);
    if (cachedRows.length) return cachedRows;

    if (env?.PUBLIC_READ) return serveStoredTournaments(env, tour);

    try {
        const raw  = await apiTennis.tournaments(env, EVENT_TYPES[tour]);
        const data = usableTournaments(transformTournaments(raw));
        if (!data.length) return serveStoredTournaments(env, tour);
        try { await rememberApiTennisList(env, 'tournaments', tour, data); } catch { /* last-good is best-effort */ }
        await cache.set(env, TTL.tournaments, data, 'tournaments', tour);
        return data;
    } catch {
        return serveStoredTournaments(env, tour);
    }
}

async function serveStoredTournaments(env, tour) {
    const saved = await readApiTennisList(env, 'tournaments', tour);
    const savedRows = usableTournaments(saved?.rows);
    if (savedRows.length) return tagAsOf(savedRows, saved.asOf);
    try {
        const stale = await cache.getStale(env, 'tournaments', tour);
        const staleRows = usableTournaments(stale?.data);
        if (staleRows.length) {
            return tagAsOf(staleRows, stale.cachedAt || stale.fetchedAt);
        }
    } catch { /* empty list below */ }
    return [];
}
