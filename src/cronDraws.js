import { cache } from './cache.js';
import { rapidAPI } from './apiClient.js';
import { TTL } from './config.js';
import { readDraw, readTournaments, rememberDraw } from './d1Store.js';
import { fixtureTier } from './transforms/fixtureTier.js';
import { DRAWS_CACHE_RESOURCE } from './officialDraw.js';

const DAY_MS = 86_400_000;
const DRAW_CALLS = 2;
const ROUND_NAME = {
    12: 'Final',
    10: 'Semi-finals',
    9: 'Quarter-finals',
    7: 'Round of 16',
    6: 'Round of 32',
    5: 'Round of 64',
    4: 'Round of 128',
    8: 'Round Robin',
    11: 'Bronze Play-off',
};

function utcDay(now) {
    return now.toISOString().slice(0, 10);
}

function weekWindow(now) {
    const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const mondayOffset = (now.getUTCDay() + 6) % 7;
    const start = day - mondayOffset * DAY_MS;
    return { start, end: start + 7 * DAY_MS - 1 };
}

function eventBounds(item) {
    const start = Date.parse(item?.date || item?.startDate || '');
    if (!Number.isFinite(start)) return null;
    const slam = /\bgrand slam\b|\baustralian open\b/i.test(`${item?.name || ''} ${item?.tier || ''}`);
    return { start, end: start + (slam ? 14 : 8) * DAY_MS };
}

function isTourEvent(item) {
    return fixtureTier({
        tournamentName: item?.name || item?.tournamentName,
        rankName: item?.tier || item?.rank?.name,
        rankId: item?.rankId ?? item?.rank?.id,
    }) === 'tour';
}

function calendarRows(cached) {
    const data = cached?.data;
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.data)) return data.data;
    return [];
}

async function storedCalendar(env, tour, now) {
    const rows = [];
    try {
        const saved = await readTournaments(env, tour);
        if (saved?.rows) rows.push(...saved.rows);
    } catch { /* D1 miss */ }
    const year = now.getUTCFullYear();
    for (const y of [year - 1, year, year + 1]) {
        try {
            const cached = await cache.get(env, 'calendar-year', tour, String(y));
            rows.push(...calendarRows(cached));
        } catch { /* cache miss */ }
        try {
            const stale = await cache.getStale(env, 'calendar-year', tour, String(y));
            rows.push(...calendarRows(stale));
        } catch { /* no stale */ }
    }
    return rows;
}

export function weekTourEvents(items, now = new Date()) {
    const week = weekWindow(now);
    const seen = new Set();
    const out = [];
    for (const item of items || []) {
        const id = item?.id ?? item?.tournamentKey;
        if (id == null || id === '' || seen.has(String(id))) continue;
        if (!isTourEvent(item)) continue;
        const bounds = eventBounds(item);
        if (!bounds) continue;
        if (bounds.start > week.end || bounds.end < week.start) continue;
        seen.add(String(id));
        out.push({ id: String(id), name: item.name || item.tournamentName || '' });
    }
    return out;
}

function drawHasFinal(payload) {
    const rounds = payload?.rounds;
    if (!Array.isArray(rounds)) return false;
    return rounds.some(round => /final/i.test(round?.round || '')
        && (round.matches || []).some(match => match?.winner && !match?.synthetic));
}

function drawRefreshKey(tour, tournamentKey) {
    return ['draw-refresh', tour, tournamentKey];
}

async function refreshedToday(env, tour, tournamentKey, now) {
    try {
        const mark = await cache.get(env, ...drawRefreshKey(tour, tournamentKey));
        return mark?.data?.day === utcDay(now);
    } catch {
        return false;
    }
}

async function markRefreshed(env, tour, tournamentKey, now) {
    try {
        await cache.set(env, 36 * 60 * 60, { day: utcDay(now) }, ...drawRefreshKey(tour, tournamentKey), { skipStale: true });
    } catch { /* cron marker is best-effort */ }
}

function shapeDraw(tour, tournamentKey, name, resultsData, fixturesData) {
    const completed = resultsData?.data?.singles || [];
    const upcoming = (fixturesData?.data || []).filter(row =>
        !row?.player1?.name?.includes('/') && !row?.player2?.name?.includes('/'),
    );
    const rounds = {};
    const add = (match, winner) => {
        const roundId = match.roundId;
        if (roundId == null) return;
        if (!rounds[roundId]) rounds[roundId] = { round: ROUND_NAME[roundId] || `Round ${roundId}`, order: roundId, matches: [] };
        rounds[roundId].matches.push({
            matchKey: String(match.id),
            player1Name: match.player1?.name || '',
            player1Key: String(match.player1Id || ''),
            player2Name: match.player2?.name || '',
            player2Key: String(match.player2Id || ''),
            winner,
            date: match.date || null,
            tournamentName: name,
            eventType: `${tour} Singles`,
        });
    };
    for (const match of completed) {
        const won = match.match_winner;
        add(match, won ? (won === match.player1Id ? 'player1' : 'player2') : null);
    }
    for (const match of upcoming) add(match, null);
    const list = Object.values(rounds);
    return {
        tournamentKey: String(tournamentKey),
        name: name || '',
        totalMatches: completed.length,
        rounds: list,
        finalDone: list.some(round => /final/i.test(round.round) && round.matches.some(match => match.winner)),
    };
}

// Cron-only. Public routes do not call this. Two feed calls per draw:
// results and fixtures. Tournament info is skipped; the calendar name is enough.
export async function warmWeekDraws(env, now, budgetLeft) {
    let left = Math.max(0, Math.floor(Number(budgetLeft) || 0));
    let used = 0;
    const tours = ['ATP', 'WTA'];
    for (const tour of tours) {
        const events = weekTourEvents(await storedCalendar(env, tour, now), now);
        for (const event of events) {
            if (left < DRAW_CALLS) return { used, left };
            const saved = await readDraw(env, tour, event.id);
            if (saved?.payload && drawHasFinal(saved.payload)) continue;
            if (await refreshedToday(env, tour, event.id, now)) continue;
            let resultsData;
            let fixturesData;
            try {
                resultsData = await rapidAPI.tournamentResults(env, tour, event.id);
                fixturesData = await rapidAPI.tournamentFixtures(env, tour, event.id);
            } catch {
                used += DRAW_CALLS;
                left -= DRAW_CALLS;
                continue;
            }
            used += DRAW_CALLS;
            left -= DRAW_CALLS;
            const completed = resultsData?.data?.singles || [];
            const upcoming = fixturesData?.data || [];
            if (!completed.length && !upcoming.length) {
                await markRefreshed(env, tour, event.id, now);
                continue;
            }
            const payload = shapeDraw(tour, event.id, event.name, resultsData, fixturesData);
            try { await rememberDraw(env, tour, event.id, payload); } catch { /* last-good is best-effort */ }
            try { await cache.set(env, TTL.fixtures, payload, DRAWS_CACHE_RESOURCE, event.id, tour); } catch { /* cache is fail-soft */ }
            await markRefreshed(env, tour, event.id, now);
        }
    }
    return { used, left };
}

export const DRAW_REFRESH_CALLS = DRAW_CALLS;
