import { cache } from './cache.js';
import { rapidAPI } from './apiClient.js';
import { readDraw, readTournaments } from './d1Store.js';
import { fixtureTier } from './transforms/fixtureTier.js';
import { buildDrawPayload, drawFinalDone, storeBuiltDraw } from './drawBuild.js';
import { FEED_LIMITS, markFetched } from './feedBudget.js';

const DAY_MS = 86_400_000;
export const DRAW_REFRESH_CALLS = 3;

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
            rows.push(...calendarRows(await cache.get(env, 'calendar-year', tour, String(y))));
        } catch { /* cache miss */ }
        try {
            rows.push(...calendarRows(await cache.getStale(env, 'calendar-year', tour, String(y))));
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

function drawRefreshKey(tour, tournamentKey) {
    return ['draw-refresh', tour, tournamentKey];
}

async function lastRefreshAt(env, tour, tournamentKey) {
    try {
        const mark = await cache.get(env, ...drawRefreshKey(tour, tournamentKey));
        return mark?.data?.at || '';
    } catch {
        return '';
    }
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
        await cache.set(
            env,
            36 * 60 * 60,
            { day: utcDay(now), at: now.toISOString() },
            ...drawRefreshKey(tour, tournamentKey),
            { skipStale: true },
        );
    } catch { /* cron marker is best-effort */ }
}

async function cachedRankMap(env, tour) {
    const cached = await cache.get(env, 'standings2', tour);
    let rows = Array.isArray(cached?.data) ? cached.data : [];
    if (!rows.length) {
        const stale = await cache.getStale(env, 'standings2', tour);
        if (Array.isArray(stale?.data)) rows = stale.data;
    }
    return new Map(rows.map(r => [Number(r.playerKey), r.rank]));
}

export async function warmWeekDraws(env, now, budgetLeft = FEED_LIMITS.drawsAndResults) {
    let left = Math.max(0, Math.floor(Number(budgetLeft) || 0));
    let used = 0;
    const queue = [];
    for (const tour of ['ATP', 'WTA']) {
        const events = weekTourEvents(await storedCalendar(env, tour, now), now);
        for (const event of events) {
            queue.push({
                tour,
                ...event,
                last: await lastRefreshAt(env, tour, event.id),
            });
        }
    }
    queue.sort((a, b) => String(a.last).localeCompare(String(b.last)) || a.tour.localeCompare(b.tour));

    for (const event of queue) {
        if (left < DRAW_REFRESH_CALLS) break;
        const saved = await readDraw(env, event.tour, event.id);
        if (saved?.payload && drawFinalDone(saved.payload.rounds)) continue;
        if (saved?.payload?.slotOrderVerified) continue;
        if (await refreshedToday(env, event.tour, event.id, now)) continue;

        let resultsData;
        let fixturesData;
        let infoData;
        try {
            resultsData = await rapidAPI.tournamentResults(env, event.tour, event.id);
            used += 1;
            left -= 1;
            fixturesData = await rapidAPI.tournamentFixtures(env, event.tour, event.id);
            used += 1;
            left -= 1;
            infoData = await Promise.resolve(rapidAPI.tournamentInfo(env, event.tour, event.id)).catch(() => null);
            used += 1;
            left -= 1;
        } catch {
            used += 1;
            left -= 1;
            continue;
        }

        const completed = resultsData?.data?.singles || [];
        const upcoming = fixturesData?.data || [];
        if (!completed.length && !upcoming.length) {
            await markRefreshed(env, event.tour, event.id, now);
            continue;
        }
        const rankMap = await cachedRankMap(env, event.tour);
        const payload = await buildDrawPayload(env, event.tour, event.id, {
            resultsData,
            fixturesData,
            infoData: infoData || { data: { name: event.name } },
            rankMap,
        });
        await storeBuiltDraw(env, event.tour, event.id, payload);
        await markRefreshed(env, event.tour, event.id, now);
        await markFetched(env, 'tournament-fixtures', `${event.tour}:${event.id}`, utcDay(now));
        await markFetched(env, 'tournament-results', `${event.tour}:${event.id}`, utcDay(now));
    }
    return { used, left };
}
