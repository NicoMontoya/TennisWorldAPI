import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from './index.js';
import { createMemoryD1 } from './d1Memory.js';
import { rememberFixtures, rememberTournaments } from './d1Store.js';
import {
    BUSY_LIMITS,
    FEED_LIMITS,
    GROUP_LIVE,
    GROUP_RANKINGS,
    GROUP_SCHEDULE,
    activeGroupCap,
    tourEventsInPlay,
} from './feedBudget.js';
import { claimRapidSlot, withScheduleSlot, withUpstreamClass, UPSTREAM_SCHEDULED } from './upstreamClass.js';
import { resetQuotaStopStateForTests } from './quotaStop.js';

const SLATE = {
    ATP: [
        { id: 1, name: 'United Cup', tier: 'ATP 250', date: '2027-01-01T00:00:00.000Z' },
        { id: 2, name: 'Brisbane International', tier: 'ATP 250', date: '2027-01-03T00:00:00.000Z' },
        { id: 3, name: 'Hong Kong Open', tier: 'ATP 250', date: '2027-01-03T00:00:00.000Z' },
        { id: 4, name: 'Adelaide International', tier: 'ATP 250', date: '2027-01-10T00:00:00.000Z' },
        { id: 5, name: 'ASB Classic Auckland', tier: 'ATP 250', date: '2027-01-10T00:00:00.000Z' },
        { id: 6, name: 'Australian Open', tier: 'Grand Slam', date: '2027-01-17T00:00:00.000Z' },
    ],
    WTA: [
        { id: 12, name: 'Brisbane International', tier: 'WTA 500', date: '2027-01-03T00:00:00.000Z' },
        { id: 13, name: 'ASB Classic Auckland', tier: 'WTA 250', date: '2027-01-03T00:00:00.000Z' },
        { id: 14, name: 'Adelaide International', tier: 'WTA 500', date: '2027-01-10T00:00:00.000Z' },
        { id: 15, name: 'Hobart International', tier: 'WTA 250', date: '2027-01-10T00:00:00.000Z' },
        { id: 16, name: 'Australian Open', tier: 'Grand Slam', date: '2027-01-17T00:00:00.000Z' },
    ],
};

function installCaches() {
    const store = new Map();
    globalThis.caches = {
        default: {
            async match(req) {
                const url = typeof req === 'string' ? req : req.url;
                const entry = store.get(url);
                if (!entry) return undefined;
                return new Response(entry.body, { status: 200, headers: entry.headers });
            },
            async put(req, response) {
                const url = typeof req === 'string' ? req : req.url;
                store.set(url, { body: await response.clone().text(), headers: {} });
            },
            async delete() { return true; },
        },
    };
}

function mockEnv() {
    const store = new Map();
    return {
        CORS_ORIGIN: '*',
        RAPIDAPI_KEY: 'test-rapid-key',
        RAPIDAPI_HARD_STOP: 'on',
        RAPIDAPI_DAILY_CALL_CAP: '50',
        D1_DAILY_WRITE_BUDGET: '20000',
        DB: createMemoryD1(),
        TENNIS_CACHE: {
            async get(key, type) {
                const raw = store.get(key);
                if (raw === undefined) return null;
                if (type === 'json' || type?.type === 'json') {
                    try { return JSON.parse(raw); } catch { return raw; }
                }
                return raw;
            },
            async put(key, value) { store.set(key, String(value)); },
            async delete(key) { store.delete(key); },
            _store: store,
        },
    };
}

function tally(env, provider, day) {
    const row = (env.DB._tables.call_tally || []).find(item => item.provider === provider && item.utc_day === day);
    return Number(row?.count || 0);
}

function groupTotals(env, day) {
    return {
        schedule: tally(env, 'rapidapi-schedule', day),
        rankings: tally(env, 'rapidapi-rankings', day),
        events: tally(env, 'rapidapi-events', day),
        live: tally(env, 'rapidapi-live', day),
        global: tally(env, 'rapidapi', day),
    };
}

function fixtureRow(tour, tournamentKey, matchKey, startsAtUtc) {
    return {
        matchKey,
        tournamentKey,
        tournamentName: 'Event',
        date: startsAtUtc.slice(0, 10),
        startsAtUtc,
        status: 'Not Started',
        round: 'Round 1',
        roundId: 4,
        eventType: `${tour} Singles`,
        tier: 'tour',
        player1Key: '11',
        player1Name: 'Ada',
        player2Key: '22',
        player2Name: 'Bea',
        winner: '',
        setScores: [],
    };
}

async function seedDay(env, day) {
    await rememberTournaments(env, 'ATP', SLATE.ATP, { replace: true, year: '2027' });
    await rememberTournaments(env, 'WTA', SLATE.WTA, { replace: true, year: '2027' });
    const starts = [`${day}T10:00:00.000Z`, `${day}T14:00:00.000Z`, `${day}T18:00:00.000Z`];
    await rememberFixtures(env, 'ATP', starts.map((start, i) => fixtureRow('ATP', '2', String(100 + i), start)));
    await rememberFixtures(env, 'WTA', starts.map((start, i) => fixtureRow('WTA', '12', String(200 + i), start)));
}

function installFetch(calls) {
    globalThis.fetch = vi.fn(async (url) => {
        calls.push(String(url));
        const href = String(url);
        const headers = {
            'content-type': 'application/json',
            'x-ratelimit-requests-remaining': '900',
            'x-ratelimit-requests-limit': '1000',
        };
        if (href.includes('/extend/api/events/live')) {
            return new Response(JSON.stringify({ success: true, results: [], count: 0 }), { status: 200, headers });
        }
        if (href.includes('/ranking/singles')) {
            const page = Number(new URL(href).searchParams.get('pageNo') || 1);
            const data = page > 1 ? [] : [{ position: 1, point: 100, date: '2027-01-04', player: { id: 1, name: 'Ada' } }];
            return new Response(JSON.stringify({ data }), { status: 200, headers });
        }
        if (href.includes('/tournament/calendar/')) {
            const page = Number(new URL(href).searchParams.get('pageNo') || 1);
            return new Response(JSON.stringify({ data: page > 1 ? [] : [] }), { status: 200, headers });
        }
        if (href.includes('/tournament/results/')) {
            return new Response(JSON.stringify({ data: { singles: [] } }), { status: 200, headers });
        }
        if (href.includes('/tournament/info/')) {
            return new Response(JSON.stringify({ data: { name: 'Event' } }), { status: 200, headers });
        }
        return new Response(JSON.stringify({ data: [], hasNextPage: false }), { status: 200, headers });
    });
}

async function runUtcDay(env, day, { doubleSlot = null } = {}) {
    const start = Date.parse(`${day}T00:00:00.000Z`);
    for (let minute = 0; minute < 24 * 60; minute += 15) {
        const when = start + minute * 60_000;
        vi.setSystemTime(when);
        if (minute % (6 * 60) === 0) {
            await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
            if (doubleSlot === when) {
                await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
            }
        }
        await worker.scheduled({ scheduledTime: when, cron: '*/15 * * * *' }, env);
        if (doubleSlot === when) {
            await worker.scheduled({ scheduledTime: when, cron: '*/15 * * * *' }, env);
        }
    }
}

describe('per-group feed budget', () => {
    let env;
    let calls;

    beforeEach(() => {
        vi.useFakeTimers();
        resetQuotaStopStateForTests();
        env = mockEnv();
        calls = [];
        installCaches();
        installFetch(calls);
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.useRealTimers();
        delete globalThis.caches;
        delete globalThis.fetch;
        vi.restoreAllMocks();
    });

    it('pins a normal day, a busy day, and a doubled slot to the group caps', async () => {
        const normalDay = '2027-01-12';
        const busyDay = '2027-01-06';

        const normalEnv = mockEnv();
        await seedDay(normalEnv, normalDay);
        vi.setSystemTime(new Date(`${normalDay}T12:00:00.000Z`));
        expect(await tourEventsInPlay(normalEnv, new Date(`${normalDay}T12:00:00.000Z`))).toBe(4);
        expect(await activeGroupCap(normalEnv, GROUP_SCHEDULE, new Date(`${normalDay}T12:00:00.000Z`))).toBe(FEED_LIMITS.matchSchedule);
        expect(await activeGroupCap(normalEnv, GROUP_LIVE, new Date(`${normalDay}T12:00:00.000Z`))).toBe(FEED_LIMITS.liveScores);
        await runUtcDay(normalEnv, normalDay);
        const normal = groupTotals(normalEnv, normalDay);

        resetQuotaStopStateForTests();
        installCaches();
        const busyEnv = mockEnv();
        await seedDay(busyEnv, busyDay);
        vi.setSystemTime(new Date(`${busyDay}T12:00:00.000Z`));
        expect(await tourEventsInPlay(busyEnv, new Date(`${busyDay}T12:00:00.000Z`))).toBeGreaterThan(4);
        expect(await activeGroupCap(busyEnv, GROUP_SCHEDULE, new Date(`${busyDay}T12:00:00.000Z`))).toBe(BUSY_LIMITS.matchSchedule);
        expect(await activeGroupCap(busyEnv, GROUP_LIVE, new Date(`${busyDay}T12:00:00.000Z`))).toBe(BUSY_LIMITS.liveScores);
        await runUtcDay(busyEnv, busyDay);
        const busy = groupTotals(busyEnv, busyDay);

        resetQuotaStopStateForTests();
        installCaches();
        const onceEnv = mockEnv();
        await seedDay(onceEnv, normalDay);
        const slot = Date.parse(`${normalDay}T00:00:00.000Z`);
        vi.setSystemTime(slot);
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, onceEnv);
        await worker.scheduled({ scheduledTime: slot, cron: '*/15 * * * *' }, onceEnv);
        const once = groupTotals(onceEnv, normalDay);

        resetQuotaStopStateForTests();
        installCaches();
        const doubledEnv = mockEnv();
        await seedDay(doubledEnv, normalDay);
        vi.setSystemTime(slot);
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, doubledEnv);
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, doubledEnv);
        await worker.scheduled({ scheduledTime: slot, cron: '*/15 * * * *' }, doubledEnv);
        await worker.scheduled({ scheduledTime: slot, cron: '*/15 * * * *' }, doubledEnv);
        const doubled = groupTotals(doubledEnv, normalDay);

        expect(normal).toEqual({ schedule: 16, rankings: 2, events: 9, live: 13, global: 40 });
        expect(busy).toEqual({ schedule: 24, rankings: 1, events: 9, live: 7, global: 41 });
        expect(once).toEqual({ schedule: 6, rankings: 2, events: 9, live: 0, global: 17 });
        expect({
            schedule: doubled.schedule,
            rankings: doubled.rankings,
            events: doubled.events,
            live: doubled.live,
        }).toEqual({
            schedule: once.schedule,
            rankings: once.rankings,
            events: once.events,
            live: once.live,
        });
        expect(normal.schedule).toBe(FEED_LIMITS.matchSchedule);
        expect(normal.live).toBe(FEED_LIMITS.liveScores);
        expect(busy.schedule).toBe(BUSY_LIMITS.matchSchedule);
        expect(busy.live).toBe(BUSY_LIMITS.liveScores);
        expect(normal.rankings).toBeLessThanOrEqual(FEED_LIMITS.rankingsAndCalendars);
        expect(busy.rankings).toBeLessThanOrEqual(BUSY_LIMITS.rankingsAndCalendars);
        expect(normal.events).toBeLessThanOrEqual(FEED_LIMITS.drawsAndResults);
        expect(busy.events).toBeLessThanOrEqual(BUSY_LIMITS.drawsAndResults);
        expect(normal.global).toBeLessThanOrEqual(50);
        expect(busy.global).toBeLessThanOrEqual(50);
        expect(FEED_LIMITS.spare).toBe(2);
        expect(BUSY_LIMITS.spare).toBe(2);
    });

    it('skips the outbound schedule call at the group cap and keeps stored fixtures', async () => {
        const day = '2027-01-12';
        vi.setSystemTime(new Date(`${day}T00:00:00.000Z`));
        await seedDay(env, day);
        env.DB._tables.call_tally.push({ provider: 'rapidapi-schedule', utc_day: day, count: FEED_LIMITS.matchSchedule });
        await worker.scheduled({ scheduledTime: Date.parse(`${day}T00:00:00.000Z`), cron: '0 */6 * * *' }, env);
        expect(tally(env, 'rapidapi-schedule', day)).toBe(FEED_LIMITS.matchSchedule);
        const scheduleMarkers = (env.DB._tables.call_tally || []).filter(row => String(row.provider).startsWith('slot:schedule:'));
        expect(scheduleMarkers).toEqual([]);
    });

    it('does not re-spend a group when the same scheduled claim repeats', async () => {
        const when = new Date('2027-01-12T00:00:00.000Z');
        const scheduled = withScheduleSlot({
            ...withUpstreamClass(env, UPSTREAM_SCHEDULED),
            RAPIDAPI_DAILY_CALL_CAP: '50',
        }, when, GROUP_SCHEDULE);
        await claimRapidSlot(scheduled);
        expect(tally(env, 'rapidapi-schedule', '2027-01-12')).toBe(1);
        const retry = withScheduleSlot({
            ...withUpstreamClass(env, UPSTREAM_SCHEDULED),
            RAPIDAPI_DAILY_CALL_CAP: '50',
        }, when, GROUP_SCHEDULE);
        await claimRapidSlot(retry);
        expect(tally(env, 'rapidapi-schedule', '2027-01-12')).toBe(1);
        expect(tally(env, 'rapidapi', '2027-01-12')).toBe(2);
    });
});
