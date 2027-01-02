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
    const kept = decidedMatches(previous).every(({ roundId, match }) =>
        (next?.rounds || []).some(round => Number(round.roundId) === roundId
            && (round.matches || []).some(item => sameMatch(item, match) && item.winner)));
    if (!kept) return false;
    if (previous.slotOrderVerified && next?.slotOrderVerified) {
        return drawRichness(next) >= drawRichness(previous) || decidedMatches(next).length > decidedMatches(previous).length;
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

function sameMatch(a, b) {
    if (a?.matchKey && b?.matchKey && String(a.matchKey) === String(b.matchKey)) return true;
    const pair = match => [String(match?.player1Key || ''), String(match?.player2Key || '')].sort().join(':');
    return pair(a) === pair(b) && pair(a) !== ':';
}

function decidedMatches(payload) {
    const out = [];
    for (const round of payload?.rounds || []) {
        for (const match of round.matches || []) {
            if (match?.winner && !match?.synthetic) out.push({ roundId: Number(round.roundId), match });
        }
    }
    return out;
}

// Keep every stored winner when a later feed answer omits it.
export function mergeStoredResults(previous, next) {
    if (!previous?.rounds?.length || !next) return next;
    const rounds = (next.rounds || []).map(round => ({
        ...round,
        matches: [...(round.matches || [])],
    }));
    const byRound = new Map(rounds.map(round => [Number(round.roundId), round]));
    for (const { roundId, match } of decidedMatches(previous)) {
        let round = byRound.get(roundId);
        if (!round) {
            const source = (previous.rounds || []).find(item => Number(item.roundId) === roundId);
            round = {
                round: source?.round || match.round,
                roundId,
                order: source?.order,
                matches: [],
            };
            rounds.push(round);
            byRound.set(roundId, round);
        }
        const found = round.matches.find(item => sameMatch(item, match));
        if (!found) {
            round.matches.push({ ...match });
            continue;
        }
        if (!found.winner) {
            found.winner = match.winner;
            found.setScores = match.setScores || found.setScores;
            found.status = match.status || 'Finished';
            found.isLive = false;
        }
    }
    const totalMatches = rounds.reduce(
        (sum, round) => sum + (round.matches || []).filter(match => match?.winner && !match?.synthetic).length,
        0,
    );
    return { ...next, rounds, totalMatches };
}

function keepOfficialOrder(previous, next) {
    if (!previous?.slotOrderVerified) return next;
    if (next?.slotOrderVerified) {
        return {
            ...next,
            slotOrderVerified: true,
            slotOrderVerification: next.slotOrderVerification || previous.slotOrderVerification,
        };
    }
    const rounds = (previous.rounds || []).map(round => ({
        ...round,
        slotOrderVerified: true,
        matches: (round.matches || []).map(old => {
            const freshRound = (next?.rounds || []).find(item => Number(item.roundId) === Number(round.roundId));
            const fresh = (freshRound?.matches || []).find(item => sameMatch(item, old));
            if (!fresh) return old;
            return {
                ...old,
                winner: fresh.winner || old.winner,
                setScores: fresh.setScores?.length ? fresh.setScores : old.setScores,
                status: fresh.winner || old.winner ? 'Finished' : (fresh.status || old.status),
                isLive: fresh.winner || old.winner ? false : !!fresh.isLive,
                date: fresh.date || old.date,
                player1Rank: fresh.player1Rank ?? old.player1Rank,
                player2Rank: fresh.player2Rank ?? old.player2Rank,
                player1Seed: fresh.player1Seed ?? old.player1Seed,
                player2Seed: fresh.player2Seed ?? old.player2Seed,
            };
        }),
    }));
    for (const round of next?.rounds || []) {
        if (rounds.some(item => Number(item.roundId) === Number(round.roundId))) continue;
        rounds.push(round);
    }
    rounds.sort((a, b) => (a.order || 0) - (b.order || 0));
    return {
        ...previous,
        rounds,
        totalMatches: rounds.reduce(
            (sum, round) => sum + (round.matches || []).filter(match => match?.winner && !match?.synthetic).length,
            0,
        ),
        slotOrderVerified: true,
        slotOrderVerification: previous.slotOrderVerification,
        name: previous.name || next?.name,
    };
}

export async function storeBuiltDraw(env, tour, tournamentKey, payload) {
    const result = await storeBuiltDrawConfirmed(env, tour, tournamentKey, payload);
    return result.payload;
}

// confirmed is true only when this call left D1 holding the draw: either the
// write landed, or the stored copy was already current and no write was needed.
// A KV miss does not clear confirmed when the D1 write succeeded.
export async function storeBuiltDrawConfirmed(env, tour, tournamentKey, payload) {
    const saved = await readDraw(env, tour, tournamentKey);
    const merged = keepOfficialOrder(saved?.payload, mergeStoredResults(saved?.payload, payload));
    if (!shouldReplaceDraw(saved?.payload, merged)) {
        return { payload: saved.payload, confirmed: !!saved?.payload, written: 0 };
    }
    const cacheKey = [DRAWS_CACHE_RESOURCE, tournamentKey, tour];
    const fetchedAt = new Date().toISOString();
    let written = 0;
    try {
        const result = await rememberDraw(env, tour, tournamentKey, merged, fetchedAt);
        written = Number(result?.written) || 0;
    } catch { /* last-good is best-effort */ }
    try { await cache.set(env, drawCacheTtl(merged.rounds), merged, ...cacheKey, { fetchedAt }); } catch { /* cache is fail-soft */ }
    return { payload: merged, confirmed: written > 0, written };
}
