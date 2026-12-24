import { cache }    from '../cache.js';
import { rapidAPI } from '../apiClient.js';
import { TTL }      from '../config.js';
import { officialRankingDate } from './playerRankHistory.js';
import { tagAsOf } from '../asOf.js';
import { readStandings, rememberStandings } from '../d1Store.js';

// GET /api/standings?tour=ATP|WTA
// Returns all players currently ranked (with ATP/WTA points), sorted by rank.
// Uses pageSize=2000 to get the full list, then filters to the latest ranking date.
export async function handleStandings(request, env) {
    const { searchParams } = new URL(request.url);
    const tour = (searchParams.get('tour') || 'ATP').toUpperCase();

    const cached = await cache.get(env, 'standings2', tour);
    if (cached) return cached.data;

    return refreshStandings(env, tour);
}

export async function refreshStandings(env, tourRaw) {
    const tour = String(tourRaw || 'ATP').toUpperCase();
    try {
        // Page the full ranking list (the endpoint caps ~201/page, so a single
        // pageSize=2000 call silently returned only the top 201). rankingsPaged
        // walks pageNo to ~2000 so deep live players (draw qualifiers etc.) are covered.
        const raw      = await rapidAPI.rankingsPaged(env, tour);
        const allItems = raw?.data || [];

        // The ranking feed's official week is the row `date` field (ISO
        // timestamp, same value rankingsAtDate filters as RankingDate).
        // There is no separate rankingDate on the upstream row. A missing
        // date stays null — it is not replaced with the request's run date.
        const latestDate = allItems.reduce((best, i) => {
            if (!i.date) return best;
            return !best || i.date > best ? i.date : best;
        }, '');

        const items = latestDate
            ? allItems.filter(i => i.date === latestDate)
            : allItems;

        const data = mapStandings(items, tour);

        try { await rememberStandings(env, tour, data, { replace: true }); } catch { /* last-good is best-effort */ }
        await cache.set(env, TTL.standings, data, 'standings2', tour);
        return data;
    } catch {
        return serveStoredStandings(env, tour);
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

async function serveStoredStandings(env, tour) {
    const saved = await readStandings(env, tour);
    if (saved?.hadRows) return tagAsOf(saved.rows, saved.asOf);
    try {
        const stale = await cache.getStale(env, 'standings2', tour);
        if (Array.isArray(stale?.data)) return tagAsOf(stale.data, stale.cachedAt || stale.fetchedAt);
    } catch { /* empty list below */ }
    return [];
}
