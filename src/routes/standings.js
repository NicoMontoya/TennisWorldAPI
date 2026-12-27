import { cache }    from '../cache.js';
import { rapidAPI } from '../apiClient.js';
import { TTL }      from '../config.js';
import { officialRankingDate } from './playerRankHistory.js';
import { tagAsOf } from '../asOf.js';
import { parseTour } from '../security.js';
import { readStandings, rememberStandings } from '../d1Store.js';

// GET /api/standings?tour=ATP|WTA
// Public reads serve KV or the stored D1 rows. They never call upstream.
// The scheduled job is the only refresh path.

const REFRESH_BACKOFF_SEC = 24 * 60 * 60;

function refreshMissKey(tour) {
    return `standings-refresh-miss:${tour}`;
}

export async function handleStandings(request, env) {
    const { searchParams } = new URL(request.url);
    const tour = parseTour(searchParams.get('tour'));
    return serveStoredStandings(env, tour, { allowPrimary: true });
}

export async function refreshStandings(env, tourRaw) {
    const tour = parseTour(tourRaw);

    const cached = await cache.get(env, 'standings2', tour);
    if (cached?.data) return cached.data;

    const missed = await cache.getEdge(refreshMissKey(tour));
    if (missed?.data?.miss) return serveStoredStandings(env, tour, { allowPrimary: false });

    try {
        // rankingsPaged requests pageSize=200. The feed still returns about
        // 201 rows per page and stops at 10 pages, or sooner on an empty page
        // or a page that adds no new positions.
        const raw      = await rapidAPI.rankingsPaged(env, tour);
        const allItems = raw?.data || [];

        const latestDate = allItems.reduce((best, i) => {
            if (!i.date) return best;
            return !best || i.date > best ? i.date : best;
        }, '');

        const items = latestDate
            ? allItems.filter(i => i.date === latestDate)
            : allItems;

        const data = mapStandings(items, tour);
        if (!data.length) {
            await cache.setEdge(REFRESH_BACKOFF_SEC, { miss: true }, refreshMissKey(tour));
            return serveStoredStandings(env, tour, { allowPrimary: false });
        }

        try { await rememberStandings(env, tour, data, { replace: true }); } catch { /* last-good is best-effort */ }
        await cache.set(env, TTL.standings, data, 'standings2', tour);
        return data;
    } catch {
        await cache.setEdge(REFRESH_BACKOFF_SEC, { miss: true }, refreshMissKey(tour));
        return serveStoredStandings(env, tour, { allowPrimary: false });
    }
}

export function mapStandings(items, tour) {
    return (items || [])
        .filter(r => r.player?.id)
        .map(r => ({
            rank:      r.position                  || 0,
            movement:  r.player?.progress > 0 ? 1 : r.player?.progress < 0 ? -1 : 0,
            playerKey: String(r.player.id),
            name:      r.player?.name              || '',
            country:   r.player?.country?.name     || r.player?.countryAcr || '',
            birthday:  r.player?.birthday          || null,
            points:    r.point                     || 0,
            rankingDate: officialRankingDate(r.date),
            tour,
        }))
        .sort((a, b) => a.rank - b.rank);
}

async function serveStoredStandings(env, tour, { allowPrimary = true } = {}) {
    if (allowPrimary) {
        try {
            const cached = await cache.get(env, 'standings2', tour);
            if (Array.isArray(cached?.data)) {
                return tagAsOf(cached.data, cached.cachedAt || cached.fetchedAt);
            }
        } catch { /* stored copy below */ }
    }
    const saved = await readStandings(env, tour);
    if (saved?.hadRows) return tagAsOf(saved.rows, saved.asOf);
    try {
        const stale = await cache.getStale(env, 'standings2', tour);
        if (Array.isArray(stale?.data)) return tagAsOf(stale.data, stale.cachedAt || stale.fetchedAt);
    } catch { /* empty list below */ }
    return [];
}
