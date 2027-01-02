import { cache } from './cache.js';
import { rapidAPI } from './apiClient.js';
import { TTL } from './config.js';
import { readDraw, readFixtures, readTournaments, rememberFixtures } from './d1Store.js';
import { withEffectiveStart } from './effectiveStart.js';
import { requireFeedTour } from './security.js';
import { boardFromPull } from './eventRefresh.js';
import { fixtureTier } from './transforms/fixtureTier.js';
import { buildDrawPayload, drawFinalDone, storeBuiltDrawConfirmed } from './drawBuild.js';
import { followUpState, markFollowUpDone, noteFinalStored } from './finalFollowUp.js';
import { FEED_LIMITS, GROUP_EVENTS, markFetched } from './feedBudget.js';
import { readSlotJobs, slotStamp, slotWhen, writeSlotJobs } from './slotJobs.js';

const DAY_MS = 86_400_000;
export const DRAW_REFRESH_CALLS = 3;
const INFO_TTL = 21 * 24 * 60 * 60;

function utcDay(now) {
    return now.toISOString().slice(0, 10);
}

function isSlam(item) {
    return /\bgrand slam\b|\baustralian open\b/i.test(`${item?.name || ''} ${item?.tier || ''}`);
}

function eventBounds(item, calendarItem = item) {
    const start = Date.parse(item?.date || item?.startDate || '');
    const calendarStart = Date.parse(calendarItem?.date || calendarItem?.startDate || '');
    if (!Number.isFinite(start)) return null;
    const days = isSlam(item) ? 14 : 12;
    // Opening the window earlier must not shorten the event. The end stays
    // on the later of the calendar start and the effective start.
    const endAnchor = Number.isFinite(calendarStart) ? Math.max(start, calendarStart) : start;
    const lastDay = endAnchor + (days - 1) * DAY_MS;
    return {
        start,
        lastDay,
        monitorFrom: start - DAY_MS,
        monitorUntil: lastDay + 4 * DAY_MS + DAY_MS - 1,
    };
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

export function weekTourEvents(items, now = new Date(), fixtureRows = []) {
    const seen = new Set();
    const out = [];
    const nowMs = now.getTime();
    for (const raw of items || []) {
        const item = withEffectiveStart(raw, fixtureRows);
        const id = item?.id ?? item?.tournamentKey;
        if (id == null || id === '' || seen.has(String(id))) continue;
        if (!isTourEvent(item)) continue;
        const bounds = eventBounds(item, raw);
        if (!bounds) continue;
        if (nowMs < bounds.monitorFrom || nowMs > bounds.monitorUntil) continue;
        seen.add(String(id));
        out.push({
            id: String(id),
            name: item.name || item.tournamentName || '',
            lastDay: bounds.lastDay,
            finalDue: nowMs >= bounds.lastDay - 3 * DAY_MS,
            inProgress: nowMs >= bounds.start,
        });
    }
    return out;
}

function drawRefreshKey(tour, tournamentKey) {
    return ['draw-refresh', tour, tournamentKey];
}

function drawRetryKey(tour, tournamentKey, day) {
    return ['draw-retry', tour, tournamentKey, day];
}

async function failedStoreRetries(env, tour, tournamentKey, day) {
    try {
        const mark = await cache.get(env, ...drawRetryKey(tour, tournamentKey, day));
        return mark?.data?.day === day ? Number(mark.data.fails) || 0 : 0;
    } catch {
        return 0;
    }
}

async function noteFailedStoreRetry(env, tour, tournamentKey, now) {
    const day = utcDay(now);
    const fails = (await failedStoreRetries(env, tour, tournamentKey, day)) + 1;
    try {
        await cache.set(
            env,
            36 * 60 * 60,
            { day, fails },
            ...drawRetryKey(tour, tournamentKey, day),
            { skipStale: true },
        );
    } catch { /* retry marker is best-effort */ }
    return fails;
}

function retryCapReached(fails, event) {
    return fails >= 2 && !event.finalDue && !event.followUp;
}

function drawPullKey(tour, tournamentKey, day) {
    return ['draw-pull', tour, tournamentKey, day];
}

function drawAttemptKey(slot, tour, tournamentKey) {
    return ['draw-slot-attempt', slot, tour, tournamentKey];
}

async function readDayPull(env, tour, tournamentKey, day) {
    try {
        const hit = await cache.get(env, ...drawPullKey(tour, tournamentKey, day));
        if (hit?.data?.day === day && hit.data.results && hit.data.fixtures) return hit.data;
    } catch { /* miss */ }
    return null;
}

async function saveDayPull(env, tour, tournamentKey, day, results, fixtures) {
    try {
        await cache.set(
            env,
            36 * 60 * 60,
            { day, results, fixtures },
            ...drawPullKey(tour, tournamentKey, day),
            { skipStale: true },
        );
    } catch { /* pull cache is best-effort */ }
}

async function slotAttempted(env, slot, tour, tournamentKey) {
    try {
        const hit = await cache.get(env, ...drawAttemptKey(slot, tour, tournamentKey));
        return hit?.data?.slot === slot;
    } catch {
        return false;
    }
}

async function markSlotAttempted(env, slot, tour, tournamentKey) {
    try {
        await cache.set(
            env,
            36 * 60 * 60,
            { slot },
            ...drawAttemptKey(slot, tour, tournamentKey),
            { skipStale: true },
        );
    } catch { /* attempt marker is best-effort */ }
}

function drawInfoKey(tour, tournamentKey) {
    return ['draw-info', tour, tournamentKey];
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

async function cachedInfo(env, tour, tournamentKey) {
    try {
        const hit = await cache.get(env, ...drawInfoKey(tour, tournamentKey));
        if (hit?.data?.name) return hit.data;
    } catch { /* miss */ }
    return null;
}

async function rememberInfo(env, tour, tournamentKey, info) {
    if (!info?.name) return;
    try {
        await cache.set(env, INFO_TTL, info, ...drawInfoKey(tour, tournamentKey), { skipStale: true });
    } catch { /* info cache is best-effort */ }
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

// The tour-wide lists hold every active event. One event's update replaces only
// that event's rows; rows of events that are no longer active drop out.
async function mergeTourRows(env, resource, tour, event, rows, activeIds, tail = []) {
    let saved = [];
    try {
        const hit = await cache.get(env, resource, tour, 'all', ...tail);
        if (Array.isArray(hit?.data)) saved = hit.data;
    } catch { /* first write */ }
    const others = saved.filter(row => {
        const id = String(row?.tournamentKey ?? '');
        return id !== String(event.id) && activeIds.has(id);
    });
    return [...others, ...rows];
}

export async function warmWeekDraws(env, now, budgetLeft = FEED_LIMITS.drawsAndResults) {
    let left = Math.max(0, Math.floor(Number(budgetLeft) || 0));
    let used = 0;
    const queue = [];
    const activeIds = { ATP: new Set(), WTA: new Set() };
    for (const tour of ['ATP', 'WTA']) {
        const calendar = await storedCalendar(env, tour, now);
        let fixtureRows = [];
        try {
            const savedFixtures = await readFixtures(env, { tour });
            if (savedFixtures?.rows) fixtureRows = savedFixtures.rows;
        } catch { /* stored fixtures only */ }
        const inWindow = weekTourEvents(calendar, now, fixtureRows);
        const byId = new Map(inWindow.map(event => [event.id, event]));
        for (const item of calendar) {
            const id = String(item?.id ?? item?.tournamentKey ?? '');
            if (!id || byId.has(id) || !isTourEvent(item)) continue;
            const saved = await readDraw(env, tour, id);
            const follow = await followUpState(env, tour, id, saved?.payload, now);
            if (!follow.pending) continue;
            byId.set(id, {
                id,
                name: item.name || item.tournamentName || '',
                lastDay: 0,
                finalDue: true,
                inProgress: true,
            });
        }
        for (const event of byId.values()) {
            activeIds[tour].add(String(event.id));
            const saved = await readDraw(env, tour, event.id);
            const follow = await followUpState(env, tour, event.id, saved?.payload, now);
            if (saved?.payload && drawFinalDone(saved.payload.rounds) && !follow.pending) continue;
            if (follow.pending && !follow.due) continue;
            queue.push({
                tour,
                ...event,
                followUp: !!(follow.pending && follow.due),
                last: await lastRefreshAt(env, tour, event.id),
                info: await cachedInfo(env, tour, event.id),
            });
        }
    }
    // Finals stay first. Among events waiting the same time, one already
    // underway is refreshed before one that has not started.
    queue.sort((a, b) => Number(b.finalDue) - Number(a.finalDue)
        || String(a.last).localeCompare(String(b.last))
        || Number(b.inProgress) - Number(a.inProgress)
        || a.tour.localeCompare(b.tour));

    const slot = slotWhen(env, now);
    const held = await readSlotJobs(env, GROUP_EVENTS, slot);
    const finalsPending = queue.some(event => event.finalDue);
    const hour = now.getUTCHours();
    const reserve = finalsPending && hour < 18 ? 2 : 0;
    let planned = [];
    if (Array.isArray(held?.jobs)) {
        const byKey = new Map(queue.map(event => [`${event.tour}:${event.id}`, event]));
        planned = held.jobs.map(job => byKey.get(`${job.tour}:${job.id}`) || {
            tour: job.tour,
            id: String(job.id),
            name: job.name || '',
            lastDay: 0,
            finalDue: !!job.finalDue,
            inProgress: !!job.inProgress,
            followUp: !!job.followUp,
            info: null,
        });
    } else {
        let planLeft = left;
        for (const event of queue) {
            const fails = await failedStoreRetries(env, event.tour, event.id, utcDay(now));
            if (retryCapReached(fails, event)) continue;
            const freshCost = event.info ? 2 : 3;
            const savedPull = planLeft < freshCost
                ? await readDayPull(env, event.tour, event.id, utcDay(now))
                : null;
            const cost = savedPull ? 0 : freshCost;
            if (savedPull) event.reusePull = true;
            if (planLeft < cost) break;
            const againToday = await refreshedToday(env, event.tour, event.id, now);
            const repeatFinal = event.finalDue && againToday && hour >= 18;
            if (!event.finalDue && planLeft - cost < reserve) continue;
            if (againToday && !repeatFinal && !event.followUp) continue;
            planned.push(event);
            planLeft -= cost;
        }
        const plannedCalls = planned.reduce((sum, event) => sum + (event.reusePull ? 0 : (event.info ? 2 : 3)), 0);
        await writeSlotJobs(env, GROUP_EVENTS, slot, {
            jobs: planned.map(event => ({
                tour: event.tour,
                id: String(event.id),
                name: event.name || '',
                finalDue: !!event.finalDue,
                inProgress: !!event.inProgress,
                followUp: !!event.followUp,
            })),
            cap: plannedCalls,
        });
    }

    const slotCap = Number.isFinite(Number(held?.cap))
        ? Number(held.cap)
        : planned.reduce((sum, event) => sum + (event.reusePull ? 0 : (event.info ? 2 : 3)), 0);
    if (env && typeof env === 'object') env.UPSTREAM_SLOT_CAP = { group: GROUP_EVENTS, cap: Math.max(0, slotCap) };

    const slotStampNow = slotStamp(slot);
    for (const event of planned) {
        const fails = await failedStoreRetries(env, event.tour, event.id, utcDay(now));
        if (retryCapReached(fails, event)) continue;
        if (await slotAttempted(env, slotStampNow, event.tour, event.id)) continue;
        const info = event.info || await cachedInfo(env, event.tour, event.id);
        event.info = info;
        const freshCost = event.info ? 2 : 3;
        const savedPull = left < freshCost
            ? await readDayPull(env, event.tour, event.id, utcDay(now))
            : null;
        const cost = savedPull ? 0 : freshCost;
        if (left < cost) break;
        const againToday = await refreshedToday(env, event.tour, event.id, now);
        const repeatFinal = event.finalDue && againToday && hour >= 18;
        if (!event.finalDue && left - cost < reserve) continue;
        if (againToday && !repeatFinal && !event.followUp) continue;

        let resultsData;
        let fixturesData;
        let infoData = event.info ? { data: event.info } : null;
        if (savedPull) {
            resultsData = savedPull.results;
            fixturesData = savedPull.fixtures;
            await markSlotAttempted(env, slotStampNow, event.tour, event.id);
        }
        const pull = async (fn) => {
            try {
                return { data: await fn(), held: false };
            } catch (err) {
                if (err?.heldMarker) return { data: null, held: true };
                throw err;
            }
        };
        if (!savedPull) try {
            await markSlotAttempted(env, slotStampNow, event.tour, event.id);
            const tour = requireFeedTour(event.tour);
            const results = await pull(() => rapidAPI.tournamentResults(env, tour, event.id));
            if (!results.held) {
                used += 1;
                left -= 1;
                resultsData = results.data;
            }
            const fixtures = await pull(() => rapidAPI.tournamentFixtures(env, tour, event.id));
            if (!fixtures.held) {
                used += 1;
                left -= 1;
                fixturesData = fixtures.data;
            }
            // Info is useful only when this fire can still store the draw.
            // A held or failed results/fixtures call must not spend an extra
            // info call on a duplicate fire.
            if (!event.info && resultsData && fixturesData) {
                let fetched = null;
                let infoHeld = false;
                try {
                    fetched = await rapidAPI.tournamentInfo(env, requireFeedTour(event.tour), event.id);
                } catch (err) {
                    if (err?.heldMarker) infoHeld = true;
                }
                if (!infoHeld) {
                    used += 1;
                    left -= 1;
                    const name = fetched?.data?.name || event.name;
                    infoData = { data: { name } };
                    if (fetched?.data?.name) await rememberInfo(env, event.tour, event.id, { name: fetched.data.name });
                }
            }
        } catch (err) {
            used += 1;
            left -= 1;
            await noteFailedStoreRetry(env, event.tour, event.id, now);
            continue;
        }
        // A held marker means that request already went out on the first fire.
        // Keep walking the stored job list so later events are not left until
        // the next day, and do not spend local budget for the held call.
        // Mark the event refreshed only after the draw is stored.
        if (!resultsData || !fixturesData) continue;
        await saveDayPull(env, event.tour, event.id, utcDay(now), resultsData, fixturesData);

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
        const storedResult = await storeBuiltDrawConfirmed(env, event.tour, event.id, payload);
        if (!storedResult.confirmed) {
            await noteFailedStoreRetry(env, event.tour, event.id, now);
            continue;
        }
        const stored = storedResult.payload;
        await noteFinalStored(env, event.tour, event.id, stored, now);
        // A reused pull can be hours old. Store the draw from it, but do not
        // write that stale board over a later live Finished row, and do not
        // mark a follow-up or fetch that this fire did not make.
        if (!savedPull) {
            if (event.followUp) await markFollowUpDone(env, event.tour, event.id, now);
            const pulled = boardFromPull(event.tour, event, resultsData, fixturesData, now);
            try { await rememberFixtures(env, event.tour, pulled.fixtures); } catch { /* last-good is best-effort */ }
            try { await cache.set(env, TTL.fixtures, pulled.fixtures, 'fixtures5', event.tour, event.id, '', ''); } catch { /* cache is fail-soft */ }
            try { await cache.set(env, TTL.fixtures, await mergeTourRows(env, 'fixtures5', event.tour, event, pulled.fixtures, activeIds[event.tour], ['', '']), 'fixtures5', event.tour, 'all', '', ''); } catch { /* cache is fail-soft */ }
            let fetchedAt = null;
            try {
                const previous = await cache.get(env, 'livescore3', event.tour, 'all');
                fetchedAt = previous?.fetchedAt || null;
            } catch { /* keep the previous feed time */ }
            const writeBoard = (board, parts) => (fetchedAt
                ? cache.set(env, TTL.livescoreSeen, board, ...parts, { fetchedAt })
                : cache.set(env, TTL.livescoreSeen, board, ...parts));
            try { await writeBoard(await mergeTourRows(env, 'livescore3', event.tour, event, pulled.board, activeIds[event.tour]), ['livescore3', event.tour, 'all']); } catch { /* cache is fail-soft */ }
            try { await writeBoard(pulled.board, ['livescore3', event.tour, event.id]); } catch { /* cache is fail-soft */ }
        }
        await markRefreshed(env, event.tour, event.id, now);
        if (!savedPull) {
            await markFetched(env, 'tournament-fixtures', `${event.tour}:${event.id}`, utcDay(now));
            await markFetched(env, 'tournament-results', `${event.tour}:${event.id}`, utcDay(now));
        }
    }
    return { used, left };
}
