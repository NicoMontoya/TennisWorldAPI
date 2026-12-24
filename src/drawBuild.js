import { cache } from './cache.js';
import { TTL } from './config.js';
import { assignSlotOrder } from './bracketSlots.js';
import { DRAWS_CACHE_RESOURCE, readOfficialDraw } from './officialDraw.js';
import { readDraw, rememberDraw } from './d1Store.js';

export const ROUND = {
    12: { name: 'Final', order: 1 },
    10: { name: 'Semi-finals', order: 2 },
    9: { name: 'Quarter-finals', order: 3 },
    7: { name: 'Round of 16', order: 4 },
    6: { name: 'Round of 32', order: 5 },
    5: { name: 'Round of 64', order: 6 },
    4: { name: 'Round of 128', order: 7 },
    8: { name: 'Round Robin', order: 1.5 },
    11: { name: 'Bronze Play-off', order: 1.5 },
};

export function parseScore(result) {
    if (!result) return [];
    return result.trim().split(/\s+/);
}

export function stripPhantomFixtures(rounds) {
    const eliminated = new Set();
    const isReal = k => k != null && k !== '' && k !== 'null' && k !== 'undefined';

    const earliestFirst = rounds.slice().sort((a, b) => b.order - a.order);
    for (const round of earliestFirst) {
        const completedPlayers = new Set();
        for (const m of round.matches) {
            if (!m.winner) continue;
            if (isReal(m.player1Key)) completedPlayers.add(String(m.player1Key));
            if (isReal(m.player2Key)) completedPlayers.add(String(m.player2Key));
        }
        round.matches = round.matches.filter(m => {
            if (m.winner || m.isLive) return true;
            const p1 = String(m.player1Key), p2 = String(m.player2Key);
            if ((isReal(p1) && eliminated.has(p1)) || (isReal(p2) && eliminated.has(p2))) return false;
            if ((isReal(p1) && completedPlayers.has(p1)) || (isReal(p2) && completedPlayers.has(p2))) return false;
            return true;
        });
        for (const m of round.matches) {
            if (m.winner === 'player1' && isReal(m.player2Key)) eliminated.add(String(m.player2Key));
            if (m.winner === 'player2' && isReal(m.player1Key)) eliminated.add(String(m.player1Key));
        }
    }
    return rounds.filter(r => r.matches.length > 0);
}

export function drawSeason(rounds) {
    for (const r of rounds || []) {
        for (const m of r.matches || []) {
            const y = String(m.date || '').slice(0, 4);
            if (/^\d{4}$/.test(y)) return y;
        }
    }
    return '';
}

export function drawOrderFields(rounds) {
    const slotOrderVerified = !!(rounds && rounds.some(r => r.slotOrderVerified === true));
    const slotOrderMismatch = !!(rounds && rounds.some(r => r.slotOrderMismatch === true));
    const fields = { slotOrderVerified };
    if (slotOrderMismatch) fields.slotOrderMismatch = true;
    if (slotOrderVerified && rounds.slotOrderVerification) {
        fields.slotOrderVerification = rounds.slotOrderVerification;
    }
    return fields;
}

export function drawFinalDone(rounds) {
    return (rounds || []).some(round => Number(round?.roundId) === 12
        && (round.matches || []).some(match => match?.winner && !match?.synthetic));
}

export function drawCacheTtl(rounds) {
    const allMatches = (rounds || []).flatMap(r => r.matches || []);
    const anyLive = allMatches.some(m => m.isLive);
    const anyDecided = allMatches.some(m => m.winner && !m.synthetic);
    const finalDone = drawFinalDone(rounds);
    if (anyLive) return TTL.drawsLive;
    if (anyDecided && !finalDone) return 10 * 60;
    if (!anyDecided) return 60 * 60;
    return TTL.fixtures;
}

export function drawRichness(payload) {
    let score = 0;
    for (const round of payload?.rounds || []) {
        if (round?.slotOrderVerified) score += 5;
        for (const match of round?.matches || []) {
            if (match?.setScores?.length) score += 2;
            if (match?.player1Seed || match?.player2Seed) score += 1;
            if (match?.player1Rank || match?.player2Rank) score += 1;
            if (match?.status) score += 1;
            if (match?.slotIndex != null) score += 1;
        }
    }
    if (payload?.slotOrderVerified) score += 10;
    return score;
}

export function shouldReplaceDraw(previous, next) {
    if (!previous) return true;
    if (previous.slotOrderVerified && !next?.slotOrderVerified) return false;
    if (previous.slotOrderVerified && next?.slotOrderVerified
        && JSON.stringify(previous.rounds) !== JSON.stringify(next.rounds)
        && drawRichness(next) < drawRichness(previous)) {
        return false;
    }
    return drawRichness(next) >= drawRichness(previous);
}

export async function buildDrawPayload(env, tour, tournamentKey, { resultsData, fixturesData, infoData, rankMap }) {
    const completedMatches = resultsData?.data?.singles || [];
    const upcomingMatches = (fixturesData?.data || []).filter(f =>
        !f.player1?.name?.includes('/') && !f.player2?.name?.includes('/'),
    );
    const seedMap = new Map();
    for (const f of upcomingMatches) {
        if (f.seed1 && f.player1Id) seedMap.set(f.player1Id, parseInt(f.seed1, 10));
        if (f.seed2 && f.player2Id) seedMap.set(f.player2Id, parseInt(f.seed2, 10));
    }
    const tournamentName = infoData?.data?.name || '';

    function transformMatch(m) {
        const p1Id = m.player1Id;
        const p2Id = m.player2Id;
        const won = m.match_winner;
        const winner = won ? (won === p1Id ? 'player1' : 'player2') : null;
        return {
            matchKey: String(m.id),
            player1Name: m.player1?.name || '',
            player1Key: String(p1Id),
            player2Name: m.player2?.name || '',
            player2Key: String(p2Id),
            winner,
            setScores: parseScore(m.result),
            round: ROUND[m.roundId]?.name || `Round ${m.roundId}`,
            roundId: m.roundId,
            status: winner ? 'Finished' : 'Not Started',
            isLive: false,
            date: m.date || null,
            player1Rank: rankMap?.get(Number(p1Id)) || null,
            player2Rank: rankMap?.get(Number(p2Id)) || null,
            player1Seed: seedMap.get(p1Id) || null,
            player2Seed: seedMap.get(p2Id) || null,
            eventType: `${tour} Singles`,
            tournamentName,
        };
    }

    const transformed = [
        ...completedMatches.map(m => transformMatch(m)),
        ...upcomingMatches.map(m => transformMatch(m)),
    ];
    const roundMap = {};
    for (const f of transformed) {
        const ri = f.roundId;
        if (!ROUND[ri]) continue;
        if (!roundMap[ri]) roundMap[ri] = { round: f.round, roundId: ri, order: ROUND[ri].order, matches: [] };
        roundMap[ri].matches.push(f);
    }
    const stripped = stripPhantomFixtures(
        Object.values(roundMap)
            .sort((a, b) => a.order - b.order)
            .filter(r => r.matches.length > 0),
    );
    const season = drawSeason(stripped);
    const officialRecord = await readOfficialDraw(env, tour, tournamentKey, season);
    const rounds = assignSlotOrder(stripped, tour, tournamentName, officialRecord);
    return {
        tournamentKey,
        name: tournamentName,
        totalMatches: completedMatches.length,
        rounds,
        ...drawOrderFields(rounds),
    };
}

export async function storeBuiltDraw(env, tour, tournamentKey, payload) {
    const saved = await readDraw(env, tour, tournamentKey);
    if (saved?.payload?.slotOrderVerified) return saved.payload;
    if (!shouldReplaceDraw(saved?.payload, payload)) return saved.payload;
    const cacheKey = [DRAWS_CACHE_RESOURCE, tournamentKey, tour];
    try { await rememberDraw(env, tour, tournamentKey, payload); } catch { /* last-good is best-effort */ }
    try { await cache.set(env, drawCacheTtl(payload.rounds), payload, ...cacheKey); } catch { /* cache is fail-soft */ }
    return payload;
}
