import { cache }    from '../cache.js';
import { rapidAPI } from '../apiClient.js';
import { parseTourForId, parseTournamentKey } from '../security.js';
import { DRAWS_CACHE_RESOURCE } from '../officialDraw.js';
import { tagAsOf } from '../asOf.js';
import { stampFetchedAt } from '../fetchedAt.js';
import { readDraw } from '../d1Store.js';
import { buildDrawPayload, drawOrderFields, storeBuiltDraw } from '../drawBuild.js';

export { drawOrderFields };

// standings2 is the same entry /api/standings reads. Rows are
// { playerKey, rank }. rankingsPaged rows are { player: { id }, position }.
async function loadRankMap(env, tour) {
    const cached = await cache.get(env, 'standings2', tour);
    let rows = Array.isArray(cached?.data) ? cached.data : [];
    if (!rows.length) {
        // Primary standings2 can expire while the no-TTL stale copy remains.
        // Use that before paying for up to 10 rankings pages.
        const stale = await cache.getStale(env, 'standings2', tour);
        if (Array.isArray(stale?.data) && stale.data.length) rows = stale.data;
    }
    if (rows.length) {
        return new Map(rows.map(r => [Number(r.playerKey), r.rank]));
    }
    const rankData = await rapidAPI.rankingsPaged(env, tour);
    const rankList = rankData?.data || [];
    return new Map(rankList.map(r => [r.player?.id, r.position]));
}

// GET /api/draws?tournamentKey=XXXX&tour=ATP|WTA
// tournamentKey is the new RapidAPI tournament id. Query `season` is ignored.
// The official-draw record is the year on the match dates, not the query.
// One cache entry per tournament id: ['draws14', tournamentKey, tour].
export async function handleDraws(request, env) {
    const { searchParams } = new URL(request.url);
    const tournamentKey = parseTournamentKey(searchParams.get('tournamentKey'), { required: true });
    const tour = parseTourForId(searchParams.get('tour'));

    const cacheKey = [DRAWS_CACHE_RESOURCE, tournamentKey, tour];
    const cached   = await cache.get(env, ...cacheKey);
    if (cached) return stampFetchedAt(cached.data, cached.fetchedAt);

    if (env?.PUBLIC_READ) return serveStoredDraw(env, cacheKey, tournamentKey, tour);

    // ── Fetch results, fixtures, and tournament info in parallel ─────────────
    let resultsData, fixturesData, infoData;
    try {
        [resultsData, fixturesData, infoData] = await Promise.all([
            rapidAPI.tournamentResults(env, tour, tournamentKey),
            rapidAPI.tournamentFixtures(env, tour, tournamentKey),
            rapidAPI.tournamentInfo(env, tour, tournamentKey).catch(() => null),
        ]);
    } catch {
        return serveStoredDraw(env, cacheKey, tournamentKey, tour);
    }

    let rankMap = new Map();
    try {
        rankMap = await loadRankMap(env, tour);
    } catch (_) {
        rankMap = new Map();
    }

    const result = await buildDrawPayload(env, tour, tournamentKey, {
        resultsData,
        fixturesData,
        infoData,
        rankMap,
    });
    return storeBuiltDraw(env, tour, tournamentKey, result);
}

async function serveStoredDraw(env, cacheKey, tournamentKey, tour) {
    const saved = await readDraw(env, tour, tournamentKey);
    if (saved?.payload) return stampFetchedAt(tagAsOf(saved.payload, saved.asOf), saved.asOf);
    try {
        const stale = await cache.getStale(env, ...cacheKey);
        if (stale?.data) return stampFetchedAt(tagAsOf(stale.data, stale.cachedAt || stale.fetchedAt), stale.fetchedAt);
    } catch { /* empty draw below */ }
    return {
        tournamentKey,
        name: '',
        totalMatches: 0,
        rounds: [],
    };
}
