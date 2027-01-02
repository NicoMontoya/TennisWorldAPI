import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { handleScheduled } from './index.js';
import { createMemoryD1 } from './d1Memory.js';
import { rememberDraw, rememberFixtures, rememberTournaments } from './d1Store.js';
import { weekTourEvents } from './cronDraws.js';
import { decideGrade } from './picksGrade.js';
import { readFixtureBoard } from './routes/fixtures.js';
import { effectiveStartDay } from './effectiveStart.js';
import { resetLivescoreFetchMemoryForTests } from './routes/livescore.js';

const tournamentResults = vi.fn();
const tournamentFixtures = vi.fn();
const tournamentInfo = vi.fn();
const calendarPage = vi.fn();
const rankingsPage = vi.fn();
const fixturesFeed = vi.fn();
const liveEvents = vi.fn();

vi.mock('./apiClient.js', async (importOriginal) => {
    const orig = await importOriginal();
    return {
        ...orig,
        rapidAPI: {
            ...orig.rapidAPI,
            tournamentResults: (...args) => tournamentResults(...args),
            tournamentFixtures: (...args) => tournamentFixtures(...args),
            tournamentInfo: (...args) => tournamentInfo(...args),
            calendarPage: (...args) => calendarPage(...args),
            rankingsPage: (...args) => rankingsPage(...args),
            fixturesFeed: (...args) => fixturesFeed(...args),
            liveEvents: (...args) => liveEvents(...args),
        },
    };
});

const JAN2 = new Date('2027-01-02T12:00:00.000Z');

function mockEnv() {
    const store = new Map();
    const puts = [];
    return {
        CORS_ORIGIN: '*',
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

function fixture(tour, tournamentKey, matchKey, date, extra = {}) {
    return {
        matchKey,
        tournamentKey,
        tournamentName: 'United Cup - Australia',
        date,
        startsAtUtc: `${date}T02:00:00.000Z`,
        status: 'Not Started',
        round: 'Round Robin',
        roundId: 8,
        eventType: `${tour} Singles`,
        tier: 'tour',
        player1Key: '11',
        player1Name: 'Ada',
        player2Key: '22',
        player2Name: 'Bea',
        winner: '',
        setScores: [],
        finalResult: '',
        ...extra,
    };
}

async function seedUnitedCup(env) {
    await rememberTournaments(env, 'ATP', [{
        id: 22340, name: 'United Cup - Australia', tier: 'United Cup', date: '2027-01-04T00:00:00.000Z',
    }, {
        id: 22341, name: 'Brisbane International', tier: 'ATP 250', date: '2027-01-04T00:00:00.000Z',
    }], { replace: true, year: '2027' });
    await rememberTournaments(env, 'WTA', [{
        id: 17470, name: 'United Cup - Australia', tier: 'WTA 500', date: '2027-01-04T00:00:00.000Z',
    }, {
        id: 17471, name: 'Brisbane International', tier: 'WTA 500', date: '2027-01-04T00:00:00.000Z',
    }], { replace: true, year: '2027' });
    await rememberFixtures(env, 'ATP', [
        fixture('ATP', '22340', '9001', '2027-01-01'),
        fixture('ATP', '22340', '9002', '2027-01-02'),
        fixture('ATP', '22340', '9003', '2027-01-03'),
    ]);
    await rememberFixtures(env, 'WTA', [
        fixture('WTA', '17470', '8001', '2027-01-01'),
        fixture('WTA', '17470', '8002', '2027-01-02'),
    ]);
}

describe('early-start United Cup results', () => {
    let env;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(JAN2);
        resetLivescoreFetchMemoryForTests();
        env = mockEnv();
        installCaches();
        globalThis.fetch = vi.fn(async () => { throw new Error('fetch must not run'); });
        tournamentResults.mockReset();
        tournamentFixtures.mockReset();
        tournamentInfo.mockReset();
        calendarPage.mockReset();
        rankingsPage.mockReset();
        fixturesFeed.mockReset();
        liveEvents.mockReset();
        tournamentResults.mockResolvedValue({ data: { singles: [] } });
        tournamentFixtures.mockResolvedValue({ data: [] });
        tournamentInfo.mockResolvedValue({ data: { name: 'United Cup' } });
        calendarPage.mockImplementation(async (_env, _tour, _year, pageNo) => (
            Number(pageNo) > 1 ? { data: [] } : { data: [] }
        ));
        rankingsPage.mockImplementation(async (_env, _tour, pageNo) => (
            Number(pageNo) > 1 ? { data: [] } : { data: [] }
        ));
        fixturesFeed.mockResolvedValue({ data: [], hasNextPage: false });
        liveEvents.mockResolvedValue([]);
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

    it('uses the earliest stored fixture date as the effective start', () => {
        const item = { id: 22340, name: 'United Cup - Australia', tier: 'United Cup', date: '2027-01-04T00:00:00.000Z' };
        const rows = [
            fixture('ATP', '22340', '9001', '2027-01-01'),
            fixture('ATP', '22340', '9003', '2027-01-03'),
        ];
        expect(effectiveStartDay(item, rows)).toBe('2027-01-01');
        const queued = weekTourEvents([item], JAN2, rows);
        expect(queued.map(row => row.id)).toEqual(['22340']);
        expect(weekTourEvents([item], JAN2, []).map(row => row.id)).toEqual([]);
    });

    it('polls both United Cup tours on 2 Jan 2027 and keeps the draws budget', async () => {
        await seedUnitedCup(env);
        await handleScheduled(env, { scheduledTime: JAN2.getTime(), cron: '0 */6 * * *' });
        const resultCalls = tournamentResults.mock.calls.map(args => [String(args[1]).toUpperCase(), String(args[2])]);
        expect(resultCalls).toEqual(expect.arrayContaining([
            ['ATP', '22340'],
            ['WTA', '17470'],
        ]));
        for (const args of [...tournamentResults.mock.calls, ...tournamentFixtures.mock.calls]) {
            expect(['ATP', 'WTA']).toContain(String(args[1]).toUpperCase());
        }
        const drawCalls = tournamentResults.mock.calls.length
            + tournamentFixtures.mock.calls.length
            + tournamentInfo.mock.calls.length;
        expect(drawCalls).toBeLessThanOrEqual(9);
        expect(drawCalls).toBe(6);
    });

    it('pins scheduled feed calls for 2-5 Jan 2027', async () => {
        const byDay = {};
        for (const day of ['2027-01-02', '2027-01-03', '2027-01-04', '2027-01-05']) {
            const dayEnv = mockEnv();
            await seedUnitedCup(dayEnv);
            tournamentResults.mockClear();
            tournamentFixtures.mockClear();
            tournamentInfo.mockClear();
            calendarPage.mockClear();
            rankingsPage.mockClear();
            fixturesFeed.mockClear();
            let total = 0;
            for (let hour = 0; hour < 24; hour += 6) {
                const when = Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00.000Z`);
                vi.setSystemTime(when);
                const before = tournamentResults.mock.calls.length + tournamentFixtures.mock.calls.length
                    + tournamentInfo.mock.calls.length + calendarPage.mock.calls.length
                    + rankingsPage.mock.calls.length + fixturesFeed.mock.calls.length;
                await handleScheduled(dayEnv, { scheduledTime: when, cron: '0 */6 * * *' });
                const after = tournamentResults.mock.calls.length + tournamentFixtures.mock.calls.length
                    + tournamentInfo.mock.calls.length + calendarPage.mock.calls.length
                    + rankingsPage.mock.calls.length + fixturesFeed.mock.calls.length;
                total += after - before;
            }
            const drawCalls = tournamentResults.mock.calls.length
                + tournamentFixtures.mock.calls.length
                + tournamentInfo.mock.calls.length;
            byDay[day] = { total, drawCalls };
            expect(drawCalls).toBeLessThanOrEqual(9);
        }
        expect(byDay['2027-01-02'].drawCalls).toBeGreaterThan(0);
        expect(byDay).toEqual({
            '2027-01-02': { total: 7, drawCalls: 6 },
            '2027-01-03': { total: 9, drawCalls: 9 },
            '2027-01-04': { total: 10, drawCalls: 9 },
            '2027-01-05': { total: 10, drawCalls: 9 },
        });
    });

    it('serves stored D1 results on public reads without a feed call or a write', async () => {
        await seedUnitedCup(env);
        await rememberDraw(env, 'ATP', '22340', {
            tournamentKey: '22340',
            name: 'United Cup - Australia',
            rounds: [{
                round: 'Round Robin',
                roundId: 8,
                matches: [{
                    matchKey: '9001',
                    player1Key: '11',
                    player2Key: '22',
                    player1Name: 'Ada',
                    player2Name: 'Bea',
                    winner: 'player1',
                    setScores: ['6-4', '6-3'],
                    status: 'Finished',
                    date: '2027-01-01',
                    tournamentKey: '22340',
                }],
            }],
        });
        const putsBefore = env.TENNIS_CACHE._puts.length;
        const paths = [
            '/api/fixtures?tour=ATP&tournamentKey=22340',
            '/api/fixtures?tour=WTA&tournamentKey=17470',
            '/api/livescore?tour=ATP&tournamentKey=22340',
            '/api/livescore?tour=WTA&tournamentKey=17470',
            '/api/calendar?tour=ATP&dateStart=2026-12-28&dateStop=2027-01-03',
        ];
        for (const path of paths) {
            const res = await worker.fetch(new Request(`https://example.test${path}`, {
                headers: { 'CF-Connecting-IP': '203.0.113.40' },
            }), env, { waitUntil() {} });
            expect(res.status).toBe(200);
        }
        const fixtures = await worker.fetch(new Request('https://example.test/api/fixtures?tour=ATP&tournamentKey=22340', {
            headers: { 'CF-Connecting-IP': '203.0.113.41' },
        }), env, { waitUntil() {} });
        const body = await fixtures.json();
        const finished = (body.data || []).find(row => row.matchKey === '9001');
        expect(finished?.status).toBe('Finished');
        expect(finished?.winner).toBe('11');
        expect(tournamentResults).not.toHaveBeenCalled();
        expect(tournamentFixtures).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(env.TENNIS_CACHE._puts.slice(putsBefore).filter(key => key !== 'tw:quota:stop:v1')).toEqual([]);
    });

    it('grades a finished United Cup match the same from cache and from D1', async () => {
        const schedule = fixture('ATP', '22340', '9001', '2027-01-01');
        const finished = {
            ...schedule,
            status: 'Finished',
            winner: '11',
            setScores: ['6-4', '6-3'],
            finalResult: '6-4 6-3',
        };
        await rememberFixtures(env, 'ATP', [schedule]);
        await rememberDraw(env, 'ATP', '22340', {
            tournamentKey: '22340',
            name: 'United Cup - Australia',
            rounds: [{
                round: 'Round Robin',
                roundId: 8,
                matches: [{
                    matchKey: '9001',
                    player1Key: '11',
                    player2Key: '22',
                    winner: 'player1',
                    setScores: ['6-4', '6-3'],
                    status: 'Finished',
                    tournamentKey: '22340',
                }],
            }],
        });
        const fromD1 = await readFixtureBoard(env, { tour: 'ATP', tournamentKey: '22340' }, [schedule], JAN2);
        const fromCache = await readFixtureBoard(env, { tour: 'ATP', tournamentKey: '22340' }, [finished], JAN2);
        const pick = {
            picked_player_key: '11',
            player1_key: '11',
            player2_key: '22',
            result: 'pending',
            void_reason: '',
        };
        const d1Grade = decideGrade(fromD1.rows[0], pick, JAN2.getTime());
        const cacheGrade = decideGrade(fromCache.rows[0], pick, JAN2.getTime());
        expect(d1Grade.result).toBe('correct');
        expect(cacheGrade).toEqual(d1Grade);
    });

    it('rejects a tournament id that does not name its tour', async () => {
        const res = await worker.fetch(new Request('https://example.test/api/fixtures?tournamentKey=17470', {
            headers: { 'CF-Connecting-IP': '203.0.113.42' },
        }), env, { waitUntil() {} });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(JSON.stringify(body)).not.toContain('17470');
        expect(tournamentFixtures).not.toHaveBeenCalled();
    });

    it('pins D1 reads for one public livescore call', async () => {
        await seedUnitedCup(env);
        const countReads = () => {
            let n = 0;
            const prepare = env.DB.prepare.bind(env.DB);
            env.DB.prepare = (sql) => {
                if (/^\s*SELECT/i.test(String(sql))) n += 1;
                return prepare(sql);
            };
            return () => n;
        };
        const wide = countReads();
        const all = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
            headers: { 'CF-Connecting-IP': '203.0.113.50' },
        }), env, { waitUntil() {} });
        expect(all.status).toBe(200);
        const wideCount = wide();
        const keyed = countReads();
        const one = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP&tournamentKey=22340', {
            headers: { 'CF-Connecting-IP': '203.0.113.51' },
        }), env, { waitUntil() {} });
        expect(one.status).toBe(200);
        expect(wideCount).toBe(2);
        expect(keyed()).toBe(3);
        const again = countReads();
        const cached = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
            headers: { 'CF-Connecting-IP': '203.0.113.53' },
        }), env, { waitUntil() {} });
        expect(cached.status).toBe(200);
        expect(again()).toBe(0);
    });

    it('pins the calendar fixture read to the shown date range', async () => {
        await seedUnitedCup(env);
        let fixtureReads = 0;
        let fixtureSql = '';
        const prepare = env.DB.prepare.bind(env.DB);
        env.DB.prepare = (sql) => {
            if (/FROM fixtures/i.test(String(sql))) {
                fixtureReads += 1;
                fixtureSql = String(sql);
            }
            return prepare(sql);
        };
        const res = await worker.fetch(new Request('https://example.test/api/calendar?tour=ATP&dateStart=2026-12-28&dateStop=2027-01-03', {
            headers: { 'CF-Connecting-IP': '203.0.113.52' },
        }), env, { waitUntil() {} });
        expect(res.status).toBe(200);
        expect(fixtureReads).toBe(1);
        expect(fixtureSql).toMatch(/match_date >= \?/);
        expect(fixtureSql).toMatch(/match_date <= \?/);
    });
});
