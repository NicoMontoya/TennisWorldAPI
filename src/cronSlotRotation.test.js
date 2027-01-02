import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from './index.js';
import { cache } from './cache.js';
import { createMemoryD1 } from './d1Memory.js';
import { rememberDraw, rememberFixtures, rememberTournaments } from './d1Store.js';
import { resetQuotaStopStateForTests } from './quotaStop.js';
import { resetLivescoreFetchMemoryForTests } from './routes/livescore.js';
import { readFixtureBoard } from './routes/fixtures.js';
import { decideGrade } from './picksGrade.js';
import { slotMarkerProvider } from './callTally.js';
import { canonicalRequestId } from './upstreamClass.js';

const BUSY_EIGHT = {
    ATP: [
        { id: 30000, name: 'ATP 30000', tier: 'ATP Masters 1000', date: '2027-03-10T00:00:00.000Z' },
        { id: 30001, name: 'ATP 30001', tier: 'ATP 250', date: '2027-03-08T00:00:00.000Z' },
        { id: 30002, name: 'ATP 30002', tier: 'ATP 250', date: '2027-03-08T00:00:00.000Z' },
        { id: 30003, name: 'ATP 30003', tier: 'ATP Masters 1000', date: '2027-03-10T00:00:00.000Z' },
    ],
    WTA: [
        { id: 30004, name: 'WTA 30004', tier: 'WTA 1000', date: '2027-03-10T00:00:00.000Z' },
        { id: 30005, name: 'WTA 30005', tier: 'WTA 500', date: '2027-03-08T00:00:00.000Z' },
        { id: 30006, name: 'WTA 30006', tier: 'WTA 1000', date: '2027-03-10T00:00:00.000Z' },
        { id: 30007, name: 'WTA 30007', tier: 'WTA 250', date: '2027-03-12T00:00:00.000Z' },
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
    const puts = [];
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
            async put(key, value) {
                puts.push(String(key));
                store.set(key, String(value));
            },
            async delete(key) { store.delete(key); },
            _store: store,
            _puts: puts,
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

function installFetch(calls, fixtureDate) {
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
                    date: fixtureDate,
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

async function seedSlate(env, day, slate) {
    await rememberTournaments(env, 'ATP', slate.ATP, { replace: true, year: '2027' });
    await rememberTournaments(env, 'WTA', slate.WTA, { replace: true, year: '2027' });
    await rememberFixtures(env, 'ATP', slate.ATP.map(item => fixtureRow('ATP', String(item.id), `${item.id}0`, `${day}T16:00:00.000Z`)));
    await rememberFixtures(env, 'WTA', slate.WTA.map(item => fixtureRow('WTA', String(item.id), `${item.id}0`, `${day}T16:00:00.000Z`)));
}

function scheduleJobsFromSlot(slotCalls, scheduleCount) {
    const jobs = [];
    for (const url of slotCalls) {
        if (jobs.length >= scheduleCount) break;
        const tournament = url.match(/\/(atp|wta)\/fixtures\/tournament\/(\d+)/);
        if (tournament) {
            jobs.push(`${tournament[1]}:${tournament[2]}`);
            continue;
        }
        if (/\/(atp|wta)\/fixtures\?/.test(url)) jobs.push('page');
    }
    return jobs;
}

async function runDay(env, day, fires, calls) {
    const start = Date.parse(`${day}T00:00:00.000Z`);
    const slots = [];
    const perEvent = {};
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
            const schedule = after.schedule - before.schedule;
            const jobs = scheduleJobsFromSlot(calls.slice(fetchBefore), schedule);
            for (const job of jobs) {
                if (job === 'page') continue;
                perEvent[job] = (perEvent[job] || 0) + 1;
            }
            slots.push({
                slot: new Date(when).toISOString(),
                schedule,
                rankings: after.rankings - before.rankings,
                events: after.events - before.events,
                live: after.live - before.live,
                global: after.global - before.global,
                fetches: calls.length - fetchBefore,
                jobs,
            });
        }
        await worker.scheduled({ scheduledTime: when, cron: '*/15 * * * *' }, env);
    }
    return { totals: groupTotals(env, day), fetches: calls.length, slots, perEvent };
}

describe('slot rotation and per-slot caps', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        resetQuotaStopStateForTests();
        resetLivescoreFetchMemoryForTests();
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

    it.each([
        ['2027-03-13', BUSY_EIGHT, true],
        ['2027-03-06', NORMAL_FOUR, false],
    ])('keeps %s equal across 1, 2 and 3 fires and rotates schedule jobs', async (day, slate, busy) => {
        const runs = [];
        for (const fires of [1, 2, 3]) {
            resetQuotaStopStateForTests();
            installCaches();
            const env = mockEnv();
            const calls = [];
            installFetch(calls, `${day}T16:00:00.000Z`);
            await seedSlate(env, day, slate);
            runs.push(await runDay(env, day, fires, calls));
        }
        expect(runs[1].totals).toEqual(runs[0].totals);
        expect(runs[2].totals).toEqual(runs[0].totals);
        expect(runs[1].fetches).toBe(runs[0].fetches);
        expect(runs[2].fetches).toBe(runs[0].fetches);
        expect(runs[1].slots.map(slot => slot.jobs)).toEqual(runs[0].slots.map(slot => slot.jobs));
        expect(runs[0].totals.global).toBe(runs[0].fetches);
        if (busy) {
            expect(runs[0].slots.map(slot => slot.schedule)).toEqual([6, 6, 6, 6]);
            expect(runs[0].slots[2].jobs).not.toEqual(runs[0].slots[0].jobs);
            for (const id of ['wta:30004', 'wta:30005', 'wta:30006', 'wta:30007']) {
                expect(runs[0].perEvent[id] || 0).toBeGreaterThanOrEqual(2);
            }
        } else {
            expect(runs[0].slots.map(slot => slot.schedule)).toEqual([4, 4, 4, 4]);
        }
        for (const slot of runs[0].slots) {
            expect(slot.fetches).toBe(slot.global);
        }
    });

    it('adds nothing when a new ATP event appears after the first Mar 6 fire', async () => {
        const day = '2027-03-06';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        await rememberTournaments(env, 'ATP', [NORMAL_FOUR.ATP[0]], { replace: true, year: '2027' });
        await rememberTournaments(env, 'WTA', [NORMAL_FOUR.WTA[0]], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [fixtureRow('ATP', '401', '4010', `${day}T16:00:00.000Z`)]);
        await rememberFixtures(env, 'WTA', [fixtureRow('WTA', '411', '4110', `${day}T16:00:00.000Z`)]);
        const slot = Date.parse(`${day}T00:00:00.000Z`);
        vi.setSystemTime(slot);
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, env);
        const afterFirst = groupTotals(env, day);
        const fetchesAfterFirst = calls.length;
        expect(afterFirst.events).toBeLessThan(9);

        await rememberTournaments(env, 'ATP', [
            NORMAL_FOUR.ATP[0],
            { id: 403, name: 'New ATP Event', tier: 'ATP 250', date: '2027-03-05T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, env);
        expect(calls.length).toBe(fetchesAfterFirst);
        expect(groupTotals(env, day)).toEqual(afterFirst);
        expect(calls.filter(url => url.includes('/403')).length).toBe(0);
    });

    it('adds nothing when a fifth event appears after the first busy Mar 13 fire', async () => {
        const day = '2027-03-13';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        await seedSlate(env, day, BUSY_EIGHT);
        const slot = Date.parse(`${day}T00:00:00.000Z`);
        vi.setSystemTime(slot);
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, env);
        const afterFirst = groupTotals(env, day);
        const fetchesAfterFirst = calls.length;
        await rememberTournaments(env, 'ATP', [
            ...BUSY_EIGHT.ATP,
            { id: 30008, name: 'ATP 30008', tier: 'ATP 250', date: '2027-03-12T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, env);
        expect(calls.length).toBe(fetchesAfterFirst);
        expect(groupTotals(env, day)).toEqual(afterFirst);
    });

    it('keeps draws-only stored results on a cached tour-wide board', async () => {
        const env = mockEnv();
        installCaches();
        resetLivescoreFetchMemoryForTests();
        vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
        globalThis.fetch = vi.fn(async () => { throw new Error('fetch must not run'); });
        await rememberTournaments(env, 'ATP', [{
            id: 22340, name: 'United Cup - Australia', tier: 'United Cup', date: '2027-01-04T00:00:00.000Z',
        }], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [
            fixtureRow('ATP', '22340', '9002', '2027-01-02T10:00:00.000Z'),
        ]);
        await rememberDraw(env, 'ATP', '22340', {
            tournamentKey: '22340',
            name: 'United Cup',
            rounds: [{
                round: 'Round 1',
                roundId: 4,
                matches: [
                    {
                        matchKey: '9002', player1Key: '11', player2Key: '22',
                        winner: '22', setScores: ['6-4', '6-3'], status: 'Finished',
                        tournamentKey: '22340', date: '2027-01-02',
                    },
                    {
                        matchKey: '9999', player1Key: '33', player2Key: '44',
                        player1Name: 'Cara', player2Name: 'Dee',
                        winner: '33', setScores: ['6-1', '6-2'], status: 'Finished',
                        tournamentKey: '22340', date: '2027-01-01',
                    },
                ],
            }],
        }, '2027-01-02T04:00:00.000Z');

        const originalPrepare = env.DB.prepare.bind(env.DB);
        let reads = 0;
        env.DB.prepare = (sql) => {
            if (/^\s*SELECT/i.test(String(sql))) reads += 1;
            return originalPrepare(sql);
        };
        const countReads = () => {
            reads = 0;
            return () => reads;
        };

        const coldReads = countReads();
        const cold = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
            headers: { 'CF-Connecting-IP': '203.0.113.60' },
        }), env, { waitUntil() {} });
        expect(cold.status).toBe(200);
        const coldRows = (await cold.json()).data || [];
        expect(coldRows.some(row => String(row.matchKey) === '9999' && String(row.winner) === '33')).toBe(true);
        expect(coldReads()).toBe(2);

        resetLivescoreFetchMemoryForTests();
        installCaches();
        await cache.set(env, 3600, [{
            matchKey: '9002', tournamentKey: '22340', player1Key: '11', player2Key: '22',
            status: 'Not Started', winner: '', setScores: [],
        }], 'livescore3', 'ATP', 'all', { fetchedAt: '2027-01-02T03:00:00.000Z' });
        const putsAfterSeed = env.TENNIS_CACHE._puts.length;
        const warmReads = countReads();
        const warm = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
            headers: { 'CF-Connecting-IP': '203.0.113.61' },
        }), env, { waitUntil() {} });
        expect(warm.status).toBe(200);
        const warmRows = (await warm.json()).data || [];
        expect(warmRows.some(row => String(row.matchKey) === '9999' && String(row.winner) === '33')).toBe(true);
        expect(warmReads()).toBe(2);

        const keyedReads = countReads();
        const keyed = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP&tournamentKey=22340', {
            headers: { 'CF-Connecting-IP': '203.0.113.62' },
        }), env, { waitUntil() {} });
        expect(keyed.status).toBe(200);
        expect(keyedReads()).toBe(3);

        const repeatReads = countReads();
        const repeat = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
            headers: { 'CF-Connecting-IP': '203.0.113.63' },
        }), env, { waitUntil() {} });
        expect(repeat.status).toBe(200);
        expect(repeatReads()).toBe(0);
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(env.TENNIS_CACHE._puts.length).toBe(putsAfterSeed);
    });

    it('recovers calendar pages 3-6 at 06:00 after a 00:00 page-3 failure', async () => {
        const day = '2027-03-13';
        const env = mockEnv();
        const calls = [];
        let failPage3 = true;
        installFetch(calls, `${day}T16:00:00.000Z`);
        const baseFetch = globalThis.fetch;
        globalThis.fetch = vi.fn(async (url) => {
            const href = String(url);
            if (href.includes('/tournament/calendar/')) {
                const page = Number(new URL(href).searchParams.get('pageNo') || 1);
                const headers = {
                    'content-type': 'application/json',
                    'x-ratelimit-requests-remaining': '900',
                    'x-ratelimit-requests-limit': '1000',
                };
                if (failPage3 && page === 3) {
                    calls.push(href);
                    return new Response(JSON.stringify({ error: true }), { status: 500, headers });
                }
                const data = page <= 6 ? [{ id: 8000 + page, name: `Cal ${page}`, date: '2027-03-20', rank: { name: 'WTA 250' } }] : [];
                calls.push(href);
                return new Response(JSON.stringify({ data }), { status: 200, headers });
            }
            return baseFetch(url);
        });
        await seedSlate(env, day, BUSY_EIGHT);
        const midnight = Date.parse(`${day}T00:00:00.000Z`);
        vi.setSystemTime(midnight);
        await worker.scheduled({ scheduledTime: midnight, cron: '0 */6 * * *' }, env);
        const pagesAfterFirst = calls
            .filter(url => url.includes('/tournament/calendar/'))
            .map(url => Number(new URL(url).searchParams.get('pageNo') || 1));
        expect(pagesAfterFirst).toEqual([1, 2, 3]);

        failPage3 = false;
        const morning = Date.parse(`${day}T06:00:00.000Z`);
        vi.setSystemTime(morning);
        const before = calls.length;
        await worker.scheduled({ scheduledTime: morning, cron: '0 */6 * * *' }, env);
        const recovered = calls.slice(before)
            .filter(url => url.includes('/tournament/calendar/'))
            .map(url => Number(new URL(url).searchParams.get('pageNo') || 1));
        expect(recovered.slice(0, 4)).toEqual([3, 4, 5, 6]);
        expect(recovered.every(page => page >= 3)).toBe(true);
    });

    it('finishes the stored draws job list when earlier markers are already held', async () => {
        const day = '2027-03-13';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        await seedSlate(env, day, BUSY_EIGHT);
        const slot = `${day}T00:00:00.000Z`;
        await cache.set(env, 3600, {
            jobs: [
                { tour: 'ATP', id: '30000', name: 'ATP 30000', finalDue: false, inProgress: true, followUp: false },
                { tour: 'ATP', id: '30001', name: 'ATP 30001', finalDue: false, inProgress: true, followUp: false },
                { tour: 'ATP', id: '30002', name: 'ATP 30002', finalDue: false, inProgress: true, followUp: false },
            ],
            cap: 9,
        }, 'cron-slot-jobs', 'events', slot);
        for (const path of [
            '/atp/tournament/results/30000?pageSize=500',
            '/atp/fixtures/tournament/30000?pageSize=200',
            '/atp/tournament/info/30000',
        ]) {
            env.DB._tables.call_tally.push({
                provider: slotMarkerProvider('events', `${slot}:${canonicalRequestId(path)}`),
                utc_day: day,
                count: 1,
            });
        }
        env.DB._tables.call_tally.push(
            { provider: `slotspend:events:${slot}`, utc_day: day, count: 3 },
            { provider: 'rapidapi-events', utc_day: day, count: 3 },
            { provider: 'rapidapi', utc_day: day, count: 3 },
        );
        vi.setSystemTime(Date.parse(slot));
        await worker.scheduled({ scheduledTime: Date.parse(slot), cron: '0 */6 * * *' }, env);
        const results = calls.filter(url => url.includes('/tournament/results/'));
        expect(results.some(url => url.includes('/30000'))).toBe(false);
        expect(results.some(url => url.includes('/30001'))).toBe(true);
        expect(results.some(url => url.includes('/30002'))).toBe(true);

        const later = [];
        for (const hour of [6, 12, 18]) {
            const when = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`);
            vi.setSystemTime(when);
            const before = calls.length;
            await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
            later.push(...calls.slice(before).filter(url => url.includes('/tournament/results/')));
        }
        expect(later.filter(url => url.includes('/30001') || url.includes('/30002'))).toEqual([]);
        expect(later.some(url => url.includes('/30002'))).toBe(false);
    });

    it('keeps each group cap independent when the draws slot cap is 0', async () => {
        const day = '2027-03-13';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        await seedSlate(env, day, BUSY_EIGHT);
        env.DB._tables.call_tally.push({ provider: 'rapidapi-events', utc_day: day, count: 9 });
        const slot = Date.parse(`${day}T18:00:00.000Z`);
        vi.setSystemTime(slot);
        await worker.scheduled({ scheduledTime: slot, cron: '0 */6 * * *' }, env);
        await worker.scheduled({ scheduledTime: slot, cron: '*/15 * * * *' }, env);
        const totals = groupTotals(env, day);
        expect(totals.events).toBe(9);
        expect(totals.schedule).toBe(6);
        expect(totals.rankings).toBeGreaterThan(0);
        expect(calls.some(url => url.includes('/tournament/calendar/'))).toBe(true);
        expect(totals.live).toBeGreaterThan(0);
        expect(totals.global).toBe(calls.length);
    });

    it('rotates schedule jobs across Mar 13-15 without repeating the ATP 4 / WTA 2 split', async () => {
        const env = mockEnv();
        const calls = [];
        installFetch(calls, '2027-03-13T16:00:00.000Z');
        await seedSlate(env, '2027-03-13', BUSY_EIGHT);
        const byDay = {};
        for (const day of ['2027-03-13', '2027-03-14', '2027-03-15']) {
            const start = Date.parse(`${day}T00:00:00.000Z`);
            const perEvent = {};
            for (let minute = 0; minute < 24 * 60; minute += 15) {
                const when = start + minute * 60_000;
                vi.setSystemTime(when);
                if (minute % (6 * 60) === 0) {
                    const before = groupTotals(env, day);
                    const fetchBefore = calls.length;
                    await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
                    const after = groupTotals(env, day);
                    const jobs = scheduleJobsFromSlot(calls.slice(fetchBefore), after.schedule - before.schedule);
                    for (const job of jobs) {
                        if (job === 'page') continue;
                        perEvent[job] = (perEvent[job] || 0) + 1;
                    }
                }
                await worker.scheduled({ scheduledTime: when, cron: '*/15 * * * *' }, env);
            }
            byDay[day] = perEvent;
        }
        for (const day of ['2027-03-13', '2027-03-14', '2027-03-15']) {
            expect(Object.keys(byDay[day])).toHaveLength(8);
            for (const id of ['atp:30000', 'atp:30001', 'atp:30002', 'atp:30003', 'wta:30004', 'wta:30005', 'wta:30006', 'wta:30007']) {
                expect(byDay[day][id] || 0).toBe(3);
            }
        }
        for (const day of ['2027-03-14', '2027-03-15']) {
            const wta = ['wta:30004', 'wta:30005', 'wta:30006', 'wta:30007']
                .reduce((sum, id) => sum + (byDay[day][id] || 0), 0);
            const atp = ['atp:30000', 'atp:30001', 'atp:30002', 'atp:30003']
                .reduce((sum, id) => sum + (byDay[day][id] || 0), 0);
            expect(wta).toBeGreaterThanOrEqual(atp - 2);
            const counts = Object.values(byDay[day]);
            expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(2);
        }
    });

    it('shows a stored ITF final on a newer cached Not Started row and leaves tour grading pending', async () => {
        const env = mockEnv();
        installCaches();
        resetLivescoreFetchMemoryForTests();
        vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
        globalThis.fetch = vi.fn(async () => { throw new Error('fetch must not run'); });
        await rememberTournaments(env, 'ATP', [{
            id: 22340, name: 'United Cup - Australia', tier: 'United Cup', date: '2027-01-04T00:00:00.000Z',
        }], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [
            { ...fixtureRow('ATP', '91001', '1001', '2027-01-02T10:00:00.000Z'), tournamentName: 'M15 Monastir', tier: 'itf' },
            fixtureRow('ATP', '22340', '9002', '2027-01-02T10:00:00.000Z'),
        ]);
        await rememberDraw(env, 'ATP', '91001', {
            tournamentKey: '91001',
            name: 'M15 Monastir',
            rounds: [{
                round: 'Round 1', roundId: 4,
                matches: [{
                    matchKey: '1001', player1Key: '11', player2Key: '22',
                    winner: '22', setScores: ['6-4', '6-3'], status: 'Finished',
                    tournamentKey: '91001', date: '2027-01-02',
                }],
            }],
        }, '2027-01-02T04:00:00.000Z');
        await rememberDraw(env, 'ATP', '22340', {
            tournamentKey: '22340',
            name: 'United Cup',
            rounds: [{
                round: 'Round 1', roundId: 4,
                matches: [{
                    matchKey: '9002', player1Key: '11', player2Key: '22',
                    winner: '22', setScores: ['6-4', '6-3'], status: 'Finished',
                    tournamentKey: '22340', date: '2027-01-02',
                }],
            }],
        }, '2027-01-02T04:00:00.000Z');
        await cache.set(env, 3600, [
            {
                matchKey: '1001', tournamentKey: '91001', tournamentName: 'M15 Monastir', tier: 'itf',
                player1Key: '11', player2Key: '22', status: 'Not Started', winner: '', setScores: [],
                date: '2027-01-02',
            },
            {
                matchKey: '9002', tournamentKey: '22340', tournamentName: 'United Cup - Australia', tier: 'tour',
                player1Key: '11', player2Key: '22', status: 'Not Started', winner: '', setScores: [],
                date: '2027-01-02',
            },
        ], 'livescore3', 'ATP', 'all', { fetchedAt: '2027-01-02T11:00:00.000Z' });

        const res = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
            headers: { 'CF-Connecting-IP': '203.0.113.70' },
        }), env, { waitUntil() {} });
        expect(res.status).toBe(200);
        const rows = (await res.json()).data || [];
        const itf = rows.find(item => String(item.matchKey) === '1001');
        const tour = rows.find(item => String(item.matchKey) === '9002');
        expect(itf?.status).toBe('Finished');
        expect(String(itf?.winner)).toBe('22');
        expect(tour?.status).toBe('Not Started');
        expect(tour?.winner || '').toBe('');

        const settled = await readFixtureBoard(env, { tour: 'ATP', tournamentKey: '22340' }, [{
            matchKey: '9002', tournamentKey: '22340', player1Key: '11', player2Key: '22',
            status: 'Not Started', winner: '', setScores: [],
        }], new Date('2027-01-02T12:00:00.000Z'));
        const grade = decideGrade(settled.rows[0], {
            picked_player_key: '22', player1_key: '11', player2_key: '22', result: 'pending', void_reason: '',
        }, Date.parse('2027-01-02T12:00:00.000Z'));
        expect(grade.result).toBe('pending');
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('rebuilds a half-failed Mar 6 draw at 06:00 and adds no calls on the duplicate fire', async () => {
        const day = '2027-03-06';
        const env = mockEnv();
        const calls = [];
        let failFixtures = true;
        installFetch(calls, `${day}T16:00:00.000Z`);
        const baseFetch = globalThis.fetch;
        globalThis.fetch = vi.fn(async (url) => {
            const href = String(url);
            if (failFixtures && href.includes('/atp/fixtures/tournament/30000')) {
                calls.push(href);
                return new Response(JSON.stringify({ error: true }), {
                    status: 500,
                    headers: {
                        'content-type': 'application/json',
                        'x-ratelimit-requests-remaining': '900',
                        'x-ratelimit-requests-limit': '1000',
                    },
                });
            }
            return baseFetch(url);
        });
        await rememberTournaments(env, 'ATP', [
            { id: 30000, name: 'ATP 30000', tier: 'ATP 250', date: '2027-03-03T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberTournaments(env, 'WTA', [
            { id: 30004, name: 'WTA 30004', tier: 'WTA 250', date: '2027-03-03T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [fixtureRow('ATP', '30000', '300000', `${day}T16:00:00.000Z`)]);
        await rememberFixtures(env, 'WTA', [fixtureRow('WTA', '30004', '300040', `${day}T16:00:00.000Z`)]);

        const midnight = Date.parse(`${day}T00:00:00.000Z`);
        vi.setSystemTime(midnight);
        await worker.scheduled({ scheduledTime: midnight, cron: '0 */6 * * *' }, env);
        const { readDraw } = await import('./d1Store.js');
        expect((await readDraw(env, 'ATP', '30000'))?.payload).toBeFalsy();

        failFixtures = false;
        const afterFirst = calls.length;
        const infoBefore = calls.filter(url => url.includes('/tournament/info/30000')).length;
        await worker.scheduled({ scheduledTime: midnight, cron: '0 */6 * * *' }, env);
        expect(calls.length).toBe(afterFirst);
        expect(calls.filter(url => url.includes('/tournament/info/30000')).length).toBe(infoBefore);
        expect((await readDraw(env, 'ATP', '30000'))?.payload).toBeFalsy();
        const refreshMark = await cache.get(env, 'draw-refresh', 'ATP', '30000');
        expect(refreshMark?.data?.day).not.toBe(day);

        const morning = Date.parse(`${day}T06:00:00.000Z`);
        vi.setSystemTime(morning);
        await worker.scheduled({ scheduledTime: morning, cron: '0 */6 * * *' }, env);
        const rebuilt = await readDraw(env, 'ATP', '30000');
        expect(rebuilt?.payload?.rounds?.length).toBeGreaterThan(0);
    });

    it('retries a fetched draw that was never stored', async () => {
        const day = '2027-03-06';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        await rememberTournaments(env, 'ATP', [
            { id: 30000, name: 'ATP 30000', tier: 'ATP 250', date: '2027-03-03T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberTournaments(env, 'WTA', [
            { id: 30004, name: 'WTA 30004', tier: 'WTA 250', date: '2027-03-03T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [fixtureRow('ATP', '30000', '300000', `${day}T16:00:00.000Z`)]);
        await rememberFixtures(env, 'WTA', [fixtureRow('WTA', '30004', '300040', `${day}T16:00:00.000Z`)]);

        const midnight = Date.parse(`${day}T00:00:00.000Z`);
        vi.setSystemTime(midnight);
        await worker.scheduled({ scheduledTime: midnight, cron: '0 */6 * * *' }, env);
        const { readDraw } = await import('./d1Store.js');
        expect((await readDraw(env, 'ATP', '30000'))?.payload).toBeTruthy();

        env.DB._tables.draws = (env.DB._tables.draws || []).filter(row => !(row.tour === 'ATP' && String(row.tournament_key) === '30000'));
        await env.TENNIS_CACHE.delete('tw:draw-refresh:ATP:30000');
        const refreshMark = await cache.get(env, 'draw-refresh', 'ATP', '30000');
        expect(refreshMark?.data?.day).not.toBe(day);

        const afterStore = calls.length;
        await worker.scheduled({ scheduledTime: midnight, cron: '0 */6 * * *' }, env);
        expect(calls.length).toBe(afterStore);
        expect((await readDraw(env, 'ATP', '30000'))?.payload).toBeFalsy();

        const morning = Date.parse(`${day}T06:00:00.000Z`);
        vi.setSystemTime(morning);
        await worker.scheduled({ scheduledTime: morning, cron: '0 */6 * * *' }, env);
        expect((await readDraw(env, 'ATP', '30000'))?.payload?.rounds?.length).toBeGreaterThan(0);
    });

    function failDrawWrites(env, tournamentKey) {
        const prepare = env.DB.prepare.bind(env.DB);
        env.DB.prepare = (sql) => {
            const statement = prepare(sql);
            if (!/INSERT INTO draws/i.test(String(sql))) return statement;
            const bind = statement.bind.bind(statement);
            statement.bind = (...args) => {
                const bound = bind(...args);
                if (String(args[1]) !== String(tournamentKey)) return bound;
                return {
                    ...bound,
                    async run() { throw new Error('d1 write failed'); },
                    async all() { throw new Error('d1 write failed'); },
                };
            };
            return statement;
        };
    }

    async function seedOlderDraw(env, day) {
        await rememberTournaments(env, 'ATP', [
            { id: 30000, name: 'ATP 30000', tier: 'ATP 250', date: '2027-03-03T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberTournaments(env, 'WTA', [
            { id: 30004, name: 'WTA 30004', tier: 'WTA 250', date: '2027-03-03T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [fixtureRow('ATP', '30000', '300000', `${day}T16:00:00.000Z`)]);
        await rememberFixtures(env, 'WTA', [fixtureRow('WTA', '30004', '300040', `${day}T16:00:00.000Z`)]);
        await rememberDraw(env, 'ATP', '30000', {
            tournamentKey: '30000',
            name: 'ATP 30000',
            rounds: [{ round: 'Round 1', roundId: 4, matches: [] }],
            marker: 'mar5',
        }, '2027-03-05T12:00:00.000Z');
    }

    function drawCallsFor(calls, id) {
        return calls.filter(url => url.includes(`/tournament/results/${id}`)
            || url.includes(`/tournament/info/${id}`));
    }

    it('leaves an older draw unmarked when the D1 update fails and stores it at 06:00', async () => {
        const day = '2027-03-06';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        await seedOlderDraw(env, day);
        const originalPrepare = env.DB.prepare.bind(env.DB);
        failDrawWrites(env, '30000');
        const { readDraw } = await import('./d1Store.js');

        const midnight = Date.parse(`${day}T00:00:00.000Z`);
        vi.setSystemTime(midnight);
        await worker.scheduled({ scheduledTime: midnight, cron: '0 */6 * * *' }, env);
        expect((await readDraw(env, 'ATP', '30000'))?.payload?.marker).toBe('mar5');
        const refreshMark = await cache.get(env, 'draw-refresh', 'ATP', '30000');
        expect(refreshMark?.data?.day).not.toBe(day);

        env.DB.prepare = originalPrepare;
        const morning = Date.parse(`${day}T06:00:00.000Z`);
        vi.setSystemTime(morning);
        await worker.scheduled({ scheduledTime: morning, cron: '0 */6 * * *' }, env);
        const saved = await readDraw(env, 'ATP', '30000');
        expect(saved?.payload?.marker).not.toBe('mar5');
        expect(saved?.payload?.rounds?.length).toBeGreaterThan(0);
        expect(saved?.asOf?.startsWith(day)).toBe(true);
    });

    it('retries a failed older-draw update once and spends 0 on the third fire', async () => {
        const day = '2027-03-06';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        await seedOlderDraw(env, day);
        failDrawWrites(env, '30000');
        const { readDraw } = await import('./d1Store.js');

        const midnight = Date.parse(`${day}T00:00:00.000Z`);
        vi.setSystemTime(midnight);
        await worker.scheduled({ scheduledTime: midnight, cron: '0 */6 * * *' }, env);
        expect(drawCallsFor(calls, '30000').length).toBeGreaterThan(0);
        expect((await readDraw(env, 'ATP', '30000'))?.payload?.marker).toBe('mar5');
        expect((await cache.get(env, 'draw-refresh', 'ATP', '30000'))?.data?.day).not.toBe(day);

        const morning = Date.parse(`${day}T06:00:00.000Z`);
        vi.setSystemTime(morning);
        const beforeRetry = calls.length;
        await worker.scheduled({ scheduledTime: morning, cron: '0 */6 * * *' }, env);
        expect(drawCallsFor(calls.slice(beforeRetry), '30000').length).toBeGreaterThan(0);
        expect((await readDraw(env, 'ATP', '30000'))?.payload?.marker).toBe('mar5');
        expect((await cache.get(env, 'draw-refresh', 'ATP', '30000'))?.data?.day).not.toBe(day);

        const noon = Date.parse(`${day}T12:00:00.000Z`);
        vi.setSystemTime(noon);
        const beforeThird = calls.length;
        await worker.scheduled({ scheduledTime: noon, cron: '0 */6 * * *' }, env);
        expect(drawCallsFor(calls.slice(beforeThird), '30000')).toEqual([]);

        const evening = Date.parse(`${day}T18:00:00.000Z`);
        vi.setSystemTime(evening);
        const beforeFourth = calls.length;
        await worker.scheduled({ scheduledTime: evening, cron: '0 */6 * * *' }, env);
        expect(drawCallsFor(calls.slice(beforeFourth), '30000')).toEqual([]);

        const nextDay = Date.parse('2027-03-07T00:00:00.000Z');
        vi.setSystemTime(nextDay);
        const beforeNext = calls.length;
        await worker.scheduled({ scheduledTime: nextDay, cron: '0 */6 * * *' }, env);
        expect(drawCallsFor(calls.slice(beforeNext), '30000').length).toBeGreaterThan(0);

        resetLivescoreFetchMemoryForTests();
        const putsBefore = env.TENNIS_CACHE._puts.length;
        globalThis.fetch = vi.fn(async () => { throw new Error('fetch must not run'); });
        const live = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
            headers: { 'CF-Connecting-IP': '203.0.113.90' },
        }), env, { waitUntil() {} });
        expect(live.status).toBe(200);
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(env.TENNIS_CACHE._puts.length).toBe(putsBefore);
    });

    it('stores and settles a final at 18:00 after the first store fails', async () => {
        const day = '2027-03-06';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        const baseFetch = globalThis.fetch;
        globalThis.fetch = vi.fn(async (url) => {
            const href = String(url);
            if (href.includes('/tournament/results/30000')) {
                calls.push(href);
                return new Response(JSON.stringify({
                    data: { singles: [{
                        id: 12, date: `${day}T16:00:00.000Z`, roundId: 12,
                        player1Id: 11, player2Id: 22, match_winner: 11, result: '6-4 6-3',
                        player1: { id: 11, name: 'Ada' }, player2: { id: 22, name: 'Bea' },
                    }] },
                }), {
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
        await rememberTournaments(env, 'ATP', [
            { id: 30000, name: 'ATP 30000', tier: 'ATP 250', date: '2027-02-24T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [fixtureRow('ATP', '30000', '300000', `${day}T16:00:00.000Z`)]);
        await rememberDraw(env, 'ATP', '30000', {
            tournamentKey: '30000',
            name: 'ATP 30000',
            rounds: [{ round: 'Round 1', roundId: 4, matches: [] }],
            marker: 'mar5',
        }, '2027-03-05T12:00:00.000Z');

        let failWrites = true;
        const prepare = env.DB.prepare.bind(env.DB);
        env.DB.prepare = (sql) => {
            const statement = prepare(sql);
            if (!failWrites || !/INSERT INTO draws/i.test(String(sql))) return statement;
            const bind = statement.bind.bind(statement);
            statement.bind = (...args) => {
                const bound = bind(...args);
                if (String(args[1]) !== '30000') return bound;
                return {
                    ...bound,
                    async run() { throw new Error('d1 write failed'); },
                    async all() { throw new Error('d1 write failed'); },
                };
            };
            return statement;
        };

        const { readDraw } = await import('./d1Store.js');
        for (const hour of [0, 6]) {
            const when = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`);
            vi.setSystemTime(when);
            await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
            expect((await readDraw(env, 'ATP', '30000'))?.payload?.marker).toBe('mar5');
            expect((await cache.get(env, 'draw-refresh', 'ATP', '30000'))?.data?.day).not.toBe(day);
        }
        expect((await cache.get(env, 'draw-retry', 'ATP', '30000', day))?.data?.fails).toBe(2);

        failWrites = false;
        const evening = Date.parse(`${day}T18:00:00.000Z`);
        vi.setSystemTime(evening);
        await worker.scheduled({ scheduledTime: evening, cron: '0 */6 * * *' }, env);
        const saved = await readDraw(env, 'ATP', '30000');
        const final = (saved?.payload?.rounds || []).flatMap(round => round.matches || [])
            .find(match => Number(match.roundId) === 12 || match.winner);
        expect(final?.winner).toBeTruthy();
        const settled = await cache.get(env, 'final-stored', 'ATP', '30000');
        expect(settled?.data?.at).toBeTruthy();
    });

    async function seedCappedBudgetCase(env, day) {
        await rememberTournaments(env, 'ATP', [
            { id: 30000, name: 'ATP 30000', tier: 'ATP 250', date: '2027-03-03T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberTournaments(env, 'WTA', [
            { id: 30001, name: 'WTA 30001', tier: 'WTA 250', date: '2027-03-03T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [fixtureRow('ATP', '30000', '300000', `${day}T16:00:00.000Z`)]);
        await rememberFixtures(env, 'WTA', [fixtureRow('WTA', '30001', '300010', `${day}T16:00:00.000Z`)]);
        await cache.set(env, 21 * 24 * 60 * 60, { name: 'ATP 30000' }, 'draw-info', 'ATP', '30000', { skipStale: true });
        await cache.set(env, 21 * 24 * 60 * 60, { name: 'WTA 30001' }, 'draw-info', 'WTA', '30001', { skipStale: true });
    }

    async function addLaterAtpEvent(env, day) {
        await rememberTournaments(env, 'ATP', [
            { id: 30000, name: 'ATP 30000', tier: 'ATP 250', date: '2027-03-03T00:00:00.000Z' },
            { id: 30002, name: 'ATP 30002', tier: 'ATP 250', date: '2027-03-03T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [
            fixtureRow('ATP', '30000', '300000', `${day}T16:00:00.000Z`),
            fixtureRow('ATP', '30002', '300020', `${day}T16:00:00.000Z`),
        ]);
    }

    it('stores ATP 30002 at 12:00 after a capped event leaves 3 draws calls', async () => {
        const day = '2027-03-06';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        await seedCappedBudgetCase(env, day);
        failDrawWrites(env, '30000');
        for (const hour of [0, 6]) {
            const when = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`);
            vi.setSystemTime(when);
            await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
        }
        expect(tally(env, 'rapidapi-events', day)).toBe(6);
        await addLaterAtpEvent(env, day);
        const noon = Date.parse(`${day}T12:00:00.000Z`);
        vi.setSystemTime(noon);
        await worker.scheduled({ scheduledTime: noon, cron: '0 */6 * * *' }, env);
        const { readDraw } = await import('./d1Store.js');
        expect((await readDraw(env, 'ATP', '30002'))?.payload?.rounds?.length).toBeGreaterThan(0);
        expect((await readDraw(env, 'ATP', '30000'))?.payload).toBeFalsy();
    });

    it('stores ATP 30002 at 12:00 when a capped event leaves 2 draws calls', async () => {
        const day = '2027-03-06';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        await seedCappedBudgetCase(env, day);
        failDrawWrites(env, '30000');
        for (const hour of [0, 6]) {
            const when = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`);
            vi.setSystemTime(when);
            await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
        }
        const schedule = await cache.get(env, 'cron-schedule');
        await cache.set(env, 21 * 24 * 60 * 60, { ...schedule.data, drawCalls: 7 }, 'cron-schedule', { skipStale: true });
        await addLaterAtpEvent(env, day);
        await cache.set(env, 21 * 24 * 60 * 60, { name: 'ATP 30002' }, 'draw-info', 'ATP', '30002', { skipStale: true });
        const noon = Date.parse(`${day}T12:00:00.000Z`);
        vi.setSystemTime(noon);
        await worker.scheduled({ scheduledTime: noon, cron: '0 */6 * * *' }, env);
        const { readDraw } = await import('./d1Store.js');
        expect((await readDraw(env, 'ATP', '30002'))?.payload?.rounds?.length).toBeGreaterThan(0);
    });

    it('stores a finalDue draw at 18:00 from the saved pull after the draws cap is spent', async () => {
        const day = '2027-03-06';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        await rememberTournaments(env, 'ATP', [
            { id: 30000, name: 'ATP 30000', tier: 'ATP 250', date: '2027-02-24T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [fixtureRow('ATP', '30000', '300000', `${day}T16:00:00.000Z`)]);
        const originalPrepare = env.DB.prepare.bind(env.DB);
        failDrawWrites(env, '30000');
        for (const hour of [0, 6, 12]) {
            const when = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`);
            vi.setSystemTime(when);
            await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
            await env.TENNIS_CACHE.delete('tw:draw-info:ATP:30000');
        }
        expect(tally(env, 'rapidapi-events', day)).toBe(9);
        env.DB.prepare = originalPrepare;
        const evening = Date.parse(`${day}T18:00:00.000Z`);
        vi.setSystemTime(evening);
        const beforeEvening = calls.length;
        await worker.scheduled({ scheduledTime: evening, cron: '0 */6 * * *' }, env);
        expect(drawCallsFor(calls.slice(beforeEvening), '30000')).toEqual([]);
        const { readDraw } = await import('./d1Store.js');
        const saved = await readDraw(env, 'ATP', '30000');
        expect(saved?.payload?.rounds?.length).toBeGreaterThan(0);
        expect(saved?.asOf?.startsWith(day)).toBe(true);
    });

    it('keeps a live Finished final when 18:00 reuses the noon pull', async () => {
        const day = '2027-03-06';
        const env = mockEnv();
        const calls = [];
        installFetch(calls, `${day}T16:00:00.000Z`);
        const baseFetch = globalThis.fetch;
        globalThis.fetch = vi.fn(async (url) => {
            const href = String(url);
            if (href.includes('/tournament/results/30000')) {
                calls.push(href);
                return new Response(JSON.stringify({
                    data: { singles: [{
                        id: 300000, date: `${day}T16:00:00.000Z`, roundId: 12,
                        player1Id: 11, player2Id: 22,
                        player1: { id: 11, name: 'Ada' }, player2: { id: 22, name: 'Bea' },
                    }] },
                }), {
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
        await rememberTournaments(env, 'ATP', [
            { id: 30000, name: 'ATP 30000', tier: 'ATP 250', date: '2027-02-24T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [fixtureRow('ATP', '30000', '300000', `${day}T16:00:00.000Z`)]);

        const originalPrepare = env.DB.prepare.bind(env.DB);
        failDrawWrites(env, '30000');
        for (const hour of [0, 6, 12]) {
            const when = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`);
            vi.setSystemTime(when);
            await worker.scheduled({ scheduledTime: when, cron: '0 */6 * * *' }, env);
            await env.TENNIS_CACHE.delete('tw:draw-info:ATP:30000');
        }
        expect(tally(env, 'rapidapi-events', day)).toBe(9);

        await rememberDraw(env, 'ATP', '30000', {
            tournamentKey: '30000',
            name: 'ATP 30000',
            rounds: [{
                round: 'Final', roundId: 12, matches: [{
                    matchKey: '300000', player1Key: '11', player2Key: '22',
                    player1Name: 'Ada', player2Name: 'Bea', winner: '11',
                    status: 'Finished', roundId: 12,
                }],
            }],
        }, `${day}T16:00:00.000Z`);
        await cache.set(env, 14 * 24 * 60 * 60, { at: `${day}T16:00:00.000Z`, followUp: false }, 'final-stored', 'ATP', '30000', { skipStale: true });

        const finished = {
            matchKey: '300000', tournamentKey: '30000', tournamentName: 'ATP 30000',
            date: day, status: 'Finished', round: 'Final', roundId: 12,
            player1Key: '11', player1Name: 'Ada', player2Key: '22', player2Name: 'Bea',
            winner: '11', setScores: ['6-4', '6-3'],
        };
        vi.setSystemTime(Date.parse(`${day}T15:00:00.000Z`));
        await cache.set(env, 3600, [finished], 'livescore3', 'ATP', '30000');
        await cache.set(env, 3600, [finished], 'livescore3', 'ATP', 'all');
        await cache.set(env, 3600, [finished], 'fixtures5', 'ATP', '30000', '', '');
        await cache.set(env, 3600, [finished], 'fixtures5', 'ATP', 'all', '', '');

        env.DB.prepare = originalPrepare;
        const evening = Date.parse(`${day}T18:00:00.000Z`);
        vi.setSystemTime(evening);
        const beforeEvening = calls.length;
        await worker.scheduled({ scheduledTime: evening, cron: '0 */6 * * *' }, env);
        expect(drawCallsFor(calls.slice(beforeEvening), '30000')).toEqual([]);

        const liveEvent = await cache.get(env, 'livescore3', 'ATP', '30000');
        const liveAll = await cache.get(env, 'livescore3', 'ATP', 'all');
        const fixturesEvent = await cache.get(env, 'fixtures5', 'ATP', '30000', '', '');
        const fixturesAll = await cache.get(env, 'fixtures5', 'ATP', 'all', '', '');
        for (const board of [liveEvent, liveAll, fixturesEvent, fixturesAll]) {
            const row = (board?.data || []).find(item => String(item.matchKey) === '300000');
            expect(row?.status).toBe('Finished');
            expect(String(row?.winner)).toBe('11');
        }
        const follow = await cache.get(env, 'final-stored', 'ATP', '30000');
        expect(follow?.data?.followUp).not.toBe(true);
    });

    it('adds no draws calls on a duplicate fire after a provider error', async () => {
        const day = '2027-03-06';
        const env = mockEnv();
        const calls = [];
        let failResults = true;
        installFetch(calls, `${day}T16:00:00.000Z`);
        const baseFetch = globalThis.fetch;
        globalThis.fetch = vi.fn(async (url) => {
            if (failResults && String(url).includes('/tournament/results/30000')) {
                calls.push(String(url));
                return new Response(JSON.stringify({ error: 'fail' }), {
                    status: 500,
                    headers: { 'content-type': 'application/json' },
                });
            }
            return baseFetch(url);
        });
        await rememberTournaments(env, 'ATP', [
            { id: 30000, name: 'ATP 30000', tier: 'ATP 250', date: '2027-03-03T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberTournaments(env, 'WTA', [
            { id: 30001, name: 'WTA 30001', tier: 'WTA 250', date: '2027-03-03T00:00:00.000Z' },
        ], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [fixtureRow('ATP', '30000', '300000', `${day}T16:00:00.000Z`)]);
        await rememberFixtures(env, 'WTA', [fixtureRow('WTA', '30001', '300010', `${day}T16:00:00.000Z`)]);
        const midnight = Date.parse(`${day}T00:00:00.000Z`);
        vi.setSystemTime(midnight);
        await worker.scheduled({ scheduledTime: midnight, cron: '0 */6 * * *' }, env);
        failResults = false;
        const beforeDup = calls.length;
        await worker.scheduled({ scheduledTime: midnight, cron: '0 */6 * * *' }, env);
        expect(calls.slice(beforeDup).filter(url => url.includes('/tournament/results/')
            || url.includes('/tournament/info/')
            || /\/(atp|wta)\/fixtures\/tournament\//.test(url))).toEqual([]);
    });

    it('adds only dated finished draw-only rows inside the fixture window', async () => {
        const env = mockEnv();
        installCaches();
        resetLivescoreFetchMemoryForTests();
        vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
        globalThis.fetch = vi.fn(async () => { throw new Error('fetch must not run'); });
        await rememberTournaments(env, 'ATP', [{
            id: 22340, name: 'United Cup - Australia', tier: 'United Cup', date: '2027-01-04T00:00:00.000Z',
        }], { replace: true, year: '2027' });
        await rememberFixtures(env, 'ATP', [
            fixtureRow('ATP', '22340', '9002', '2027-01-02T10:00:00.000Z'),
        ]);
        await rememberDraw(env, 'ATP', '22340', {
            tournamentKey: '22340',
            name: 'United Cup',
            rounds: [{
                round: 'Round 1',
                roundId: 4,
                matches: [
                    {
                        matchKey: '9002', player1Key: '11', player2Key: '22',
                        winner: '22', setScores: ['6-4', '6-3'], status: 'Finished',
                        tournamentKey: '22340', date: '2027-01-02',
                    },
                    {
                        matchKey: '7001', player1Key: '33', player2Key: '44',
                        winner: '33', setScores: ['6-1', '6-2'], status: 'Finished',
                        tournamentKey: '22340', date: '2026-12-28',
                    },
                    {
                        matchKey: '7002', player1Key: '55', player2Key: '66',
                        winner: '', setScores: [], status: 'Not Started',
                        tournamentKey: '22340',
                    },
                    {
                        matchKey: '7003', player1Key: '77', player2Key: '88',
                        winner: '77', setScores: ['6-0', '6-1'], status: 'Finished',
                        tournamentKey: '22340', date: '2027-01-01',
                    },
                ],
            }],
        }, '2027-01-02T04:00:00.000Z');

        const readBoard = async (ip) => {
            const res = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
                headers: { 'CF-Connecting-IP': ip },
            }), env, { waitUntil() {} });
            expect(res.status).toBe(200);
            return (await res.json()).data || [];
        };

        const cold = await readBoard('203.0.113.80');
        expect(cold.filter(row => String(row.matchKey) === '7001')).toHaveLength(0);
        expect(cold.filter(row => String(row.matchKey) === '7002')).toHaveLength(0);
        expect(cold.filter(row => String(row.matchKey) === '7003')).toHaveLength(1);

        resetLivescoreFetchMemoryForTests();
        installCaches();
        await cache.set(env, 3600, [{
            matchKey: '9002', tournamentKey: '22340', player1Key: '11', player2Key: '22',
            status: 'Not Started', winner: '', setScores: [], date: '2027-01-02',
        }], 'livescore3', 'ATP', 'all', { fetchedAt: '2027-01-02T03:00:00.000Z' });
        const warm = await readBoard('203.0.113.81');
        expect(warm.filter(row => String(row.matchKey) === '7001')).toHaveLength(0);
        expect(warm.filter(row => String(row.matchKey) === '7002')).toHaveLength(0);
        expect(warm.filter(row => String(row.matchKey) === '7003')).toHaveLength(1);
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('keeps an unplayed draw match on a keyed cold read with an empty board', async () => {
        const env = mockEnv();
        installCaches();
        resetLivescoreFetchMemoryForTests();
        vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
        globalThis.fetch = vi.fn(async () => { throw new Error('fetch must not run'); });
        await rememberTournaments(env, 'ATP', [{
            id: 22340, name: 'United Cup - Australia', tier: 'United Cup', date: '2027-01-04T00:00:00.000Z',
        }], { replace: true, year: '2027' });
        await rememberDraw(env, 'ATP', '22340', {
            tournamentKey: '22340',
            name: 'United Cup',
            rounds: [{
                round: 'Round 1',
                roundId: 4,
                matches: [{
                    matchKey: '7002', player1Key: '55', player2Key: '66',
                    player1Name: 'Cara', player2Name: 'Dee',
                    winner: '', setScores: [], status: 'Not Started',
                    tournamentKey: '22340',
                }],
            }],
        }, '2027-01-02T04:00:00.000Z');

        const res = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP&tournamentKey=22340', {
            headers: { 'CF-Connecting-IP': '203.0.113.82' },
        }), env, { waitUntil() {} });
        expect(res.status).toBe(200);
        const rows = (await res.json()).data || [];
        const upcoming = rows.find(row => String(row.matchKey) === '7002');
        expect(upcoming).toBeTruthy();
        expect(upcoming.status).toBe('Not Started');
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(env.TENNIS_CACHE._puts).toEqual([]);
    });
});
