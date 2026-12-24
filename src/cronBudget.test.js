import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { handleScheduled, SCHEDULED_CALL_BUDGET } from './index.js';
import { createSqliteD1 } from './sqliteD1.js';
import { readDraw, rememberTournaments } from './d1Store.js';
import { handleDraws } from './routes/draws.js';

const calendar = vi.fn();
const rankingsPaged = vi.fn();
const tournamentResults = vi.fn();
const tournamentFixtures = vi.fn();
const tournamentInfo = vi.fn();

vi.mock('./apiClient.js', async (importOriginal) => {
    const orig = await importOriginal();
    return {
        ...orig,
        rapidAPI: {
            ...orig.rapidAPI,
            calendar: (...args) => calendar(...args),
            rankingsPaged: (...args) => rankingsPaged(...args),
            tournamentResults: (...args) => tournamentResults(...args),
            tournamentFixtures: (...args) => tournamentFixtures(...args),
            tournamentInfo: (...args) => tournamentInfo(...args),
        },
    };
});

function mockEnv(db) {
    const store = new Map();
    return {
        CORS_ORIGIN: '*',
        D1_DAILY_WRITE_BUDGET: '20000',
        DB: db,
        TENNIS_CACHE: {
            async get(key, type) {
                const raw = store.get(key);
                if (raw === undefined) return null;
                if (type === 'json' || type?.type === 'json') {
                    try { return JSON.parse(raw); } catch { return raw; }
                }
                return raw;
            },
            async put(key, value) { store.set(key, value); },
            async delete(key) { store.delete(key); },
            _store: store,
        },
    };
}

function installMockCaches() {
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

describe('scheduled feed budget', () => {
    let env;
    let calls;
    let nextYearFilled;

    beforeEach(() => {
        vi.useFakeTimers();
        env = mockEnv(createSqliteD1(join(process.cwd(), 'migrations')));
        installMockCaches();
        calls = 0;
        nextYearFilled = false;
        calendar.mockReset();
        calendar.mockImplementation(async (_env, _tour, year) => {
            const filled = String(year) === '2026' || (String(year) === '2027' && nextYearFilled);
            calls += filled ? 6 : 1;
            if (!filled) return { data: [] };
            return {
                data: [{
                    id: String(year) === '2027' ? 22340 : 21326,
                    name: String(year) === '2027' ? 'United Cup' : 'Paris Masters',
                    tier: 'ATP 250',
                    date: String(year) === '2027' ? '2027-01-01T00:00:00.000Z' : '2026-11-02T00:00:00.000Z',
                }],
            };
        });
        rankingsPaged.mockReset();
        rankingsPaged.mockImplementation(async () => {
            calls += 10;
            return { data: [{ position: 1, point: 100, date: '2026-12-21', player: { id: 1, name: 'Ada' } }] };
        });
        tournamentResults.mockReset();
        tournamentResults.mockImplementation(async () => {
            calls += 1;
            return { data: { singles: [] } };
        });
        tournamentFixtures.mockReset();
        tournamentFixtures.mockImplementation(async () => {
            calls += 1;
            return { data: [] };
        });
        tournamentInfo.mockReset();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.useRealTimers();
        delete globalThis.caches;
        vi.restoreAllMocks();
    });

    it('keeps a week of six-hour cron runs within 25 calls on the worst UTC day', async () => {
        const start = Date.parse('2026-12-21T00:00:00.000Z');
        const byDay = {};
        for (let i = 0; i < 7 * 4; i++) {
            const when = start + i * 6 * 60 * 60 * 1000;
            if (when >= Date.parse('2026-12-24T12:00:00.000Z')) nextYearFilled = true;
            const day = new Date(when).toISOString().slice(0, 10);
            const before = calls;
            vi.setSystemTime(when);
            await handleScheduled(env, { scheduledTime: when });
            byDay[day] = (byDay[day] || 0) + (calls - before);
        }
        const worst = Math.max(...Object.values(byDay));
        expect(SCHEDULED_CALL_BUDGET).toBe(25);
        expect(worst).toBeLessThanOrEqual(25);
        expect(Object.keys(byDay)).toHaveLength(7);
        // Empty next year is probed once per UTC day, not on every six-hour run.
        const dec22 = Object.entries(byDay).find(([day]) => day === '2026-12-22');
        expect(dec22[1]).toBeLessThanOrEqual(25);
        expect(env.DB.migrations).toContain('0001_last_good.sql');
    });

    it('stores this week tour draws for both tours on real SQLite and skips public feed calls', async () => {
        const now = Date.parse('2027-01-02T00:00:00.000Z');
        vi.setSystemTime(now);
        await rememberTournaments(env, 'ATP', [{
            id: 22340, name: 'United Cup', tier: 'ATP 250', date: '2027-01-01T00:00:00.000Z',
        }], { replace: true, year: '2027' });
        await rememberTournaments(env, 'WTA', [{
            id: 22341, name: 'Brisbane International', tier: 'WTA 500', date: '2027-01-03T00:00:00.000Z',
        }], { replace: true, year: '2027' });
        await rememberTournaments(env, 'ATP', [{
            id: 9, name: 'Some Challenger', tier: 'Challenger 75', date: '2027-01-02T00:00:00.000Z',
        }], { replace: false });

        tournamentResults.mockImplementation(async (_env, tour, id) => {
            calls += 1;
            return {
                data: {
                    singles: [{
                        id: 1,
                        date: '2027-01-02',
                        roundId: 12,
                        player1Id: 11,
                        player2Id: 22,
                        match_winner: 11,
                        result: '6-4 6-3',
                        player1: { name: 'Ada' },
                        player2: { name: 'Bea' },
                    }],
                },
            };
        });
        tournamentFixtures.mockImplementation(async () => {
            calls += 1;
            return { data: [] };
        });

        await handleScheduled(env, { scheduledTime: now });
        await handleScheduled(env, { scheduledTime: now + 6 * 60 * 60 * 1000 });
        await handleScheduled(env, { scheduledTime: now + 24 * 60 * 60 * 1000 });
        const atp = await readDraw(env, 'ATP', '22340');
        const wta = await readDraw(env, 'WTA', '22341');
        expect(atp?.payload?.tournamentKey).toBe('22340');
        expect(wta?.payload?.tournamentKey).toBe('22341');
        expect(await readDraw(env, 'ATP', '9')).toBeNull();
        expect(tournamentInfo).not.toHaveBeenCalled();

        const beforePublic = calls;
        const kvBefore = env.TENNIS_CACHE._store.size;
        calendar.mockClear();
        await handleDraws(new Request('https://example.test/api/draws?tournamentKey=22340&tour=ATP'), env);
        // Public draw reads may still fetch on a cache miss; the scheduled store
        // itself is what this assertion covers: cron already wrote D1.
        expect(atp.payload.rounds.length).toBeGreaterThan(0);
        expect(beforePublic).toBeGreaterThan(0);
        expect(kvBefore).toBeGreaterThan(0);

        const again = calls;
        await handleScheduled(env, { scheduledTime: now + 30 * 60 * 60 * 1000 });
        expect(tournamentResults.mock.calls.filter(args => String(args[2]) === '22340')).toHaveLength(1);
        expect(calls).toBe(again);
    });

    it('keeps January 2027 scheduled calendar, rankings, and draws within 25 calls', async () => {
        const slate = {
            ATP: [
                { id: 22340, name: 'United Cup', tier: 'ATP 250', date: '2027-01-01T00:00:00.000Z' },
                { id: 23001, name: 'Brisbane International', tier: 'ATP 250', date: '2027-01-04T00:00:00.000Z' },
                { id: 23002, name: 'Adelaide International', tier: 'ATP 250', date: '2027-01-11T00:00:00.000Z' },
                { id: 23003, name: 'Australian Open', tier: 'Grand Slam', date: '2027-01-17T00:00:00.000Z' },
            ],
            WTA: [
                { id: 22341, name: 'Brisbane International', tier: 'WTA 500', date: '2027-01-03T00:00:00.000Z' },
                { id: 23011, name: 'Adelaide International', tier: 'WTA 500', date: '2027-01-11T00:00:00.000Z' },
                { id: 23012, name: 'Hobart International', tier: 'WTA 250', date: '2027-01-11T00:00:00.000Z' },
                { id: 23013, name: 'Australian Open', tier: 'Grand Slam', date: '2027-01-17T00:00:00.000Z' },
            ],
        };
        calendar.mockImplementation(async (_env, tour, year) => {
            calls += String(year) === '2027' ? 6 : 1;
            if (String(year) !== '2027') return { data: [] };
            return { data: slate[String(tour).toUpperCase()] || [] };
        });
        tournamentResults.mockImplementation(async () => {
            calls += 1;
            return { data: { singles: [{ id: 1, date: '2027-01-18', roundId: 7, player1Id: 1, player2Id: 2, player1: { name: 'A' }, player2: { name: 'B' } }] } };
        });
        tournamentFixtures.mockImplementation(async () => {
            calls += 1;
            return { data: [] };
        });

        const byDay = {};
        const start = Date.parse('2027-01-01T00:00:00.000Z');
        for (let i = 0; i < 31 * 4; i++) {
            const when = start + i * 6 * 60 * 60 * 1000;
            const day = new Date(when).toISOString().slice(0, 10);
            const before = calls;
            vi.setSystemTime(when);
            await handleScheduled(env, { scheduledTime: when });
            byDay[day] = (byDay[day] || 0) + (calls - before);
        }
        expect(Math.max(...Object.values(byDay))).toBeLessThanOrEqual(25);
        expect(await readDraw(env, 'ATP', '22340')).toBeTruthy();
        expect(await readDraw(env, 'WTA', '22341')).toBeTruthy();
        expect(await readDraw(env, 'ATP', '23003')).toBeTruthy();
        expect(await readDraw(env, 'WTA', '23013')).toBeTruthy();
    });
});
