// ===================================
// TennisWorld — /api/predict route
// ===================================
// GET /api/predict?playerKeyA=&playerKeyB=&tour=&surface=&round=
//
// Public reads use stored or cached standings, past-match stats, and H2H.
// An anonymous request never calls RapidAPI or the live route handlers.
// Missing stored signals return an explicit no-data payload instead of a
// model estimate built from empty inputs.

import { cache }            from '../cache.js';
import { predict, MODEL_CONFIG } from '../predict/model.js';
import { parseTour, rateLimit } from '../security.js';
import { readStoredH2H }    from './h2h.js';
import { isWalkoverScore }  from '../matchupStats.js';
import {
    parsePlayerKey,
    parseRoundParam,
    parseSurfaceParam,
    readStoredStandings,
    requireKnownPlayers,
} from '../storedPlayers.js';

const PREDICT_TTL = 6 * 60 * 60; // 6h — refreshes well within rank/surface cadence

function badRequest(message) {
    const err = new Error(message);
    err.status = 400;
    return err;
}

function noDataPredict() {
    return {
        probA: null,
        probB: null,
        confidence: 'low',
        drivers: [],
        modelVersion: MODEL_CONFIG.version,
        partial: true,
        noData: true,
    };
}

function normSurface(court) {
    if (!court) return null;
    const c = String(court).toLowerCase();
    if (c.includes('clay'))  return 'clay';
    if (c.includes('grass')) return 'grass';
    if (c.includes('hard'))  return 'hard';
    return null;
}

async function readCachedPastMatches(env, tour, playerKey) {
    try {
        const cached = await cache.get(env, 'player-past-matches-200', tour, playerKey);
        if (Array.isArray(cached?.data)) return cached.data;
    } catch { /* stored copy only */ }
    try {
        const stale = await cache.getStale(env, 'player-past-matches-200', tour, playerKey);
        if (Array.isArray(stale?.data)) return stale.data;
    } catch { /* stored copy only */ }
    return null;
}

async function readStoredTournamentMap(env, tour) {
    try {
        const cached = await cache.get(env, 'tournament-map-v6', tour);
        if (cached?.data && typeof cached.data === 'object') return cached.data;
    } catch { /* stored copy only */ }
    try {
        const stale = await cache.getStale(env, 'tournament-map-v6', tour);
        if (stale?.data && typeof stale.data === 'object') return stale.data;
    } catch { /* stored copy only */ }
    return {};
}

// Surface stats from already-cached past matches. A miss is null, not a fetch.
async function readStoredPlayerStats(env, tour, playerKey) {
    const stored = await readCachedPastMatches(env, tour, playerKey);
    if (!stored) return null;
    // A walkover was not played, so it is not form on any surface.
    const matches = stored.filter(m => !isWalkoverScore(m?.result));
    const pid = /^\d{1,10}$/.test(playerKey) ? Number(playerKey) : null;
    const tMap = await readStoredTournamentMap(env, tour);
    const currentYear = new Date().getFullYear();
    const seasonMatches = matches.filter(m =>
        m.date && new Date(m.date).getFullYear() === currentYear
    );
    const wins = seasonMatches.filter(m => {
        const w = m.match_winner;
        return w === pid || String(w) === playerKey;
    }).length;
    const winPct = seasonMatches.length > 0
        ? Math.round((wins / seasonMatches.length) * 100)
        : null;
    const surface = { hard: { wins: 0, losses: 0 }, clay: { wins: 0, losses: 0 }, grass: { wins: 0, losses: 0 } };
    for (const m of matches) {
        const tId = m.tournamentId ?? m.tournament?.id;
        const tInfo = tId != null ? tMap[tId] : null;
        const mapped = typeof tInfo?.surface === 'string' ? tInfo.surface.toLowerCase() : '';
        const surf = (mapped === 'hard' || mapped === 'clay' || mapped === 'grass')
            ? mapped
            : normSurface(m.tournament?.court?.name);
        if (!surf || !surface[surf]) continue;
        const won = m.match_winner === pid || String(m.match_winner) === playerKey;
        if (won) surface[surf].wins++; else surface[surf].losses++;
    }
    return { winPct, surface };
}

function surfaceFraction(stats, surface) {
    if (!stats) return null;
    const split = stats.surface?.[surface];
    if (split) {
        const total = (split.wins || 0) + (split.losses || 0);
        if (total >= 1) return split.wins / total;
    }
    if (typeof stats.winPct === 'number') return stats.winPct / 100;
    return null;
}

function canonicalCacheParts(tour, keyA, keyB, surface, round) {
    const [lo, hi] = [String(keyA), String(keyB)].sort();
    const flipped  = lo !== String(keyA);
    return { parts: ['predict-v3', MODEL_CONFIG.version, tour, lo, hi, surface || 'any', round || 'any'], flipped };
}

function flipResult(r) {
    return {
        ...r,
        probA: r.probB,
        probB: r.probA,
    };
}

export async function handlePredict(request, env) {
    await rateLimit(env, request, 'predict', {
        retryAfter: true,
        message: (seconds) => `Too many requests. Try again in ${seconds}s.`,
    });

    const { searchParams } = new URL(request.url);
    const tour       = parseTour(searchParams.get('tour'));
    const playerKeyA = parsePlayerKey(searchParams.get('playerKeyA'), 'playerKeyA');
    const playerKeyB = parsePlayerKey(searchParams.get('playerKeyB'), 'playerKeyB');
    const surface    = parseSurfaceParam(searchParams.get('surface'));
    const round      = parseRoundParam(searchParams.get('round'));

    if (playerKeyA === playerKeyB) {
        throw badRequest('playerKeyA and playerKeyB must be different');
    }

    const known = await requireKnownPlayers(env, tour, playerKeyA, playerKeyB);
    const surfaceForModel = surface || 'hard';

    const { parts, flipped } = canonicalCacheParts(tour, playerKeyA, playerKeyB, surface, round);
    const cached = await cache.getEdge(...parts);
    if (cached) {
        return flipped ? flipResult(cached.data) : cached.data;
    }

    const [standings, statsA, statsB, h2h] = await Promise.all([
        readStoredStandings(env, tour),
        readStoredPlayerStats(env, tour, playerKeyA),
        readStoredPlayerStats(env, tour, playerKeyB),
        readStoredH2H(env, tour, playerKeyA, playerKeyB),
    ]);

    const rankList = Array.isArray(standings) ? standings : [];
    const rowA = rankList.find(r => String(r.playerKey) === String(playerKeyA)) || known.a;
    const rowB = rankList.find(r => String(r.playerKey) === String(playerKeyB)) || known.b;

    const rankA = rowA?.rank ?? null;
    const rankB = rowB?.rank ?? null;
    const surfaceWinPctA = surfaceFraction(statsA, surfaceForModel);
    const surfaceWinPctB = surfaceFraction(statsB, surfaceForModel);
    const allSplit = h2h && h2h.noData !== true ? (h2h?.surfaceSplits?.all || null) : null;
    const h2hPresent = !!(allSplit && ((allSplit.p1wins || 0) + (allSplit.p2wins || 0) > 0));

    const hasStoredSignal = rankA != null || rankB != null
        || surfaceWinPctA != null || surfaceWinPctB != null
        || h2hPresent;

    if (!hasStoredSignal) {
        return noDataPredict();
    }

    const modelInput = {
        rankA,
        rankB,
        surfaceWinPctA,
        surfaceWinPctB,
        h2hWinsA: h2hPresent ? allSplit.p1wins : null,
        h2hWinsB: h2hPresent ? allSplit.p2wins : null,
        nameA: rowA?.name || 'Player A',
        nameB: rowB?.name || 'Player B',
    };

    const result = { ...predict(modelInput), noData: false };

    const canonical = flipped ? flipResult(result) : result;
    await cache.setEdge(PREDICT_TTL, canonical, ...parts);

    return result;
}
