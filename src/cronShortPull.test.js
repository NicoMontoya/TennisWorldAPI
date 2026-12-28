import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { handleScheduled, SCHEDULED_CALL_BUDGET } from './index.js';
import { createSqliteD1 } from './sqliteD1.js';
import { readDraw, rememberDraw, rememberTournaments } from './d1Store.js';
import { handleDraws } from './routes/draws.js';
import { buildDrawPayload } from './drawBuild.js';
import { warmWeekDraws } from './cronDraws.js';
import { cache } from './cache.js';

const calendar = vi.fn();
const calendarPage = vi.fn();
const rankingsPage = vi.fn();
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
            calendarPage: (...args) => calendarPage(...args),
            rankingsPaged: (...args) => rankingsPaged(...args),
            rankingsPage: (...args) => rankingsPage(...args),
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
    let groups;

    beforeEach(() => {
        vi.useFakeTimers();
        env = mockEnv(createSqliteD1(join(process.cwd(), 'migrations')));
        installMockCaches();
        calls = 0;
        nextYearFilled = false;
        groups = null;
        calendar.mockReset();
        calendarPage.mockReset();
        calendarPage.mockImplementation(async (env, tour, year, pageNo) => {
            calls += 1;
            if (groups) {
                const day = new Date().toISOString().slice(0, 10);
                groups[day] = groups[day] || { rankings: 0, calendars: 0, draws: 0 };
                groups[day].calendars += 1;
            }
            if (Number(pageNo) > 1) return { data: [] };
            return calendar(env, tour, year);
        });
        rankingsPage.mockReset();
        rankingsPage.mockImplementation(async (env, tour, pageNo) => {
            calls += 1;
            if (groups) {
                const day = new Date().toISOString().slice(0, 10);
                groups[day] = groups[day] || { rankings: 0, calendars: 0, draws: 0 };
                groups[day].rankings += 1;
            }
            if (Number(pageNo) > 1) return { data: [] };
            return rankingsPaged(env, tour);
        });
        calendar.mockImplementation(async (_env, _tour, year) => {
            const filled = String(year) === '2026' || (String(year) === '2027' && nextYearFilled);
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

    const seasonPage = (year, pageNo, tour) => {
        const from = (pageNo - 1) * 201; const rows = [];
        for (let i = from; i < Math.min(from + 201, 900); i++) rows.push({ id: (tour === 'ATP' ? 1e5 : 2e5) + i, name: `Event ${i}`, tier: 'ATP 250', date: `${year}-0${1 + (i % 9)}-05T00:00:00.000Z` });
        return { data: rows };
    };
    const count = (tour) => env.DB._db.prepare('SELECT COUNT(*) n FROM tournaments WHERE tour = ?').get(tour).n;
    const kv = async (tour) => (await cache.getStale(env, 'calendar-year', tour, '2027'))?.data?.data?.length;
    async function run(iso) { vi.setSystemTime(new Date(iso)); await handleScheduled(env, { scheduledTime: Date.parse(iso) }); }

    // Distinct ids per season, so a next-year row cannot hide a lost one.
    const page2 = (year, pageNo, tour) => seasonPage(year, pageNo, tour).data.map(r => ({ ...r, id: r.id + (Number(year) - 2027) * 1e6 }));
    const season = (tour) => env.DB._db.prepare("SELECT COUNT(*) n FROM tournaments WHERE tour = ? AND json_extract(payload, '$.calendarYear') = '2027'").get(tour).n;
    const day = async (d) => { for (const h of ['00', '06', '12', '18']) await run(`2027-01-${d}T${h}:00:00Z`); };
    let failDays;
    let pages = 0;
    const feed = () => calendarPage.mockImplementation(async (_e, tour, year, pageNo) => {
        pages += 1;
        if (failDays(new Date().toISOString().slice(8, 10), tour, year)) throw new Error('feed 500');
        return { data: Number(year) === 2027 ? page2(year, pageNo, tour) : [] };
    });

    it('a calendar pull that runs out of calls keeps every stored event and finishes the next day', async () => {
        failDays = () => false; feed();
        await day('06'); await day('07');
        expect([season('ATP'), season('WTA')]).toEqual([900, 900]);
        failDays = (d) => d === '13';
        await day('13');
        const seen = [];
        for (const d of ['14', '15']) {
            pages = 0; await day(d); expect(pages).toBeLessThanOrEqual(10);
            seen.push([season('ATP'), season('WTA'), await kv('ATP'), await kv('WTA')].join('/'));
        }
        expect(seen).toEqual(['900/900/900/900', '900/900/900/900']);
        const oldest = env.DB._db.prepare("SELECT MIN(fetched_at) t FROM tournaments WHERE tour='WTA'").get().t;
        expect(oldest.slice(0, 10)).toBe('2027-01-15');
    }, 20000);

    it('an item that fails on its retry day is tried again the day after', async () => {
        failDays = () => false; feed();
        await day('06'); await day('07');
        failDays = (d, tour, year) => tour === 'WTA' && Number(year) === 2027 && (d === '14' || d === '15');
        await day('13'); await day('14'); await day('15'); await day('16');
        const oldest = env.DB._db.prepare("SELECT MIN(fetched_at) t FROM tournaments WHERE tour='WTA'").get().t;
        expect(oldest.slice(0, 10)).toBe('2027-01-16');
    }, 20000);

    it('a rankings pull that runs out of calls keeps every stored player', async () => {
        let fail = false;
        rankingsPage.mockImplementation(async (_e, tour, pageNo) => {
            if (fail && pageNo === 4) { fail = false; throw new Error('feed 500'); }
            const rows = [];
            for (let i = (pageNo - 1) * 200; i < Math.min(pageNo * 200, 1500); i++) rows.push({ position: i + 1, point: 5, date: '2027-01-11', player: { id: i + 1, name: `P${i}` } });
            return { data: rows };
        });
        const players = () => env.DB._db.prepare("SELECT COUNT(*) n FROM standings WHERE tour = 'ATP'").get().n;
        await day('04'); expect(players()).toBe(1500);
        fail = true; await day('11'); expect(players()).toBe(1500);
    });
});
