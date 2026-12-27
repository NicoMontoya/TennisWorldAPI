import { cache }    from '../cache.js';
import { TTL }      from '../config.js';
import { parseTour, rateLimit } from '../security.js';
import { readMatchLog, mergeMatches } from './playerMatches.js';
import { isWalkoverScore, meetingFromH2H, sameMeeting } from '../matchupStats.js';
import { readPairMatches } from '../matchupStore.js';
import { sortPair } from '../matchupStats.js';
import {
    parsePlayerKey,
    parseRoundParam,
    parseSurfaceParam,
    requireKnownPlayers,
} from '../storedPlayers.js';

// Ordered-pair Cache API namespace. Bump when H2H computation or match-log
// coverage changes so both A→B and B→A miss stale pre-import entries.
export const H2H_CACHE_VERSION = 'h2h-v13';

// GET /api/h2h?playerKeyA=47275&playerKeyB=33648&tour=ATP
//
// Public reads use stored or cached data only: H2H KV, match logs, matchup
// rows, and already-cached past matches / tournament maps. An anonymous
// request never calls RapidAPI.

// Round ID → display label (from API research)
const ROUND_LABELS = {
    0: 'Pre-Qualifying', 1: 'Q1', 2: 'Q2', 3: 'Q3',
    4: 'R1', 5: 'R2', 6: 'R3', 7: 'R4',
    8: 'Round Robin', 9: 'Quarterfinal', 10: 'Semifinal',
    11: 'Bronze Medal', 12: 'Final',
};

function roundLabel(id) {
    return ROUND_LABELS[id] ?? (id != null ? `Round ${id}` : '');
}

// ── Surface normalisation ──────────────────────────────────────────────────────

function normSurface(court) {
    if (!court) return null;
    const c = String(court).toLowerCase();
    if (c.includes('clay'))  return 'clay';
    if (c.includes('grass')) return 'grass';
    if (c.includes('hard'))  return 'hard';
    return null;
}

// Tournament map is shared with player-stats. Public H2H only reads a copy
// that is already stored; a miss leaves names empty rather than fetching.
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

function meetingFromMatchupRow(row, playerKeyA, playerKeyB) {
    const date = String(row.match_date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const winnerId = String(row.winner_id || '');
    if (winnerId !== String(playerKeyA) && winnerId !== String(playerKeyB)) return null;
    return {
        matchKey:       String(row.match_key || ''),
        tournamentKey:  '',
        tournamentName: row.event || '',
        surface:        row.surface || null,
        date,
        round:          row.round || '',
        player1Key:     String(playerKeyA),
        player1Name:    '',
        player2Key:     String(playerKeyB),
        player2Name:    '',
        winner:         winnerId === String(playerKeyA) ? 'First Player' : 'Second Player',
        finalResult:    row.score || '',
        setScores:      parseScore(row.score),
        status:         'Finished',
    };
}

function rowMatchesTour(rowTour, tour) {
    const value = String(rowTour || '').toUpperCase();
    if (tour === 'ATP') return value === 'ATP' || value === 'ATPCH';
    if (tour === 'WTA') return value === 'WTA' || value === 'WTACH';
    return false;
}

async function readMatchupMeetings(env, tour, playerKeyA, playerKeyB) {
    try {
        const [lo, hi] = sortPair(playerKeyA, playerKeyB);
        const rows = await readPairMatches(env, lo, hi);
        return (rows || [])
            .filter(row => rowMatchesTour(row?.tour, tour))
            .map(row => meetingFromMatchupRow(row, playerKeyA, playerKeyB))
            .filter(Boolean);
    } catch {
        // Matchup tables may be missing or empty until the import is run.
        return [];
    }
}

function noDataH2H() {
    return {
        h2hMatches: [],
        surfaceSplits: { all: { p1wins: 0, p2wins: 0 } },
        noData: true,
    };
}

// ── Score string parser ────────────────────────────────────────────────────────
// Handles "6-3 6-4", "6-3 6-4(5)", "6-3, 6-4", etc.

function parseScore(result) {
    if (!result || typeof result !== 'string') return [];
    return result.trim()
        .split(/[\s,]+/)
        .map(s => {
            const tbMatch = s.match(/\((\d+)\)$/);
            const tb      = tbMatch ? parseInt(tbMatch[1]) : null;
            const clean   = s.replace(/\(\d+\)$/, '');
            const parts   = clean.split('-');
            if (parts.length !== 2) return null;
            const p1 = parseInt(parts[0], 10);
            const p2 = parseInt(parts[1], 10);
            if (isNaN(p1) || isNaN(p2)) return null;
            return {
                p1, p2,
                tiebreak: tb != null ? { p1: Math.max(p1, p2), p2: tb } : null,
            };
        })
        .filter(Boolean);
}

// ── Match transform ────────────────────────────────────────────────────────────

function transformMatch(m, tournamentMap) {
    const tId = m.tournamentId ?? m.tournament?.id;
    const t   = (tId != null ? tournamentMap[tId] : null) || {};

    // Prefer map lookup; fall back to inline tournament object from the match
    const tournamentName = t.name   || m.tournament?.name || '';
    const mapped         = typeof t.surface === 'string' ? t.surface.toLowerCase() : '';
    const surface        = (mapped === 'hard' || mapped === 'clay' || mapped === 'grass')
        ? mapped
        : normSurface(m.tournament?.court?.name);

    return {
        matchKey:       String(m.id || ''),
        tournamentKey:  tId != null ? String(tId) : '',
        tournamentName,
        surface,
        date:           m.date ? m.date.split('T')[0] : '',
        round:          roundLabel(m.roundId),
        player1Key:     String(m.player1Id || ''),
        player1Name:    m.player1?.name || '',
        player2Key:     String(m.player2Id || ''),
        player2Name:    m.player2?.name || '',
        winner:         m.match_winner === m.player1Id ? 'First Player' : 'Second Player',
        finalResult:    m.result || '',
        setScores:      parseScore(m.result),
        status:         'Finished',
    };
}

// ── Surface splits transform ───────────────────────────────────────────────────
// rapidAPI.h2h returns [{court, player1wins, player2wins}] where player1
// corresponds to the first ID in the URL (playerKeyA).

function transformSurface(data) {
    const out = { all: { p1wins: 0, p2wins: 0 } };
    for (const row of (data || [])) {
        const surf = normSurface(row.court);
        const p1   = Number(row.player1wins) || 0;
        const p2   = Number(row.player2wins) || 0;
        if (!surf) {
            out.all.p1wins += p1;
            out.all.p2wins += p2;
            continue;
        }
        // Accumulate — multiple API rows can map to the same surface (e.g. Hard + I.hard → hard)
        if (!out[surf]) out[surf] = { p1wins: 0, p2wins: 0 };
        out[surf].p1wins += p1;
        out[surf].p2wins += p2;
        out.all.p1wins   += p1;
        out.all.p2wins   += p2;
    }
    return out;
}

// ── KV (Sackmann-backed) match-log → H2H transform ──────────────────────────────
// The live API only sees a player's last ~200 matches and only knows current-era
// players, so retired opponents never surface. The KV match log (seeded from Jeff
// Sackmann's full archive via /api/admin/import-matches) carries the COMPLETE career
// in the same playerKey namespace ('s'+SackmannId for retired players). We read A's
// log, keep meetings vs B, and orient each so player1 = A.

const SACK_ROUND = {
    F: 'Final', SF: 'Semifinal', QF: 'Quarterfinal',
    R16: 'Round of 16', R32: 'Round of 32', R64: 'Round of 64', R128: 'Round of 128',
    RR: 'Round Robin', BR: 'Bronze Medal', Q1: 'Q1', Q2: 'Q2', Q3: 'Q3', ER: 'Early Round',
};
const sackRound = code => SACK_ROUND[code] || code || '';

// Sackmann `score` is always winner-first. Orient to the log owner (player1): if the
// owner lost, swap games per set so p1 = owner's games. The tiebreak object carries
// {games, tbPoints} and buildScoreStr reads it symmetrically, so it needs no swap.
function orientSetScores(rawScore, ownerWon) {
    const sets = parseScore(rawScore);
    return ownerWon ? sets : sets.map(s => ({ p1: s.p2, p2: s.p1, tiebreak: s.tiebreak }));
}

function transformKVMatch(rec, playerKeyA, playerKeyB) {
    return {
        matchKey:       rec.matchKey || '',
        tournamentKey:  '',                         // Sackmann tourney ids aren't in the draws namespace
        tournamentName: rec.tournamentName || '',
        surface:        rec.surface || null,
        date:           rec.date || '',
        round:          sackRound(rec.round),
        player1Key:     String(playerKeyA),
        player1Name:    '',                         // UI labels from its own selected-player objects
        player2Key:     String(playerKeyB),
        player2Name:    rec.opponentName || '',
        winner:         rec.won ? 'First Player' : 'Second Player',
        finalResult:    rec.score || '',
        setScores:      orientSetScores(rec.score, rec.won),
        status:         'Finished',
    };
}

function meetingForCompare(match, eventStart) {
    const meeting = meetingFromH2H(match);
    if (meeting && eventStart) meeting.dateKind = 'eventStart';
    return meeting;
}

// Log rows first, then stored matchup rows, then the cached feed.
// A later row that is the same match is dropped.
function mergeH2HMatches(groups) {
    const kept = [];
    for (const group of groups) {
        for (const match of group.rows || []) {
            const incoming = meetingForCompare(match, group.eventStart);
            const hit = kept.find(existing => {
                const left = meetingForCompare(existing.match, existing.eventStart);
                return left && incoming && sameMeeting(left, incoming);
            });
            if (hit) {
                if (isWalkoverScore(hit.match.finalResult) || isWalkoverScore(match.finalResult)) {
                    hit.match.walkover = true;
                    if (!isWalkoverScore(hit.match.finalResult)) {
                        hit.match.finalResult = match.finalResult;
                    }
                }
                continue;
            }
            if (isWalkoverScore(match.finalResult)) match.walkover = true;
            kept.push({ match, eventStart: group.eventStart });
        }
    }
    return kept.map(row => row.match);
}

// Surface splits over the final merged set, from player A's perspective. p1 = A.
function computeSplits(matches, playerKeyA) {
    const keyA = String(playerKeyA);
    const out  = { all: { p1wins: 0, p2wins: 0 } };
    for (const m of matches) {
        if (isWalkoverScore(m.finalResult) || m.walkover === true) continue;
        const raw = m.surface ? String(m.surface).toLowerCase() : '';
        const surf = (raw === 'hard' || raw === 'clay' || raw === 'grass') ? raw : null;
        const aIsP1 = m.player1Key === keyA;
        const aWon  = aIsP1 ? m.winner === 'First Player' : m.winner === 'Second Player';
        if (surf) {
            if (!out[surf]) out[surf] = { p1wins: 0, p2wins: 0 };
            out[surf][aWon ? 'p1wins' : 'p2wins']++;
        }
        out.all[aWon ? 'p1wins' : 'p2wins']++;
    }
    return out;
}

// Stored H2H for a validated, known pair. Used by /api/h2h and /api/predict.
// Does not rate-limit (the public handler does) and never calls upstream.
export async function readStoredH2H(env, tour, playerKeyA, playerKeyB) {
    const cacheArgs = [H2H_CACHE_VERSION, tour, playerKeyA, playerKeyB];

    const cached = await cache.getEdge(...cacheArgs);
    if (cached) return cached.data;

    const pIdA = /^\d{1,10}$/.test(playerKeyA) ? Number(playerKeyA) : null;
    const pIdB = /^\d{1,10}$/.test(playerKeyB) ? Number(playerKeyB) : null;

    try {
        const [kvLog, kvLogB, pastA, pastB, tMap, matchupMeetings] = await Promise.all([
            readMatchLog(env, tour, playerKeyA).catch(() => []),
            readMatchLog(env, tour, playerKeyB).catch(() => []),
            readCachedPastMatches(env, tour, playerKeyA),
            readCachedPastMatches(env, tour, playerKeyB),
            readStoredTournamentMap(env, tour),
            readMatchupMeetings(env, tour, playerKeyA, playerKeyB),
        ]);

        const logAPresent = await matchLogStored(env, tour, playerKeyA);
        const logBPresent = await matchLogStored(env, tour, playerKeyB);
        const hadStoredSource = logAPresent || logBPresent
            || pastA != null || pastB != null
            || matchupMeetings.length > 0;

        let kvOpp = (kvLog || []).filter(m => String(m.opponentKey) === String(playerKeyB));
        let cutoff = (kvLog || []).reduce((mx, m) => (m.date > mx ? m.date : mx), '');

        if (!(kvLog || []).length || !kvOpp.length) {
            const fromB = (kvLogB || [])
                .filter(m => String(m.opponentKey) === String(playerKeyA))
                .map(m => ({
                    ...m,
                    opponentKey: String(playerKeyB),
                    opponentName: '',
                    won: !m.won,
                }));
            kvOpp = mergeMatches(kvOpp, fromB);
            cutoff = (kvLogB || []).reduce((mx, m) => (m.date > mx ? m.date : mx), cutoff);
        }

        const kvMatches = kvOpp.map(m => transformKVMatch(m, playerKeyA, playerKeyB));
        const seen = new Set(kvMatches.map(m => m.matchKey).filter(Boolean));

        const storedMeetings = [];
        for (const meeting of matchupMeetings) {
            if (meeting.matchKey && seen.has(meeting.matchKey)) continue;
            storedMeetings.push(meeting);
            if (meeting.matchKey) seen.add(meeting.matchKey);
        }

        const liveSource = pastA || pastB || [];
        const liveMatches = liveSource
            .filter(m =>
                (pIdA != null && pIdB != null && m.player1Id === pIdA && m.player2Id === pIdB) ||
                (pIdA != null && pIdB != null && m.player1Id === pIdB && m.player2Id === pIdA) ||
                (String(m.player1Id) === playerKeyA && String(m.player2Id) === playerKeyB) ||
                (String(m.player1Id) === playerKeyB && String(m.player2Id) === playerKeyA)
            )
            .map(m => transformMatch(m, tMap || {}))
            .filter(m => !cutoff || m.date > cutoff)
            .filter(m => !m.matchKey || !seen.has(m.matchKey));

        const h2hMatches = mergeH2HMatches([
            { rows: kvMatches, eventStart: true },
            { rows: storedMeetings, eventStart: true },
            { rows: liveMatches, eventStart: false },
        ]);

        if (!hadStoredSource) {
            return noDataH2H();
        }

        const data = {
            h2hMatches,
            surfaceSplits: computeSplits(h2hMatches, playerKeyA),
            noData: false,
        };

        await cache.setEdge(TTL.h2h, data, ...cacheArgs);
        return data;
    } catch (err) {
        const edge = await cache.getEdge(...cacheArgs);
        if (edge) return edge.data;
        throw err;
    }
}

async function matchLogStored(env, tour, playerKey) {
    if (!env?.TENNIS_CACHE || typeof env.TENNIS_CACHE.get !== 'function') return false;
    try {
        const raw = await env.TENNIS_CACHE.get(`tw:matches:v1:${tour}:${playerKey}`, { type: 'json' });
        return Array.isArray(raw);
    } catch {
        return false;
    }
}

// ── Route handler ──────────────────────────────────────────────────────────────

export async function handleH2H(request, env) {
    await rateLimit(env, request, 'h2h', {
        retryAfter: true,
        message: (seconds) => `Too many requests. Try again in ${seconds}s.`,
    });

    const { searchParams } = new URL(request.url);
    const tour = parseTour(searchParams.get('tour'));
    const playerKeyA = parsePlayerKey(searchParams.get('playerKeyA'), 'playerKeyA');
    const playerKeyB = parsePlayerKey(searchParams.get('playerKeyB'), 'playerKeyB');
    parseSurfaceParam(searchParams.get('surface'));
    parseRoundParam(searchParams.get('round'));

    if (playerKeyA === playerKeyB) {
        throw Object.assign(new Error('playerKeyA and playerKeyB must be different'), { status: 400 });
    }

    await requireKnownPlayers(env, tour, playerKeyA, playerKeyB);
    return readStoredH2H(env, tour, playerKeyA, playerKeyB);
}
