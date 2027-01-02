import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { handleScheduled } from './index.js';
import { cache } from './cache.js';
import { createMemoryD1 } from './d1Memory.js';
import { rememberTournaments } from './d1Store.js';
import { handleCalendar } from './routes/calendar.js';
import { isMainTourTier } from './transforms/matchstatLive.js';
import { isJanuaryFirstUtcWeek } from './cronSchedule.js';
import {
    BUSY_LIMITS,
    FEED_LIMITS,
    GROUP_EVENTS,
    GROUP_LIVE,
    GROUP_RANKINGS,
    GROUP_SCHEDULE,
    activeGroupCap,
    tourEventsInPlay,
} from './feedBudget.js';
import { withPublicRead, withUpstreamClass, UPSTREAM_PUBLIC } from './upstreamClass.js';

const calendar = vi.fn();
const calendarPage = vi.fn();
const rankingsPage = vi.fn();
const rankingsPaged = vi.fn();
const tournamentResults = vi.fn();
const tournamentFixtures = vi.fn();
const tournamentInfo = vi.fn();
const liveEvents = vi.fn();

vi.mock('./apiClient.js', async (importOriginal) => {
    const orig = await importOriginal();
    return {
        ...orig,
        rapidAPI: {
            ...orig.rapidAPI,
            calendar: (...args) => calendar(...args),
            calendarPage: (...args) => calendarPage(...args),
            rankingsPage: (...args) => rankingsPage(...args),
            rankingsPaged: (...args) => rankingsPaged(...args),
            tournamentResults: (...args) => tournamentResults(...args),
            tournamentFixtures: (...args) => tournamentFixtures(...args),
            tournamentInfo: (...args) => tournamentInfo(...args),
            liveEvents: (...args) => liveEvents(...args),
        },
    };
});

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
                store.set(url, { body: await response.clone().text(), headers: {} });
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
        date: `${date}T00:00:00.000Z`,
        court: { name: 'Hard' },
        coutry: { name: 'Australia', acronym: 'AUS' },
        draw_size: 32,
    };
}

const ATP_UNITED = event(22340, 'United Cup - Australia', 'United Cup', '2027-01-01');
const ATP_BRISBANE = event(22341, 'Brisbane International - Brisbane', 'ATP 250', '2027-01-04');
const ATP_HONGKONG = event(22342, 'Hong Kong Tennis Open - Hong Kong', 'ATP 250', '2027-01-04');
const ATP_ADELAIDE = event(22343, 'Adelaide International - Adelaide', 'ATP 250', '2027-01-11');
const ATP_AUCKLAND = event(22344, 'ASB Classic - Auckland', 'ATP 250', '2027-01-11');
const ATP_AO = event(22345, 'Australian Open - Melbourne', 'Grand Slam', '2027-01-18');
const WTA_UNITED = event(17470, 'United Cup - Australia', 'WTA 500', '2027-01-04');
const WTA_BRISBANE = event(17471, 'Brisbane International - Brisbane', 'WTA 500', '2027-01-04');
const WTA_AUCKLAND = event(17472, 'ASB Classic - Auckland', 'WTA 250', '2027-01-04');
const WTA_ADELAIDE = event(17473, 'Adelaide International - Adelaide', 'WTA 500', '2027-01-11');
const WTA_HOBART = event(17474, 'Hobart International - Hobart', 'WTA 250', '2027-01-11');
const WTA_AO = event(17475, 'Australian Open - Melbourne', 'Grand Slam', '2027-01-18');
const ATP_2026 = event(21326, 'Paris Masters', 'ATP Masters 1000', '2026-11-02');
const MIDYEAR = event(31001, 'Halle Open', 'ATP 500', '2026-06-15');

const ATP_2027 = [ATP_UNITED, ATP_BRISBANE, ATP_HONGKONG, ATP_ADELAIDE, ATP_AUCKLAND, ATP_AO];
const WTA_2027 = [WTA_UNITED, WTA_BRISBANE, WTA_AUCKLAND, WTA_ADELAIDE, WTA_HOBART, WTA_AO];

function masterCalendarPlan(when) {
    const dow = when.getUTCDay();
    const year = when.getUTCFullYear();
    if (dow === 3) return { tour: 'ATP', year };
    if (dow === 4) return { tour: 'WTA', year };
    if (dow === 5) return { tour: 'ATP', year: year + 1 };
    if (dow === 6) return { tour: 'WTA', year: year + 1 };
    return null;
}

function expectedCalendarPlan(when) {
    const plan = masterCalendarPlan(when);
    if (!plan) return null;
    if (isJanuaryFirstUtcWeek(when) && (when.getUTCDay() === 5 || when.getUTCDay() === 6)) {
        return { tour: plan.tour, year: when.getUTCFullYear() };
    }
    return plan;
}

function utcDays(fromIso, toIso) {
    const days = [];
    for (let t = Date.parse(fromIso); t <= Date.parse(toIso); t += 86_400_000) {
        days.push(new Date(t));
    }
    return days;
}

describe('January calendar read path and cron plan', () => {
    let env;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
        env = mockEnv();
        installMockCaches();
        globalThis.fetch = vi.fn(async () => {
            throw new Error('real fetch is not allowed');
        });
        calendar.mockReset();
        calendarPage.mockReset();
        calendarPage.mockImplementation(async (_env, tour, year, pageNo) => {
            if (Number(pageNo) > 1) return { data: [] };
            return calendar(_env, tour, year);
        });
        calendar.mockImplementation(async (_env, tour, year) => ({
            data: [{
                id: 1,
                name: 'Open',
                tier: String(tour).toUpperCase() === 'WTA' ? 'WTA 250' : 'ATP 250',
                date: `${year}-06-01T00:00:00.000Z`,
            }],
        }));
        rankingsPage.mockReset();
        rankingsPage.mockImplementation(async (_env, _tour, pageNo) => {
            if (Number(pageNo) > 1) return { data: [] };
            return rankingsPaged(_env, _tour);
        });
        rankingsPaged.mockReset();
        rankingsPaged.mockResolvedValue({
            data: [{ position: 1, point: 100, date: '2027-01-04', player: { id: 1, name: 'Ada' } }],
        });
        tournamentResults.mockReset();
        tournamentResults.mockResolvedValue({ data: { singles: [] } });
        tournamentFixtures.mockReset();
        tournamentFixtures.mockResolvedValue({ data: [] });
        tournamentInfo.mockReset();
        tournamentInfo.mockResolvedValue({ data: { name: 'Event' } });
        liveEvents.mockReset();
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

    async function seedStoredSeason() {
        vi.setSystemTime(new Date('2026-12-28T16:06:33.587Z'));
        await rememberTournaments(env, 'ATP', [ATP_2026], { replace: true, year: '2026' });
        await rememberTournaments(env, 'ATP', ATP_2027, { replace: true, year: '2027' });
        await rememberTournaments(env, 'WTA', WTA_2027, { replace: true, year: '2027' });
        await cache.set(env, 24 * 60 * 60, { data: [ATP_2026] }, 'calendar-year', 'ATP', '2026');
        await cache.set(env, 24 * 60 * 60, { data: ATP_2027 }, 'calendar-year', 'ATP', '2027');
        await cache.set(env, 24 * 60 * 60, { data: WTA_2027 }, 'calendar-year', 'WTA', '2027');
        env.TENNIS_CACHE._store.delete('tw:calendar-year:ATP:2026');
        env.TENNIS_CACHE._store.delete('tw:calendar-year:ATP:2027');
        env.TENNIS_CACHE._store.delete('tw:calendar-year:WTA:2027');
        globalThis.caches.default._store.clear();
        calendar.mockClear();
        calendarPage.mockClear();
    }

    it('keeps United Cup on the main-tour calendar when the rank label is not 250/500', () => {
        expect(isMainTourTier('United Cup', 'United Cup - Australia')).toBe(true);
        expect(isMainTourTier('ATP 250', 'Brisbane International')).toBe(true);
        expect(isMainTourTier('Challenger 75', 'Some Challenger')).toBe(false);
    });

    it('serves stored 2027 events on 2 Jan 2027, including United Cup in the spanning week', async () => {
        await seedStoredSeason();
        vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
        const publicEnv = withPublicRead(withUpstreamClass(env, UPSTREAM_PUBLIC));

        const spanning = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2026-12-28&dateStop=2027-01-03'),
            publicEnv,
        );
        expect(spanning.map(row => row.tournamentKey)).toEqual(['22340']);
        expect(spanning[0].startDate).toBe('2027-01-01');

        const defaultWeek = await handleCalendar(get('/api/calendar?tour=ATP'), publicEnv);
        expect(defaultWeek.map(row => row.tournamentKey)).toEqual(['22340']);

        const january = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2027-01-01&dateStop=2027-01-31'),
            publicEnv,
        );
        expect(january.map(row => row.tournamentKey).sort()).toEqual(
            ['22340', '22341', '22342', '22343', '22344', '22345'],
        );

        const wtaJanuary = await handleCalendar(
            get('/api/calendar?tour=WTA&dateStart=2027-01-01&dateStop=2027-01-31'),
            publicEnv,
        );
        expect(wtaJanuary.map(row => row.tournamentKey).sort()).toEqual(
            ['17470', '17471', '17472', '17473', '17474', '17475'],
        );

        expect(calendar).not.toHaveBeenCalled();
        expect(calendarPage).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('still serves a mid-year week from stored rows without a feed call', async () => {
        vi.setSystemTime(new Date('2026-06-15T12:00:00.000Z'));
        await rememberTournaments(env, 'ATP', [MIDYEAR], { replace: true, year: '2026' });
        await cache.set(env, 24 * 60 * 60, { data: [MIDYEAR] }, 'calendar-year', 'ATP', '2026');
        calendar.mockClear();
        const publicEnv = withPublicRead(withUpstreamClass(env, UPSTREAM_PUBLIC));
        const rows = await handleCalendar(
            get('/api/calendar?tour=ATP&dateStart=2026-06-15&dateStop=2026-06-21'),
            publicEnv,
        );
        expect(rows.map(row => row.tournamentKey)).toEqual(['31001']);
        expect(calendar).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it.each(utcDays('2026-12-24T00:00:00.000Z', '2027-01-10T00:00:00.000Z').map(day => [
        day.toISOString().slice(0, 10),
        day,
    ]))('requests the planned calendar tour/year on %s', async (_label, day) => {
        const when = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 0, 0, 0));
        vi.setSystemTime(when);
        const dayEnv = mockEnv();
        await handleScheduled(dayEnv, { scheduledTime: when.getTime() });
        const expected = expectedCalendarPlan(when);
        const requested = calendarPage.mock.calls
            .filter(args => Number(args[3]) === 1)
            .map(args => ({ tour: String(args[1]).toUpperCase(), year: Number(args[2]) }));
        if (!expected) {
            expect(requested).toEqual([]);
        } else {
            expect(requested).toEqual([expected]);
        }
    });

    it('pins the combined cron plan and feed caps from 28 Dec 2026 through 10 Jan 2027', async () => {
        const slate = {
            ATP: [ATP_UNITED, ATP_BRISBANE, ATP_HONGKONG, ATP_ADELAIDE, ATP_AUCKLAND, ATP_AO],
            WTA: [WTA_UNITED, WTA_BRISBANE, WTA_AUCKLAND, WTA_ADELAIDE, WTA_HOBART, WTA_AO],
        };
        for (const day of utcDays('2026-12-28T00:00:00.000Z', '2027-01-10T00:00:00.000Z')) {
            const when = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 12, 0, 0));
            vi.setSystemTime(when);
            const dayEnv = mockEnv();
            await rememberTournaments(dayEnv, 'ATP', slate.ATP, { replace: true, year: '2027' });
            await rememberTournaments(dayEnv, 'WTA', slate.WTA, { replace: true, year: '2027' });

            const inPlay = await tourEventsInPlay(dayEnv, when);
            const busy = inPlay > 4;
            const limits = busy ? BUSY_LIMITS : FEED_LIMITS;
            expect(await activeGroupCap(dayEnv, GROUP_SCHEDULE, when)).toBe(limits.matchSchedule);
            expect(await activeGroupCap(dayEnv, GROUP_RANKINGS, when)).toBe(limits.rankingsAndCalendars);
            expect(await activeGroupCap(dayEnv, GROUP_EVENTS, when)).toBe(limits.drawsAndResults);
            expect(await activeGroupCap(dayEnv, GROUP_LIVE, when)).toBe(limits.liveScores);
            const daily = limits.matchSchedule + limits.rankingsAndCalendars
                + limits.drawsAndResults + limits.liveScores + limits.spare;
            expect(daily).toBe(50);
            expect(daily).toBeLessThanOrEqual(FEED_LIMITS.dailyCap);
            expect(limits.rankingsAndCalendars).toBeLessThanOrEqual(busy ? 8 : 10);

            calendarPage.mockClear();
            rankingsPage.mockClear();
            await handleScheduled(dayEnv, { scheduledTime: when.getTime() });
            const dow = when.getUTCDay();
            const calendarCalls = calendarPage.mock.calls.filter(args => Number(args[3]) === 1);
            if (dow === 1 || dow === 2) {
                expect(rankingsPage.mock.calls.length).toBeGreaterThan(0);
                expect(String(rankingsPage.mock.calls[0][1]).toUpperCase()).toBe(dow === 1 ? 'ATP' : 'WTA');
                expect(calendarCalls).toEqual([]);
            } else {
                const planned = expectedCalendarPlan(when);
                expect(rankingsPage.mock.calls).toEqual([]);
                if (!planned) {
                    expect(calendarCalls).toEqual([]);
                } else {
                    expect(calendarCalls.map(args => ({
                        tour: String(args[1]).toUpperCase(),
                        year: Number(args[2]),
                    }))).toEqual([planned]);
                }
            }
            expect(calendarPage.mock.calls.length + rankingsPage.mock.calls.length)
                .toBeLessThanOrEqual(limits.rankingsAndCalendars);
        }
    });

    it('keeps daily calendar and rankings call counts unchanged across 2027', async () => {
        for (const day of utcDays('2027-01-01T00:00:00.000Z', '2027-12-31T00:00:00.000Z')) {
            const when = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 0, 0, 0));
            vi.setSystemTime(when);
            calendarPage.mockClear();
            rankingsPage.mockClear();
            const dayEnv = mockEnv();
            await handleScheduled(dayEnv, { scheduledTime: when.getTime() });
            const master = masterCalendarPlan(when);
            const planned = expectedCalendarPlan(when);
            const calendarCalls = calendarPage.mock.calls.length;
            const rankingCalls = rankingsPage.mock.calls.length;
            if (when.getUTCDay() === 1 || when.getUTCDay() === 2) {
                expect(rankingCalls).toBeGreaterThan(0);
                expect(calendarCalls).toBe(0);
            } else if (master) {
                expect(calendarCalls).toBeGreaterThan(0);
                expect(rankingCalls).toBe(0);
                expect(Number(calendarPage.mock.calls[0][2])).toBe(planned.year);
            } else {
                expect(calendarCalls).toBe(0);
                expect(rankingCalls).toBe(0);
            }
            expect(calendarCalls + rankingCalls).toBeLessThanOrEqual(10);
        }
    }, 60000);

    it('does not call the feed from public calendar reads', async () => {
        await seedStoredSeason();
        vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
        calendar.mockClear();
        calendarPage.mockClear();
        const paths = [
            '/api/calendar?tour=ATP',
            '/api/calendar?tour=WTA',
            '/api/calendar?tour=ATP&dateStart=2026-12-28&dateStop=2027-01-03',
            '/api/calendar?tour=ATP&dateStart=2027-01-01&dateStop=2027-01-31',
            '/api/calendar?tour=WTA&dateStart=2027-01-04&dateStop=2027-01-10',
        ];
        for (const path of paths) {
            const res = await worker.fetch(get(path), env, { waitUntil() {} });
            expect(res.status).toBe(200);
        }
        expect(calendar).not.toHaveBeenCalled();
        expect(calendarPage).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });
});
