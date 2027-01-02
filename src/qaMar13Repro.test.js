import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from './index.js';
import { createMemoryD1 } from './d1Memory.js';
import { rememberFixtures, rememberTournaments } from './d1Store.js';
import { resetQuotaStopStateForTests } from './quotaStop.js';
import { canonicalRequestId, claimRapidSlot, withScheduleSlot, withUpstreamClass, UPSTREAM_SCHEDULED } from './upstreamClass.js';
import { GROUP_SCHEDULE } from './feedBudget.js';
import { QuotaStopError } from './quotaStop.js';

const BUSY_EIGHT = {
    ATP: [
        { id: 501, name: 'Miami Open', tier: 'ATP Masters 1000', date: '2027-03-10T00:00:00.000Z' },
        { id: 502, name: 'Houston Open', tier: 'ATP 250', date: '2027-03-08T00:00:00.000Z' },
        { id: 503, name: 'Marrakech Open', tier: 'ATP 250', date: '2027-03-08T00:00:00.000Z' },
        { id: 504, name: 'Indian Wells', tier: 'ATP Masters 1000', date: '2027-03-10T00:00:00.000Z' },
    ],
    WTA: [
        { id: 511, name: 'Miami Open', tier: 'WTA 1000', date: '2027-03-10T00:00:00.000Z' },
        { id: 512, name: 'Charleston Open', tier: 'WTA 500', date: '2027-03-08T00:00:00.000Z' },
        { id: 513, name: 'Indian Wells', tier: 'WTA 1000', date: '2027-03-10T00:00:00.000Z' },
        { id: 514, name: 'Austin Open', tier: 'WTA 250', date: '2027-03-12T00:00:00.000Z' },
    ],
};

const NORMAL_FOUR = {
    ATP: [
        { id: 401, name: 'Indian Wells', tier: 'ATP Masters 1000', date: '2027-03-03T00:00:00.000Z' },
        { id: 402, name: 'Santiago Open', tier: 'ATP 250', date: '2027-03-01T00:00:00.000Z' },
    ],
    WTA: [
        { id: 411, name: 'Indian Wells', tier: 'WTA 1000', date: '2027-03-03T00:00:00.000Z' },
        { id: 412, name: 'Austin Open', tier: 'WTA 250', date: '2027-03-01T00:00:00.000Z' },
    ],
};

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

function installCaches() {
    globalThis.caches = {
        default: {
            async match() { return undefined; },
            async put() {},
            async delete() { return true; },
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
        matchKey, tournamentKey, tournamentName: 'Event', date: startsAtUtc.slice(0, 10),
        startsAtUtc, status: 'Not Started', round: 'Round 1', roundId: 4,
        eventType: `${tour} Singles`, tier: 'tour',
        player1Key: '11', player1Name: 'Ada', player2Key: '22', player2Name: 'Bea',
        winner: '', setScores: [],
    };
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
            const data = page > 1 ? [] : [{ position: 1, point: 100, date: '2027-03-08', player: { id: 1, name: 'Ada' } }];
            return new Response(JSON.stringify({ data }), { status: 200, headers });
        }
        if (href.includes('/tournament/calendar/')) {
            return new Response(JSON.stringify({ data: [] }), { status: 200, headers });
        }
        if (href.includes('/tournament/results/')) {
            return new Response(JSON.stringify({ data: { singles: [] } }), { status: 200, headers });
        }
        if (href.includes('/tournament/info/')) {
            return new Response(JSON.stringify({ data: { name: 'Event' } }), { status: 200, headers });
        }
        const tournament = href.match(/\/(atp|wta)\/fixtures\/tournament\/(\d+)/);
        if (tournament) {
            const id = tournament[2];
            return new Response(JSON.stringify({
                data: [{
                    id: Number(`${id}0`),
                    date: '2027-03-13T16:00:00.000Z',
                    roundId: 4,
                    player1Id: 11,
                    player2Id: 22,
                    player1: { id: 11, name: 'Ada' },
                    player2: { id: 22, name: 'Bea' },
                    tournament: { id: Number(id), name: 'Event', rank: { name: tournament[1] === 'wta' ? 'WTA 250' : 'ATP 250' } },
                }],
            }), { status: 200, headers });
        }
        return new Response(JSON.stringify({ data: [], hasNextPage: false }), { status: 200, headers });
    });
}

async function seedBusy(env, day) {
    await rememberTournaments(env, 'ATP', BUSY_EIGHT.ATP, { replace: true, year: '2027' });
    await rememberTournaments(env, 'WTA', BUSY_EIGHT.WTA, { replace: true, year: '2027' });
    const ids = [...BUSY_EIGHT.ATP, ...BUSY_EIGHT.WTA];
    await rememberFixtures(env, 'ATP', BUSY_EIGHT.ATP.map(item => fixtureRow('ATP', String(item.id), `${item.id}0`, `${day}T16:00:00.000Z`)));
    await rememberFixtures(env, 'WTA', BUSY_EIGHT.WTA.map(item => fixtureRow('WTA', String(item.id), `${item.id}0`, `${day}T16:00:00.000Z`)));
    for (const row of env.DB._tables.fixtures) {
        const hour = Number(String(row.tournament_key).slice(-1)) || 0;
        row.fetched_at = `2027-03-12T0${hour}:00:00.000Z`;
    }
    return ids.length;
}

async function seedNormal(env, day) {
    await rememberTournaments(env, 'ATP', NORMAL_FOUR.ATP, { replace: true, year: '2027' });
    await rememberTournaments(env, 'WTA', NORMAL_FOUR.WTA, { replace: true, year: '2027' });
    await rememberFixtures(env, 'ATP', NORMAL_FOUR.ATP.map(item => fixtureRow('ATP', String(item.id), `${item.id}0`, `${day}T16:00:00.000Z`)));
    await rememberFixtures(env, 'WTA', NORMAL_FOUR.WTA.map(item => fixtureRow('WTA', String(item.id), `${item.id}0`, `${day}T16:00:00.000Z`)));
}

async function runDay(env, day, fires, calls) {
    const start = Date.parse(`${day}T00:00:00.000Z`);
    const slots = [];
    for (let minute = 0; minute < 24 * 60; minute += 15) {
        const when = start + minute * 60_000;
        vi.setSystemTime(when);
        if (minute % (6 * 60) === 0) {
            const before = groupTotals(env, day);
            const fetchBefore = calls.length;
            for (let i = 0; i < fires; i++) {
                await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
            }
            const after = groupTotals(env, day);
            slots.push({
                slot: new Date(when).toISOString(),
                schedule: after.schedule - before.schedule,
                rankings: after.rankings - before.rankings,
                events: after.events - before.events,
                live: after.live - before.live,
                global: after.global - before.global,
                fetches: calls.length - fetchBefore,
            });
        }
        await worker.scheduled({ scheduledTime: when, cron: '*/15 * * * *' }, env);
    }
    return { totals: groupTotals(env, day), fetches: calls.length, slots };
}

describe('doubled and tripled slots', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        resetQuotaStopStateForTests();
        installCaches();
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

    it('keeps busy Mar 13 with 8 events equal across 1, 2 and 3 fires', async () => {
        const day = '2027-03-13';
        const runs = [];
        for (const fires of [1, 2, 3]) {
            resetQuotaStopStateForTests();
            installCaches();
            const env = mockEnv();
            const calls = [];
            installFetch(calls);
            expect(await seedBusy(env, day)).toBe(8);
            runs.push(await runDay(env, day, fires, calls));
        }
        expect(runs[1].totals).toEqual(runs[0].totals);
        expect(runs[2].totals).toEqual(runs[0].totals);
        expect(runs[1].fetches).toBe(runs[0].fetches);
        expect(runs[2].fetches).toBe(runs[0].fetches);
        expect(runs[0].slots.map(slot => slot.schedule)).toEqual([6, 6, 6, 6]);
        expect(runs[1].slots.map(slot => slot.schedule)).toEqual([6, 6, 6, 6]);
        expect(runs[0].totals.schedule).toBe(24);
        expect(runs[0].totals.global).toBe(runs[0].fetches);
    });

    it('keeps normal Mar 6 equal across 1, 2 and 3 fires', async () => {
        const day = '2027-03-06';
        const runs = [];
        for (const fires of [1, 2, 3]) {
            resetQuotaStopStateForTests();
            installCaches();
            const env = mockEnv();
            const calls = [];
            installFetch(calls);
            await seedNormal(env, day);
            runs.push(await runDay(env, day, fires, calls));
        }
        expect(runs[1].totals).toEqual(runs[0].totals);
        expect(runs[2].totals).toEqual(runs[0].totals);
        expect(runs[1].fetches).toBe(runs[0].fetches);
        expect(runs[2].fetches).toBe(runs[0].fetches);
        expect(runs[0].totals.global).toBe(runs[0].fetches);
    });

    it('treats the same request with reordered query params as one marker', async () => {
        const env = mockEnv();
        const when = new Date('2027-03-13T00:00:00.000Z');
        const first = withScheduleSlot({
            ...withUpstreamClass(env, UPSTREAM_SCHEDULED),
            RAPIDAPI_DAILY_CALL_CAP: '50',
        }, when, GROUP_SCHEDULE);
        const second = withScheduleSlot({
            ...withUpstreamClass(env, UPSTREAM_SCHEDULED),
            RAPIDAPI_DAILY_CALL_CAP: '50',
        }, when, GROUP_SCHEDULE);
        const pathA = '/atp/fixtures?pageNo=1&include=round,tournament&pageSize=100';
        const pathB = '/atp/fixtures?pageSize=100&include=round,tournament&pageNo=1';
        expect(canonicalRequestId(pathA)).toBe(canonicalRequestId(pathB));
        expect(canonicalRequestId(pathA)).not.toContain('test-rapid-key');
        await claimRapidSlot(first, pathA);
        await expect(claimRapidSlot(second, pathB)).rejects.toBeInstanceOf(QuotaStopError);
        expect(tally(env, 'rapidapi-schedule', '2027-03-13')).toBe(1);
        const markers = (env.DB._tables.call_tally || []).filter(row => String(row.provider).startsWith('slot:schedule:'));
        expect(markers).toHaveLength(1);
        expect(markers[0].provider).not.toContain('test-rapid-key');
    });
});
