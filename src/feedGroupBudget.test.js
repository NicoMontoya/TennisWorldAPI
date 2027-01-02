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
import { QuotaStopError, resetQuotaStopStateForTests } from './quotaStop.js';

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

async function seedDay(env, day, slate = SLATE) {
    await rememberTournaments(env, 'ATP', slate.ATP, { replace: true, year: '2027' });
    await rememberTournaments(env, 'WTA', slate.WTA, { replace: true, year: '2027' });
    const starts = [`${day}T10:00:00.000Z`, `${day}T14:00:00.000Z`, `${day}T18:00:00.000Z`];
    const atpId = String(slate.ATP[1]?.id ?? slate.ATP[0].id);
    const wtaId = String(slate.WTA[0].id);
    await rememberFixtures(env, 'ATP', starts.map((start, i) => fixtureRow('ATP', atpId, String(100 + i), start)));
    await rememberFixtures(env, 'WTA', starts.map((start, i) => fixtureRow('WTA', wtaId, String(200 + i), start)));
}

const MARCH_NORMAL = {
    ATP: [
        { id: 401, name: 'Indian Wells', tier: 'ATP Masters 1000', date: '2027-03-03T00:00:00.000Z' },
        { id: 402, name: 'Santiago Open', tier: 'ATP 250', date: '2027-03-01T00:00:00.000Z' },
    ],
    WTA: [
        { id: 411, name: 'Indian Wells', tier: 'WTA 1000', date: '2027-03-03T00:00:00.000Z' },
        { id: 412, name: 'Austin Open', tier: 'WTA 250', date: '2027-03-01T00:00:00.000Z' },
    ],
};

const MARCH_BUSY = {
    ATP: [
        { id: 501, name: 'Miami Open', tier: 'ATP Masters 1000', date: '2027-03-10T00:00:00.000Z' },
        { id: 502, name: 'Houston Open', tier: 'ATP 250', date: '2027-03-08T00:00:00.000Z' },
        { id: 503, name: 'Marrakech Open', tier: 'ATP 250', date: '2027-03-08T00:00:00.000Z' },
    ],
    WTA: [
        { id: 511, name: 'Miami Open', tier: 'WTA 1000', date: '2027-03-10T00:00:00.000Z' },
        { id: 512, name: 'Charleston Open', tier: 'WTA 500', date: '2027-03-08T00:00:00.000Z' },
    ],
};

async function fireSixHourTwice(env, when, calls) {
    vi.setSystemTime(when);
    await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
    const afterFirst = { totals: groupTotals(env, new Date(when).toISOString().slice(0, 10)), fetches: calls.length };
    await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
    const afterSecond = { totals: groupTotals(env, new Date(when).toISOString().slice(0, 10)), fetches: calls.length };
    expect(afterSecond.fetches).toBe(afterFirst.fetches);
    expect(afterSecond.totals).toEqual(afterFirst.totals);
    return afterFirst;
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
        const onceCalls = [];
        installFetch(onceCalls);
        const onceEnv = mockEnv();
        await seedDay(onceEnv, normalDay);
        const slot = Date.parse(`${normalDay}T00:00:00.000Z`);
        vi.setSystemTime(slot);
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, onceEnv);
        await worker.scheduled({ scheduledTime: slot, cron: '*/15 * * * *' }, onceEnv);
        const once = groupTotals(onceEnv, normalDay);
        const onceFetches = onceCalls.length;

        resetQuotaStopStateForTests();
        installCaches();
        const doubledCalls = [];
        installFetch(doubledCalls);
        const doubledEnv = mockEnv();
        await seedDay(doubledEnv, normalDay);
        vi.setSystemTime(slot);
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, doubledEnv);
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, doubledEnv);
        await worker.scheduled({ scheduledTime: slot, cron: '*/15 * * * *' }, doubledEnv);
        await worker.scheduled({ scheduledTime: slot, cron: '*/15 * * * *' }, doubledEnv);
        const doubled = groupTotals(doubledEnv, normalDay);
        const doubledFetches = doubledCalls.length;

        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, doubledEnv);
        await worker.scheduled({ scheduledTime: slot, cron: '*/15 * * * *' }, doubledEnv);
        const tripled = groupTotals(doubledEnv, normalDay);
        const tripledFetches = doubledCalls.length;

        expect(normal).toEqual({ schedule: 16, rankings: 2, events: 9, live: 13, global: 40 });
        expect(busy).toEqual({ schedule: 24, rankings: 1, events: 9, live: 7, global: 41 });
        expect(once).toEqual({ schedule: 6, rankings: 2, events: 9, live: 0, global: 17 });
        expect(onceFetches).toBe(17);
        expect(doubled).toEqual(once);
        expect(doubledFetches).toBe(onceFetches);
        expect(tripled).toEqual(once);
        expect(tripledFetches).toBe(onceFetches);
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
        await expect(claimRapidSlot(retry)).rejects.toBeInstanceOf(QuotaStopError);
        expect(tally(env, 'rapidapi-schedule', '2027-01-12')).toBe(1);
        expect(tally(env, 'rapidapi', '2027-01-12')).toBe(1);
    });

    it('throws QuotaStopError when D1 cannot be read', async () => {
        const when = new Date('2027-01-12T00:00:00.000Z');
        const scheduled = withScheduleSlot({
            ...withUpstreamClass(env, UPSTREAM_SCHEDULED),
            RAPIDAPI_DAILY_CALL_CAP: '50',
        }, when, GROUP_SCHEDULE);
        env.DB.prepare = () => {
            throw new Error('d1 unavailable');
        };
        await expect(claimRapidSlot(scheduled)).rejects.toBeInstanceOf(QuotaStopError);
    });

    it('releases the slot marker when the group claim fails', async () => {
        const day = '2027-01-12';
        const when = new Date(`${day}T00:00:00.000Z`);
        env.DB._tables.call_tally.push({
            provider: 'rapidapi-schedule',
            utc_day: day,
            count: FEED_LIMITS.matchSchedule,
        });
        const scheduled = withScheduleSlot({
            ...withUpstreamClass(env, UPSTREAM_SCHEDULED),
            RAPIDAPI_DAILY_CALL_CAP: '50',
        }, when, GROUP_SCHEDULE);
        await expect(claimRapidSlot(scheduled)).rejects.toBeInstanceOf(QuotaStopError);
        expect(tally(env, 'rapidapi-schedule', day)).toBe(FEED_LIMITS.matchSchedule);
        expect(tally(env, 'rapidapi', day)).toBe(0);
        const markers = (env.DB._tables.call_tally || []).filter(row => String(row.provider).startsWith('slot:schedule:'));
        expect(markers).toEqual([]);
    });

    it.each([
        ['2027-03-06', MARCH_NORMAL, false],
        ['2027-03-13', MARCH_BUSY, true],
    ])('adds nothing when every 6-hour slot on %s fires twice', async (day, slate, busy) => {
        const dayEnv = mockEnv();
        const dayCalls = [];
        installFetch(dayCalls);
        await seedDay(dayEnv, day, slate);
        const noon = new Date(`${day}T12:00:00.000Z`);
        vi.setSystemTime(noon);
        if (busy) {
            expect(await tourEventsInPlay(dayEnv, noon)).toBeGreaterThan(4);
            expect(await activeGroupCap(dayEnv, GROUP_LIVE, noon)).toBe(BUSY_LIMITS.liveScores);
        } else {
            expect(await tourEventsInPlay(dayEnv, noon)).toBeLessThanOrEqual(4);
            expect(await activeGroupCap(dayEnv, GROUP_LIVE, noon)).toBe(FEED_LIMITS.liveScores);
        }

        const start = Date.parse(`${day}T00:00:00.000Z`);
        let liveAt1800 = 0;
        for (let minute = 0; minute < 24 * 60; minute += 15) {
            const when = start + minute * 60_000;
            vi.setSystemTime(when);
            if (minute % (6 * 60) === 0) await fireSixHourTwice(dayEnv, when, dayCalls);
            const liveBefore = tally(dayEnv, 'rapidapi-live', day);
            const fetchBefore = dayCalls.length;
            await worker.scheduled({ scheduledTime: when, cron: '*/15 * * * *' }, dayEnv);
            if (when === Date.parse(`${day}T18:00:00.000Z`)) {
                liveAt1800 = tally(dayEnv, 'rapidapi-live', day) - liveBefore;
                if (busy) expect(dayCalls.length).toBeGreaterThan(fetchBefore);
            }
        }

        const totals = groupTotals(dayEnv, day);
        expect(totals.global).toBeLessThan(50);
        if (busy) {
            expect(totals).toEqual({ schedule: 24, rankings: 1, events: 9, live: 7, global: 41 });
        } else {
            expect(totals).toEqual({ schedule: 16, rankings: 1, events: 9, live: 13, global: 39 });
        }
        expect(totals.schedule).toBeLessThanOrEqual(busy ? BUSY_LIMITS.matchSchedule : FEED_LIMITS.matchSchedule);
        expect(totals.live).toBeLessThanOrEqual(busy ? BUSY_LIMITS.liveScores : FEED_LIMITS.liveScores);
        if (busy) expect(liveAt1800).toBeGreaterThan(0);
        expect(dayCalls.length).toBe(totals.global);
    });

    it('does not repeat successful schedule calls when the same slot is retried after a 500', async () => {
        const day = '2027-01-12';
        const slot = Date.parse(`${day}T00:00:00.000Z`);
        vi.setSystemTime(slot);
        await seedDay(env, day);
        let scheduleCalls = 0;
        globalThis.fetch = vi.fn(async (url) => {
            calls.push(String(url));
            const href = String(url);
            const headers = {
                'content-type': 'application/json',
                'x-ratelimit-requests-remaining': '900',
                'x-ratelimit-requests-limit': '1000',
            };
            if (/\/(atp|wta)\/(fixtures|fixtures\/tournament)\b/.test(href) || /\/(atp|wta)\/fixtures/.test(href)) {
                scheduleCalls += 1;
                if (scheduleCalls === 2) {
                    return new Response(JSON.stringify({ error: true }), { status: 500, headers });
                }
            }
            if (href.includes('/ranking/singles')) {
                const page = Number(new URL(href).searchParams.get('pageNo') || 1);
                const data = page > 1 ? [] : [{ position: 1, point: 100, date: '2027-01-04', player: { id: 1, name: 'Ada' } }];
                return new Response(JSON.stringify({ data }), { status: 200, headers });
            }
            if (href.includes('/tournament/info/')) {
                return new Response(JSON.stringify({ data: { name: 'Event' } }), { status: 200, headers });
            }
            if (href.includes('/tournament/results/')) {
                return new Response(JSON.stringify({ data: { singles: [] } }), { status: 200, headers });
            }
            return new Response(JSON.stringify({ data: [], hasNextPage: false }), { status: 200, headers });
        });

        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, env);
        expect(scheduleCalls).toBeGreaterThan(1);
        const afterFirst = groupTotals(env, day);
        const fetchesAfterFirst = calls.length;
        expect(afterFirst.schedule).toBeGreaterThan(0);

        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, env);
        expect(calls.length).toBe(fetchesAfterFirst);
        expect(groupTotals(env, day)).toEqual(afterFirst);
        expect(afterFirst.global).toBe(fetchesAfterFirst);
    });

    it('gives two concurrent fires of one slot the single-run fetch set', async () => {
        const day = '2027-01-12';
        const slot = Date.parse(`${day}T00:00:00.000Z`);
        const slate = {
            ATP: [
                { id: 30000, name: 'Adelaide International', tier: 'ATP 250', date: '2027-01-10T00:00:00.000Z' },
                { id: 2, name: 'Brisbane International', tier: 'ATP 250', date: '2027-01-10T00:00:00.000Z' },
            ],
            WTA: [
                { id: 30001, name: 'Hobart International', tier: 'WTA 250', date: '2027-01-10T00:00:00.000Z' },
                { id: 13, name: 'ASB Classic Auckland', tier: 'WTA 250', date: '2027-01-10T00:00:00.000Z' },
            ],
        };

        const onceCalls = [];
        installFetch(onceCalls);
        const onceEnv = mockEnv();
        await seedDay(onceEnv, day, slate);
        vi.setSystemTime(slot);
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, onceEnv);
        const single = [...onceCalls].sort();

        resetQuotaStopStateForTests();
        installCaches();
        const concurrentCalls = [];
        installFetch(concurrentCalls);
        const concurrentEnv = mockEnv();
        await seedDay(concurrentEnv, day, slate);
        vi.setSystemTime(slot);
        await Promise.all([
            worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, concurrentEnv),
            worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, concurrentEnv),
        ]);
        const concurrent = [...concurrentCalls].sort();
        expect(concurrent).toEqual(single);
        expect(concurrent.some(url => url.includes('/tournament/results/30000'))).toBe(true);
        expect(concurrent.some(url => url.includes('/tournament/results/30001'))).toBe(true);
        const resultFetches = concurrent.filter(url => url.includes('/tournament/results/30001'));
        expect(resultFetches).toHaveLength(1);
        expect(groupTotals(concurrentEnv, day).global).toBe(concurrent.length);
    });

    it('leaves the calendar budget unchanged when a marked slot is fired again', async () => {
        const day = '2027-01-02';
        const slot = Date.parse(`${day}T00:00:00.000Z`);
        vi.setSystemTime(slot);
        await seedDay(env, day);
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, env);
        const afterFirst = groupTotals(env, day);
        const fetchesAfterFirst = calls.length;
        const calendarAfterFirst = calls.filter(url => url.includes('/tournament/calendar/')).length;
        const stateAfterFirst = JSON.parse(env.TENNIS_CACHE._store.get('tw:cron-schedule') || '{}');
        expect(calendarAfterFirst).toBeGreaterThan(0);
        expect(afterFirst.rankings).toBe(calendarAfterFirst);

        const cached = await env.TENNIS_CACHE.get('tw:cron-schedule', 'json');
        if (cached?.data && typeof cached.data === 'object') {
            delete cached.data.planDone;
            await env.TENNIS_CACHE.put('tw:cron-schedule', JSON.stringify(cached));
        }

        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, env);
        expect(calls.filter(url => url.includes('/tournament/calendar/')).length).toBe(calendarAfterFirst);
        expect(calls.length).toBe(fetchesAfterFirst);
        expect(groupTotals(env, day)).toEqual(afterFirst);
        const stateAfterSecond = JSON.parse(env.TENNIS_CACHE._store.get('tw:cron-schedule') || '{}');
        expect(Number(stateAfterSecond?.data?.rankCalls || 0)).toBe(Number(stateAfterFirst?.data?.rankCalls || 0));
        expect(afterFirst.rankings).toBe(calendarAfterFirst);
    });

    it('pins scheduled call counts for 2-5 Jan 2027', async () => {
        const slate = {
            ATP: [
                { id: 22340, name: 'United Cup - Australia', tier: 'United Cup', date: '2027-01-04T00:00:00.000Z' },
                { id: 22341, name: 'Brisbane International', tier: 'ATP 250', date: '2027-01-04T00:00:00.000Z' },
            ],
            WTA: [
                { id: 17470, name: 'United Cup - Australia', tier: 'WTA 500', date: '2027-01-04T00:00:00.000Z' },
                { id: 17471, name: 'Brisbane International', tier: 'WTA 500', date: '2027-01-04T00:00:00.000Z' },
            ],
        };
        const byDay = {};
        for (const day of ['2027-01-02', '2027-01-03', '2027-01-04', '2027-01-05']) {
            resetQuotaStopStateForTests();
            installCaches();
            const dayCalls = [];
            installFetch(dayCalls);
            const baseFetch = globalThis.fetch;
            globalThis.fetch = vi.fn(async (url) => {
                const href = String(url);
                if (href.includes('/ranking/singles')) {
                    dayCalls.push(href);
                    return new Response(JSON.stringify({ data: [] }), {
                        status: 200,
                        headers: {
                            'content-type': 'application/json',
                            'x-ratelimit-requests-remaining': '900',
                            'x-ratelimit-requests-limit': '1000',
                        },
                    });
                }
                return baseFetch(url);
            });
            const dayEnv = mockEnv();
            await rememberTournaments(dayEnv, 'ATP', slate.ATP, { replace: true, year: '2027' });
            await rememberTournaments(dayEnv, 'WTA', slate.WTA, { replace: true, year: '2027' });
            await rememberFixtures(dayEnv, 'ATP', [
                fixtureRow('ATP', '22340', '9001', '2027-01-01T02:00:00.000Z'),
                fixtureRow('ATP', '22340', '9002', '2027-01-02T02:00:00.000Z'),
                fixtureRow('ATP', '22340', '9003', '2027-01-03T02:00:00.000Z'),
            ]);
            await rememberFixtures(dayEnv, 'WTA', [
                fixtureRow('WTA', '17470', '8001', '2027-01-01T02:00:00.000Z'),
                fixtureRow('WTA', '17470', '8002', '2027-01-02T02:00:00.000Z'),
            ]);
            for (let hour = 0; hour < 24; hour += 6) {
                const when = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`);
                vi.setSystemTime(when);
                await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, dayEnv);
            }
            byDay[day] = dayCalls.length;
        }
        expect(byDay).toEqual({
            '2027-01-02': 23,
            '2027-01-03': 25,
            '2027-01-04': 26,
            '2027-01-05': 26,
        });
    });
});
