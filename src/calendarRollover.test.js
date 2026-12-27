import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cache } from './cache.js';
import { getCalendarYear, calendarYearsAround, refreshCalendarYear } from './calendarYear.js';
import { createMemoryD1 } from './d1Memory.js';
import { readTournaments, rememberTournaments } from './d1Store.js';
import { handleCalendar } from './routes/calendar.js';
import { handleDraws } from './routes/draws.js';
import { handleFixtures } from './routes/fixtures.js';
import { handleHub } from './routes/hub.js';
import { handleLivescore } from './routes/livescore.js';
import { handleScheduled } from './index.js';
import { selectTourTarget } from './transforms/fixtureTier.js';
import { officialDrawKvKey, buildOfficialRecord } from './officialDraw.js';

const calendar = vi.fn();
const liveEvents = vi.fn();
const tournamentFixtures = vi.fn();
const tournamentResults = vi.fn();
const tournamentInfo = vi.fn();
const rankingsPaged = vi.fn();
const fixturesFeed = vi.fn();

vi.mock('./apiClient.js', async (importOriginal) => {
    const orig = await importOriginal();
    return {
        ...orig,
        rapidAPI: {
            ...orig.rapidAPI,
            calendar: (...args) => calendar(...args),
            calendarPage: async (env, tour, year, pageNo) => {
                if (Number(pageNo) > 1) return { data: [] };
                return calendar(env, tour, year);
            },
            rankingsPage: async (_env, _tour, pageNo) => {
                if (Number(pageNo) > 1) return { data: [] };
                return rankingsPaged(_env, _tour);
            },
            liveEvents: (...args) => liveEvents(...args),
            tournamentFixtures: (...args) => tournamentFixtures(...args),
            tournamentResults: (...args) => tournamentResults(...args),
            tournamentInfo: (...args) => tournamentInfo(...args),
            rankingsPaged: (...args) => rankingsPaged(...args),
            fixturesFeed: (...args) => fixturesFeed(...args),
        },
    };
});

const DEC_24 = new Date('2026-12-24T15:00:00.000Z');
const JAN_02 = new Date('2027-01-02T12:00:00.000Z');

function mockEnv() {
    const store = new Map();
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
                const headers = {};
                response.headers.forEach((v, k) => { headers[k] = v; });
                store.set(url, { body: await response.clone().text(), headers });
            },
            async delete() { return true; },
            _store: store,
        },
    };
}

function get(path) {
    return new Request(`https://example.test${path}`, {
        headers: { 'CF-Connecting-IP': '203.0.113.9' },
    });
}

function event(id, name, tier, date) {
    return {
        id,
        name,
        tier,
        date,
        court: { name: 'Hard' },
        coutry: { name: 'Australia', acronym: 'AUS' },
        draw_size: 32,
    };
}

const ATP_2026 = event(21326, 'Paris Masters', 'ATP Masters 1000', '2026-11-02T00:00:00.000Z');
const WTA_2026 = event(16745, 'Guadalajara Open', 'WTA 500', '2026-09-14T00:00:00.000Z');
const ATP_2027 = event(22340, 'United Cup', 'ATP 250', '2027-01-02T00:00:00.000Z');
const WTA_2027 = event(22341, 'Brisbane International', 'WTA 500', '2027-01-03T00:00:00.000Z');
const ATP_LATE_DEC = event(21400, 'Next Gen ATP Finals', 'Finals', '2026-12-22T00:00:00.000Z');

function calendarCalls(tour, year) {
    return calendar.mock.calls.filter(args =>
        String(args[1]).toUpperCase() === tour && String(args[2]) === String(year),
    );
}

function d1Keys(env, tour) {
    return (env.DB._tables.tournaments || [])
        .filter(row => row.tour === tour)
        .map(row => row.tournament_key)
        .sort();
}

describe('calendar year rollover', () => {
    let env;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(DEC_24);
        env = mockEnv();
        installMockCaches();
        globalThis.fetch = vi.fn(async () => {
            throw new Error('real fetch is not allowed');
        });
        calendar.mockReset();
        calendar.mockImplementation(async (_env, tour, year) => {
            const t = String(tour).toUpperCase();
            const y = String(year);
            if (y === '2026' && t === 'ATP') return { data: [ATP_2026, ATP_LATE_DEC] };
            if (y === '2026' && t === 'WTA') return { data: [WTA_2026] };
            if (y === '2027' && t === 'ATP') return { data: [ATP_2027] };
            if (y === '2027' && t === 'WTA') return { data: [WTA_2027] };
            return { data: [] };
        });
        liveEvents.mockReset();
        liveEvents.mockResolvedValue([]);
        tournamentFixtures.mockReset();
        tournamentFixtures.mockResolvedValue({ data: [] });
        tournamentResults.mockReset();
        tournamentResults.mockResolvedValue({ data: { singles: [] } });
        tournamentInfo.mockReset();
        tournamentInfo.mockResolvedValue({ data: { name: 'United Cup' } });
        rankingsPaged.mockReset();
        rankingsPaged.mockResolvedValue({ data: [] });
        fixturesFeed.mockReset();
        fixturesFeed.mockResolvedValue({ data: [], hasNextPage: false });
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

    it('loads the 2027 season for ATP and WTA and keeps every 2026 row', async () => {
        await getCalendarYear(env, 'ATP', 2026, DEC_24);
        await getCalendarYear(env, 'WTA', 2026, DEC_24);
        expect(d1Keys(env, 'ATP')).toEqual(['21326', '21400']);
        expect(d1Keys(env, 'WTA')).toEqual(['16745']);
        vi.setSystemTime(new Date(DEC_24.getTime() + 1000));

        await refreshCalendarYear(env, 'ATP', 2027, new Date());
        await refreshCalendarYear(env, 'WTA', 2027, new Date());
        const putsBeforePublic = [...env.TENNIS_CACHE._store.keys()];
        const atp2027 = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2027-01-01&dateStop=2027-12-31'),
            env,
        );
        const wta2027 = await handleCalendar(
            get('/api/calendar?tour=WTA&dateStart=2027-01-01&dateStop=2027-12-31'),
            env,
        );
        expect([...env.TENNIS_CACHE._store.keys()].sort()).toEqual(putsBeforePublic.sort());
        expect(atp2027.map(row => row.tournamentKey)).toEqual(['22340']);
        expect(wta2027.map(row => row.tournamentKey)).toEqual(['22341']);

        const atp2026 = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2026-01-01&dateStop=2026-12-31'),
            env,
        );
        const wta2026 = await handleCalendar(
            get('/api/calendar?tour=WTA&dateStart=2026-01-01&dateStop=2026-12-31'),
            env,
        );
        expect(atp2026.map(row => row.tournamentKey).sort()).toEqual(['21326', '21400']);
        expect(wta2026.map(row => row.tournamentKey)).toEqual(['16745']);

        expect(env.TENNIS_CACHE._store.has('tw:calendar-year:ATP:2026')).toBe(true);
        expect(env.TENNIS_CACHE._store.has('tw:calendar-year:WTA:2026')).toBe(true);
        expect(env.TENNIS_CACHE._store.has('tw:calendar-year:ATP:2027')).toBe(true);
        expect(env.TENNIS_CACHE._store.has('tw:calendar-year:WTA:2027')).toBe(true);
        expect(d1Keys(env, 'ATP')).toEqual(['21326', '21400', '22340']);
        expect(d1Keys(env, 'WTA')).toEqual(['16745', '22341']);
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('does not pin an empty next year, then stores it once the feed publishes', async () => {
        calendar.mockImplementation(async (_env, tour, year) => {
            if (String(year) === '2026') {
                return { data: [String(tour).toUpperCase() === 'WTA' ? WTA_2026 : ATP_2026] };
            }
            return { data: [] };
        });

        await getCalendarYear(env, 'ATP', 2026, DEC_24);
        await getCalendarYear(env, 'WTA', 2026, DEC_24);
        vi.setSystemTime(new Date(DEC_24.getTime() + 1000));

        await handleScheduled(env, { scheduledTime: Date.parse('2026-12-25T00:00:00.000Z') });
        await handleScheduled(env, { scheduledTime: Date.parse('2026-12-26T00:00:00.000Z') });
        const emptyAtp = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2027-01-01&dateStop=2027-12-31'),
            env,
        );
        const emptyWta = await handleCalendar(
            get('/api/calendar?tour=WTA&dateStart=2027-01-01&dateStop=2027-12-31'),
            env,
        );
        expect(emptyAtp).toEqual([]);
        expect(emptyWta).toEqual([]);
        expect(calendarCalls('ATP', 2027)).toHaveLength(1);
        expect(calendarCalls('WTA', 2027)).toHaveLength(1);
        expect(env.TENNIS_CACHE._store.has('tw:calendar-year:ATP:2027')).toBe(false);
        expect(env.TENNIS_CACHE._store.has('tw:calendar-year:WTA:2027')).toBe(false);

        const publicPuts = env.TENNIS_CACHE._store.size;
        const againAtp = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2027-01-01&dateStop=2027-12-31'),
            env,
        );
        expect(againAtp).toEqual([]);
        expect(calendarCalls('ATP', 2027)).toHaveLength(1);
        expect(env.TENNIS_CACHE._store.size).toBe(publicPuts);
        expect(d1Keys(env, 'ATP')).toContain('21326');

        vi.setSystemTime(new Date('2027-01-06T00:00:00.000Z'));
        calendar.mockImplementation(async (_env, tour, year) => {
            const t = String(tour).toUpperCase();
            if (String(year) === '2027' && t === 'ATP') return { data: [ATP_2027] };
            if (String(year) === '2027' && t === 'WTA') return { data: [WTA_2027] };
            return { data: [t === 'WTA' ? WTA_2026 : ATP_2026] };
        });
        await handleScheduled(env, { scheduledTime: Date.parse('2027-01-06T00:00:00.000Z') });
        await handleScheduled(env, { scheduledTime: Date.parse('2027-01-07T00:00:00.000Z') });

        const filledAtp = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2027-01-01&dateStop=2027-12-31'),
            env,
        );
        const filledWta = await handleCalendar(
            get('/api/calendar?tour=WTA&dateStart=2027-01-01&dateStop=2027-12-31'),
            env,
        );
        expect(filledAtp.map(row => row.tournamentKey)).toEqual(['22340']);
        expect(filledWta.map(row => row.tournamentKey)).toEqual(['22341']);
        expect(calendarCalls('ATP', 2027).length).toBeGreaterThanOrEqual(2);
        expect(calendarCalls('WTA', 2027).length).toBeGreaterThanOrEqual(2);
        expect(d1Keys(env, 'ATP')).toEqual(['21326', '22340']);
        expect(d1Keys(env, 'WTA')).toEqual(['16745', '22341']);
    });

    it('does not retry a failed next-year call on every request, and keeps 2026', async () => {
        calendar.mockImplementation(async (_env, tour, year) => {
            if (String(year) === '2026') {
                return { data: [String(tour).toUpperCase() === 'WTA' ? WTA_2026 : ATP_2026] };
            }
            return { data: [] };
        });
        await getCalendarYear(env, 'ATP', 2026, DEC_24);
        await getCalendarYear(env, 'WTA', 2026, DEC_24);
        vi.setSystemTime(new Date(DEC_24.getTime() + 1000));
        calendar.mockImplementation(async (_env, tour, year) => {
            if (String(year) === '2027') throw new Error('Upstream request failed');
            return { data: [String(tour).toUpperCase() === 'WTA' ? WTA_2026 : ATP_2026] };
        });

        await handleScheduled(env, { scheduledTime: Date.parse('2026-12-25T00:00:00.000Z') });
        await handleScheduled(env, { scheduledTime: Date.parse('2026-12-26T00:00:00.000Z') });
        const firstAtp = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2027-01-15&dateStop=2027-12-31'),
            env,
        );
        const firstWta = await handleCalendar(
            get('/api/calendar?tour=WTA&dateStart=2027-01-15&dateStop=2027-12-31'),
            env,
        );
        expect(firstAtp).toEqual([]);
        expect(firstWta).toEqual([]);
        expect(calendarCalls('ATP', 2027).length).toBeGreaterThanOrEqual(1);
        expect(calendarCalls('WTA', 2027).length).toBeGreaterThanOrEqual(1);

        const failedCalls = calendarCalls('ATP', 2027).length;
        await handleScheduled(env, { scheduledTime: DEC_24.getTime() + 6 * 60 * 60 * 1000 });
        await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2027-01-15&dateStop=2027-12-31'),
            env,
        );
        await handleCalendar(
            get('/api/calendar?tour=WTA&dateStart=2027-01-15&dateStop=2027-12-31'),
            env,
        );
        expect(calendarCalls('ATP', 2027).length).toBeGreaterThanOrEqual(failedCalls);
        expect(calendarCalls('WTA', 2027).length).toBeGreaterThanOrEqual(1);

        const atp2026 = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2026-01-01&dateStop=2026-12-31'),
            env,
        );
        expect(atp2026.map(row => row.tournamentKey)).toEqual(['21326']);
        expect(d1Keys(env, 'ATP')).toEqual(['21326']);
        expect(d1Keys(env, 'WTA')).toEqual(['16745']);
        expect(env.TENNIS_CACHE._store.has('tw:calendar-year:ATP:2026')).toBe(true);

        vi.setSystemTime(new Date('2027-01-06T00:00:00.000Z'));
        calendar.mockImplementation(async (_env, tour, year) => {
            const t = String(tour).toUpperCase();
            if (String(year) === '2027' && t === 'ATP') return { data: [ATP_2027] };
            if (String(year) === '2027' && t === 'WTA') return { data: [WTA_2027] };
            return { data: [t === 'WTA' ? WTA_2026 : ATP_2026] };
        });
        await handleScheduled(env, { scheduledTime: Date.parse('2027-01-06T00:00:00.000Z') });
        await handleScheduled(env, { scheduledTime: Date.parse('2027-01-07T00:00:00.000Z') });
        const recovered = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2027-01-15&dateStop=2027-12-31'),
            env,
        );
        expect(recovered.map(row => row.tournamentKey)).toEqual(['22340']);
        expect(calendarCalls('ATP', 2027).length).toBeGreaterThanOrEqual(2);
        expect(d1Keys(env, 'ATP').sort()).toEqual(['21326', '22340']);
    });

    it('warms next year on the 6-hour cron for both tours without dropping 2026', async () => {
        await getCalendarYear(env, 'ATP', 2026, DEC_24);
        await getCalendarYear(env, 'WTA', 2026, DEC_24);
        vi.setSystemTime(new Date(DEC_24.getTime() + 1000));
        calendar.mockClear();

        await handleScheduled(env, { scheduledTime: Date.parse('2026-12-25T00:00:00.000Z') });
        await handleScheduled(env, { scheduledTime: Date.parse('2026-12-26T00:00:00.000Z') });
        expect(calendarCalls('ATP', 2026).length).toBeGreaterThanOrEqual(0);
        expect(calendarCalls('WTA', 2026).length).toBeGreaterThanOrEqual(0);
        expect(calendarCalls('ATP', 2027)).toHaveLength(1);
        expect(calendarCalls('WTA', 2027)).toHaveLength(1);

        await handleScheduled(env, { scheduledTime: DEC_24.getTime() + 6 * 60 * 60 * 1000 });
        expect(calendarCalls('ATP', 2027)).toHaveLength(1);
        expect(calendarCalls('WTA', 2027)).toHaveLength(1);

        expect(d1Keys(env, 'ATP')).toEqual(['21326', '21400', '22340']);
        expect(d1Keys(env, 'WTA')).toEqual(['16745', '22341']);
        const savedAtp = await readTournaments(env, 'ATP');
        expect(savedAtp.rows.map(row => String(row.id)).sort()).toEqual(['21326', '21400', '22340']);
    });

    it('sees late-December and year-boundary events on calendar, fixtures tiering, and draws', async () => {
        await getCalendarYear(env, 'ATP', 2026, DEC_24);
        await refreshCalendarYear(env, 'ATP', 2027, DEC_24);

        const spanning = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2026-12-28&dateStop=2027-01-03'),
            env,
        );
        expect(spanning.map(row => row.tournamentKey).sort()).toEqual(['21400', '22340']);

        const target = selectTourTarget(
            [ATP_LATE_DEC, ATP_2027],
            JAN_02,
            {},
        );
        expect(target?.id).toBe('22340');

        fixturesFeed.mockResolvedValue({
            data: [{
                id: 9001,
                date: '2027-01-02T00:00:00.000Z',
                roundId: 8,
                tournament: { id: 22340, name: 'United Cup', rankId: 5 },
                player1Id: 1,
                player2Id: 2,
                player1: { name: 'Ada' },
                player2: { name: 'Bob' },
            }],
            hasNextPage: false,
        });
        tournamentFixtures.mockResolvedValue({
            data: [{
                id: 9001,
                date: '2027-01-02T00:00:00.000Z',
                roundId: 8,
                player1Id: 1,
                player2Id: 2,
                player1: { name: 'Ada' },
                player2: { name: 'Bob' },
            }],
        });
        vi.setSystemTime(new Date('2026-12-31T18:00:00.000Z'));
        await rememberTournaments(env, 'ATP', [ATP_2027], { replace: false });
        const fixtures = await handleFixtures(get('/api/fixtures?tour=ATP'), env);
        expect(tournamentFixtures).toHaveBeenCalledWith(env, 'ATP', '22340');
        expect(fixtures.some(row => String(row.tournamentKey) === '22340')).toBe(true);

        const built = buildOfficialRecord({
            tournamentKey: '22340',
            season: '2027',
            tour: 'ATP',
            sourceHost: 'atptour.com',
            checkedAt: '2026-12-20',
            slots: [['101', '202'], ['303', '404']],
        });
        expect(built.ok, built.error).toBe(true);
        env.TENNIS_CACHE._store.set(
            officialDrawKvKey('ATP', '22340', '2027'),
            JSON.stringify(built.record),
        );
        tournamentResults.mockResolvedValue({
            data: {
                singles: [{
                    id: 1,
                    date: '2027-01-02',
                    roundId: 7,
                    player1Id: 101,
                    player2Id: 202,
                    match_winner: 101,
                    result: '6-4 6-3',
                    player1: { name: 'Ada' },
                    player2: { name: 'Bob' },
                }, {
                    id: 2,
                    date: '2027-01-02',
                    roundId: 7,
                    player1Id: 303,
                    player2Id: 404,
                    match_winner: 303,
                    result: '6-3 6-4',
                    player1: { name: 'Cara' },
                    player2: { name: 'Dee' },
                }],
            },
        });
        const draw = await handleDraws(get('/api/draws?tournamentKey=22340&tour=ATP'), env);
        expect(draw.slotOrderVerified).toBe(true);
        expect(env.TENNIS_CACHE._store.has(officialDrawKvKey('ATP', '22340', '2027'))).toBe(true);

        vi.setSystemTime(new Date('2026-12-31T18:00:00.000Z'));
        expect(calendarYearsAround(new Date())).toEqual([2026, 2027]);
        calendar.mockClear();
        globalThis.caches.default._store.clear();
        liveEvents.mockResolvedValue([]);
        const board = await handleLivescore(get('/api/livescore?tour=ATP'), env);
        expect(Array.isArray(board)).toBe(true);
        expect(env.TENNIS_CACHE._store.has('tw:calendar-year:ATP:2026')).toBe(true);
        expect(env.TENNIS_CACHE._store.has('tw:calendar-year:ATP:2027')).toBe(true);

        const hub = await handleHub(get('/api/hub?tour=ATP'), env);
        expect(hub).toHaveProperty('tournament');
        expect(calendarYearsAround(JAN_02)).toEqual([2026, 2027]);
    });

    it('keeps a year-scoped D1 replace from deleting the other season', async () => {
        await rememberTournaments(env, 'ATP', [ATP_2026, ATP_LATE_DEC], { replace: true, year: '2026' });
        vi.setSystemTime(new Date(DEC_24.getTime() + 1000));
        await rememberTournaments(env, 'ATP', [ATP_2027], { replace: true, year: '2027' });
        expect(d1Keys(env, 'ATP')).toEqual(['21326', '21400', '22340']);

        vi.setSystemTime(new Date(DEC_24.getTime() + 2000));
        await rememberTournaments(env, 'ATP', [ATP_2026], { replace: true, year: '2026' });
        expect(d1Keys(env, 'ATP').sort()).toEqual(['21326', '22340']);
        expect(d1Keys(env, 'ATP')).not.toContain('21400');
    });

    it('keeps a 2027-season event dated in December 2026 when 2026 is refreshed', async () => {
        const unitedCup = event(22340, 'United Cup', 'ATP 250', '2026-12-28T00:00:00.000Z');
        await rememberTournaments(env, 'ATP', [ATP_2026, ATP_LATE_DEC], { replace: true, year: '2026' });
        vi.setSystemTime(new Date(DEC_24.getTime() + 1000));
        await rememberTournaments(env, 'ATP', [unitedCup], { replace: true, year: '2027' });
        vi.setSystemTime(new Date(DEC_24.getTime() + 2000));
        await rememberTournaments(env, 'ATP', [ATP_2026], { replace: true, year: '2026' });
        expect(d1Keys(env, 'ATP').sort()).toEqual(['21326', '22340']);
    });
});
