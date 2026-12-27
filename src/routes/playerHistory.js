import { cache } from '../cache.js';
import { rapidAPI } from '../apiClient.js';
import { matchesFromLog, readMatchLog } from './playerMatches.js';
import { parseTour, rateLimit } from '../security.js';
import {
    addSurfaceResult,
    emptySurfaceSplit,
    historyWithUnknownSurfaces,
    loadSurfaceContext,
    resolveMatchSurface,
    surfaceScopeForYear,
    tournamentInfoFor,
} from '../surfaceResolve.js';

// GET /api/player-history?tour=ATP|WTA&playerKey=47275
//
// Returns year-by-year match stats built from the player's last 500 matches.
// Used by the player profile page for the Season Performance chart and career table.
//
// Season shape:
//   { year, wins, losses, winPct, titles, hard:{wins,losses}, clay:{wins,losses}, grass:{wins,losses}, unknown:{wins,losses} }
// hard + clay + grass + unknown equals wins + losses. A match whose surface
// cannot be read from stored calendars, the match payload, the match log, or
// a stable event name is counted in unknown, never silently as hard.
//
// Caching: 12h — changes only after a match is played. Empty seasons are not
// written to KV. No matches, or a thrown upstream error, is an edge-only miss:
// 10 min for an empty list, a 4xx, or an error body; 2 min for a 5xx, 429,
// timeout, or unknown status. A capped refill serves the previous season
// totals with surfaces moved to unknown rather than an empty career table.
// Tour and playerKey are checked before any cache read or upstream call.
// playerKey is 1–10 digits. Rate limit bucket: player-history (fail closed).
//
// player-history-v5 tightens the log join. Older history keys are not reused.
// The computed payload is stored with setEdge so a public request does not
// write KV. Surface lookup does not fetch extra seasons.

export const PLAYER_HISTORY_CACHE_VERSION = 'player-history-v5';
const LEGACY_HISTORY_CACHE_VERSION = 'player-history-v1';

const TTL_HISTORY  = 12 * 60 * 60;
const TTL_MISS          = 10 * 60;
const TTL_UPSTREAM_MISS =  2 * 60;

const PLAYER_KEY_RE = /^\d{1,10}$/;

function httpError(status, message) {
    throw Object.assign(new Error(message), { status });
}

function parsePlayerKey(raw) {
    if (raw == null || String(raw).trim() === '') httpError(400, 'playerKey is required');
    const playerKey = String(raw).trim();
    if (!PLAYER_KEY_RE.test(playerKey)) httpError(400, 'Invalid playerKey.');
    return playerKey;
}

// 4xx (not 429) and an error body (2xx) stay for 10 minutes. 5xx, 429, a timeout,
// and any status we cannot read are 2 minutes so a blip can recover.
function upstreamMissTtl(err) {
    const status = Number(err?.status);
    if (!Number.isInteger(status)) return TTL_UPSTREAM_MISS;
    if (status === 429 || status >= 500) return TTL_UPSTREAM_MISS;
    if ((status >= 400 && status < 500) || (status >= 200 && status < 300)) return TTL_MISS;
    return TTL_UPSTREAM_MISS;
}

const MAIN_TOUR_RANK_ID = 2;

async function readLegacyHistory(env, tour, playerKey) {
    for (const version of [LEGACY_HISTORY_CACHE_VERSION, 'player-history-v2', 'player-history-v3', 'player-history-v4']) {
        const fresh = await cache.get(env, version, tour, playerKey);
        if (fresh?.data?.seasons?.length) return fresh.data;
        const stale = await cache.getStale(env, version, tour, playerKey);
        if (stale?.data?.seasons?.length) return stale.data;
    }
    return null;
}

async function staleHistoryFallback(env, tour, playerKey) {
    const edge = await cache.getEdge(PLAYER_HISTORY_CACHE_VERSION, tour, playerKey);
    if (edge?.data?.seasons?.length) return edge.data;
    const current = await cache.getStale(env, PLAYER_HISTORY_CACHE_VERSION, tour, playerKey);
    if (current?.data?.seasons?.length) return current.data;
    const legacy = await readLegacyHistory(env, tour, playerKey);
    if (legacy) return historyWithUnknownSurfaces(legacy);
    return null;
}

export async function handlePlayerHistory(request, env) {
    await rateLimit(env, request, 'player-history');

    const { searchParams } = new URL(request.url);
    const tour      = parseTour(searchParams.get('tour'));
    const playerKey = parsePlayerKey(searchParams.get('playerKey'));

    const miss = await cache.getEdge('player-history-miss', tour, playerKey);
    if (miss?.data?.miss === true) return { seasons: [], careerTitles: 0 };

    const cacheKey = [PLAYER_HISTORY_CACHE_VERSION, tour, playerKey];
    const cached   = await cache.getEdge(...cacheKey);
    if (cached) return cached.data;

    const pid = Number(playerKey);

    // Matches decide whether this key is a player. An empty list is not a KV
    // write, and stored calendars are not read for that miss.
    let matches = [];
    let upstreamEmpty = false;
    if (env?.PUBLIC_READ) {
        const cachedMatches = await cache.get(env, 'player-past-matches-200', tour, playerKey);
        matches = Array.isArray(cachedMatches?.data)
            ? cachedMatches.data
            : matchesFromLog(playerKey, await readMatchLog(env, tour, playerKey));
        if (!matches.length) {
            const fallback = await staleHistoryFallback(env, tour, playerKey);
            if (fallback) return fallback;
            return { seasons: [], careerTitles: 0 };
        }
    } else try {
        const raw = await rapidAPI.playerPastMatches(env, tour, playerKey, 500);
        matches = raw?.data || [];
        if (!matches.length) upstreamEmpty = true;
    } catch (e) {
        console.error(`[player-history] past-matches failed for ${tour}/${playerKey}:`, e.message);
        const fallback = await staleHistoryFallback(env, tour, playerKey);
        if (fallback) return fallback;
        await cache.setEdge(upstreamMissTtl(e), { miss: true }, 'player-history-miss', tour, playerKey);
        return { seasons: [], careerTitles: 0 };
    }

    if (!matches.length) {
        if (upstreamEmpty) {
            await cache.setEdge(TTL_MISS, { miss: true }, 'player-history-miss', tour, playerKey);
        }
        return { seasons: [], careerTitles: 0 };
    }

    const [surfaceCtx, titlesResult] = await Promise.allSettled([
        loadSurfaceContext(env, tour, playerKey),
        env?.PUBLIC_READ ? Promise.resolve({ data: [] }) : rapidAPI.playerTitles(env, tour, playerKey),
    ]);

    const context   = surfaceCtx.status === 'fulfilled' ? surfaceCtx.value : { playerKey };
    const titlesRaw = titlesResult.status  === 'fulfilled' ? (titlesResult.value?.data || []) : [];

    // Career total titles (no per-year breakdown from this endpoint)
    const careerTitles = titlesRaw
        .filter(t => (t.tourRankId ?? 99) >= MAIN_TOUR_RANK_ID)
        .reduce((sum, t) => sum + (Number(t.titlesWon) || 0), 0);

    // ── Group matches by year ─────────────────────────────────────────────────
    const byYear = {};

    for (const m of matches) {
        if (!m.date) continue;
        const year = new Date(m.date).getFullYear();

        if (!byYear[year]) {
            byYear[year] = {
                year,
                wins: 0, losses: 0,
                titles: 0,
                ...emptySurfaceSplit(),
                surfaceScope: surfaceScopeForYear(year),
                unknownMatches: [],
            };
        }

        const s    = byYear[year];
        const won  = m.match_winner === pid || String(m.match_winner) === playerKey;
        const surf = resolveMatchSurface(m, context);
        const tInfo = tournamentInfoFor(m, context);

        if (won) s.wins++; else s.losses++;
        addSurfaceResult(s, surf, won);
        if (!surf) {
            s.unknownMatches.push({
                date: String(m.date).slice(0, 10),
                tournament: m.tournament?.name || tInfo?.name || '',
                roundId: m.roundId ?? null,
                opponentKey: String(
                    (String(m.player1Id) === playerKey ? m.player2Id : m.player1Id) ?? '',
                ),
                result: m.result || '',
            });
        }

        // Count titles: won a Final (roundId 12) in a main-tour+ tournament
        const rankId = tInfo?.rankId ?? null;
        if (won && m.roundId === 12 && (rankId === null || rankId >= MAIN_TOUR_RANK_ID)) {
            s.titles++;
        }
    }

    // ── Build sorted seasons array (most-recent first) ────────────────────────
    const seasons = Object.values(byYear)
        .map(s => ({
            ...s,
            winPct: (s.wins + s.losses) > 0
                ? Math.round((s.wins / (s.wins + s.losses)) * 100)
                : null,
        }))
        .sort((a, b) => b.year - a.year);

    const data = { seasons, careerTitles };

    if (seasons.length) {
        await cache.setEdge(TTL_HISTORY, data, ...cacheKey);
    }

    return data;
}
