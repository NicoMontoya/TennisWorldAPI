import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import worker, { handleScheduled } from './index.js';
import { createSqliteD1 } from './sqliteD1.js';
import { readDraw, rememberTournaments } from './d1Store.js';
import { warmWeekDraws } from './cronDraws.js';
import { buildOfficialRecord, officialDrawKvKey } from './officialDraw.js';
import { handleDraws } from './routes/draws.js';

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

function match(id, roundId, p1, p2, winner) {
    return {
        id,
        date: '2027-01-18',
        roundId,
        player1Id: p1,
        player2Id: p2,
        ...(winner ? { match_winner: winner, result: '6-4 6-3' } : {}),
        player1: { name: `Player ${p1}` },
        player2: { name: `Player ${p2}` },
    };
}

describe('January draw finals', () => {
    let env;

    beforeEach(() => {
        vi.useFakeTimers();
        env = mockEnv(createSqliteD1(join(process.cwd(), 'migrations')));
        installMockCaches();
        calendar.mockReset();
        calendarPage.mockReset();
        calendarPage.mockImplementation(async (inner, tour, year, pageNo) => {
            if (Number(pageNo) > 1) return { data: [] };
            return calendar(inner, tour, year);
        });
        rankingsPage.mockReset();
        rankingsPage.mockImplementation(async (inner, tour, pageNo) => {
            if (Number(pageNo) > 1) return { data: [] };
            return rankingsPaged(inner, tour);
        });
        rankingsPaged.mockReset();
        rankingsPaged.mockResolvedValue({ data: [{ position: 1, point: 100, date: '2026-12-21', player: { id: 1, name: 'Ada' } }] });
        tournamentResults.mockReset();
        tournamentFixtures.mockReset();
        tournamentInfo.mockReset();
        tournamentFixtures.mockResolvedValue({ data: [] });
        tournamentInfo.mockResolvedValue({ data: { name: 'Event' } });
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.useRealTimers();
        delete globalThis.caches;
        vi.restoreAllMocks();
    });

    it('stores each January final within a day and skips events that have not started', async () => {
        const event = (id, name, tier, date, fin) => ({
            id, name, tier, date: `${date}T00:00:00.000Z`, fin,
        });
        const slate = {
            ATP: [
                event(1, 'United Cup', 'ATP 250', '2027-01-01', '2027-01-10T10:00:00Z'),
                event(2, 'Brisbane International', 'ATP 250', '2027-01-03', '2027-01-10T09:00:00Z'),
                event(3, 'Hong Kong Open', 'ATP 250', '2027-01-03', '2027-01-10T10:00:00Z'),
                event(4, 'Adelaide International', 'ATP 250', '2027-01-10', '2027-01-16T09:00:00Z'),
                event(5, 'ASB Classic Auckland', 'ATP 250', '2027-01-10', '2027-01-16T04:00:00Z'),
                event(6, 'Australian Open', 'Grand Slam', '2027-01-17', '2027-01-31T12:00:00Z'),
            ],
            WTA: [
                event(12, 'Brisbane International', 'WTA 500', '2027-01-03', '2027-01-10T07:00:00Z'),
                event(13, 'ASB Classic Auckland', 'WTA 250', '2027-01-03', '2027-01-10T04:00:00Z'),
                event(14, 'Adelaide International', 'WTA 500', '2027-01-10', '2027-01-16T07:00:00Z'),
                event(15, 'Hobart International', 'WTA 250', '2027-01-10', '2027-01-16T07:00:00Z'),
                event(16, 'Australian Open', 'Grand Slam', '2027-01-17', '2027-01-30T11:00:00Z'),
            ],
        };
        calendar.mockImplementation(async (_env, tour, year) => ({
            data: String(year) === '2027' ? slate[tour] : [],
        }));
        for (const tour of ['ATP', 'WTA']) {
            await rememberTournaments(env, tour, slate[tour], { replace: true, year: '2027' });
        }
        const all = [...slate.ATP.map(item => ['ATP', item]), ...slate.WTA.map(item => ['WTA', item])];
        const refreshes = {};
        const drawCalls = {};
        tournamentResults.mockImplementation(async (_env, tour, id) => {
            const found = all.find(([name, item]) => name === tour && String(item.id) === String(id));
            const key = `${tour}:${id}`;
            const stamp = new Date().toISOString();
            refreshes[key] = refreshes[key] || [];
            refreshes[key].push(stamp);
            const day = stamp.slice(0, 10);
            drawCalls[day] = (drawCalls[day] || 0) + 1;
            const done = Date.now() >= Date.parse(found[1].fin);
            return { data: { singles: done ? [match(1, 10, 101, 202, 101), match(2, 12, 101, 303, 101)] : [match(1, 10, 101, 202, 101)] } };
        });
        tournamentFixtures.mockImplementation(async () => {
            const day = new Date().toISOString().slice(0, 10);
            drawCalls[day] = (drawCalls[day] || 0) + 1;
            return { data: [] };
        });
        tournamentInfo.mockImplementation(async () => {
            const day = new Date().toISOString().slice(0, 10);
            drawCalls[day] = (drawCalls[day] || 0) + 1;
            return { data: { name: 'Event' } };
        });

        const storedAt = {};
        const start = Date.parse('2027-01-01T00:00:00.000Z');
        for (let i = 0; i < 36 * 4; i++) {
            const when = start + i * 6 * 60 * 60 * 1000;
            vi.setSystemTime(when);
            await handleScheduled(env, { scheduledTime: when });
            for (const [tour, item] of all) {
                const key = `${tour}:${item.id}`;
                if (storedAt[key]) continue;
                const saved = await readDraw(env, tour, String(item.id));
                const final = saved?.payload?.rounds?.some(round => Number(round.roundId) === 12
                    && (round.matches || []).some(row => row.winner));
                if (final) storedAt[key] = new Date(when).toISOString();
            }
        }

        expect(Math.max(0, ...Object.values(drawCalls))).toBeLessThanOrEqual(9);
        for (const [tour, item] of all) {
            const key = `${tour}:${item.id}`;
            const firstAllowed = Date.parse(item.date) - 24 * 60 * 60 * 1000;
            for (const stamp of refreshes[key] || []) {
                expect(Date.parse(stamp)).toBeGreaterThanOrEqual(firstAllowed);
            }
            expect(storedAt[key], `${tour} ${item.name}`).toBeTruthy();
            expect(Date.parse(storedAt[key])).toBeLessThanOrEqual(Date.parse(item.fin) + 24 * 60 * 60 * 1000);
            expect(Date.parse(storedAt[key])).toBeGreaterThanOrEqual(Date.parse(item.fin));
            const infoCalls = tournamentInfo.mock.calls.filter(args => args[1] === tour && String(args[2]) === String(item.id));
            expect(infoCalls.length).toBeLessThanOrEqual(1);
        }
        expect(refreshes['ATP:4'].every(stamp => Date.parse(stamp) >= Date.parse('2027-01-09T00:00:00.000Z'))).toBe(true);
        expect(refreshes['ATP:6'].every(stamp => Date.parse(stamp) >= Date.parse('2027-01-16T00:00:00.000Z'))).toBe(true);
    }, 60000);

    it('stores the final of a 12-day event that ends on Monday', async () => {
        const fin = Date.parse('2027-01-18T16:00:00.000Z');
        await rememberTournaments(env, 'ATP', [{
            id: 77, name: 'Harbour Open', tier: 'ATP 250', date: '2027-01-07T00:00:00.000Z',
        }], { replace: true, year: '2027' });
        calendar.mockResolvedValue({ data: [] });
        const stamps = [];
        tournamentResults.mockImplementation(async () => {
            stamps.push(new Date().toISOString());
            const done = Date.now() >= fin;
            return { data: { singles: done ? [match(2, 12, 101, 202, 101)] : [match(1, 9, 101, 202, 101)] } };
        });

        let stored = '';
        const start = Date.parse('2027-01-05T00:00:00.000Z');
        for (let i = 0; i < 16 * 4; i++) {
            const when = start + i * 6 * 60 * 60 * 1000;
            vi.setSystemTime(when);
            await warmWeekDraws(env, new Date(when), 9);
            const saved = await readDraw(env, 'ATP', '77');
            if (!stored && saved?.payload?.rounds?.some(round => Number(round.roundId) === 12 && round.matches.some(row => row.winner))) {
                stored = new Date(when).toISOString();
            }
        }
        expect(stamps.every(stamp => Date.parse(stamp) >= Date.parse('2027-01-06T00:00:00.000Z'))).toBe(true);
        expect(stored).toBeTruthy();
        expect(Date.parse(stored)).toBeGreaterThanOrEqual(fin);
        expect(Date.parse(stored)).toBeLessThanOrEqual(fin + 24 * 60 * 60 * 1000);
    });

    it('keeps every active event in the tour-wide schedule and score lists', async () => {
        const events = [
            { id: 700, name: 'Brisbane International', tier: 'ATP 250', date: '2027-01-04T00:00:00.000Z' },
            { id: 701, name: 'Hong Kong Open', tier: 'ATP 250', date: '2027-01-04T00:00:00.000Z' },
        ];
        await rememberTournaments(env, 'ATP', events, { replace: true, year: '2027' });
        tournamentResults.mockResolvedValue({ data: { singles: [] } });
        tournamentFixtures.mockImplementation(async (_env, _tour, id) => ({
            data: [{ ...match(9000 + Number(id), 6, Number(id), Number(id) + 50), date: '2027-01-05T10:00:00.000Z' }],
        }));
        const when = Date.parse('2027-01-05T00:00:00.000Z');
        vi.setSystemTime(when);
        await handleScheduled(env, { scheduledTime: when });
        const keys = async path => {
            const res = await worker.fetch(new Request(`https://example.test${path}`), env, { waitUntil() {} });
            const body = await res.json();
            return (Array.isArray(body) ? body : body.data).map(row => row.matchKey).sort();
        };
        expect(await keys('/api/fixtures?tour=ATP')).toEqual(['9700', '9701']);
        expect(await keys('/api/livescore?tour=ATP')).toEqual(['9700', '9701']);
        expect(await keys('/api/fixtures?tour=ATP&tournamentKey=700')).toEqual(['9700']);
    });

    it('stores a corrected final 90 minutes later and then stops calling', async () => {
        await rememberTournaments(env, 'ATP', [{
            id: 88, name: 'Harbour Open', tier: 'ATP 250', date: '2027-01-07T00:00:00.000Z',
        }], { replace: true, year: '2027' });
        let score = '6-4 6-3';
        tournamentResults.mockImplementation(async () => ({
            data: { singles: [{ ...match(2, 12, 101, 202, 101), result: score }] },
        }));
        const first = Date.parse('2027-01-18T16:00:00.000Z');
        vi.setSystemTime(first);
        await warmWeekDraws(env, new Date(first), 9);
        const stored = await readDraw(env, 'ATP', '88');
        expect(stored.payload.rounds.some(round => Number(round.roundId) === 12 && round.matches.some(row => row.winner))).toBe(true);

        score = '7-6 6-4';
        const later = first + 90 * 60 * 1000;
        vi.setSystemTime(later);
        const before = tournamentResults.mock.calls.length;
        await warmWeekDraws(env, new Date(later), 9);
        expect(tournamentResults.mock.calls.length).toBe(before + 1);
        const corrected = await readDraw(env, 'ATP', '88');
        const final = corrected.payload.rounds.flatMap(round => round.matches || []).find(row => Number(row.roundId) === 12);
        expect(final.setScores).toEqual(['7-6', '6-4']);

        const after = tournamentResults.mock.calls.length;
        vi.setSystemTime(later + 6 * 60 * 60 * 1000);
        await warmWeekDraws(env, new Date(later + 6 * 60 * 60 * 1000), 9);
        expect(tournamentResults.mock.calls.length).toBe(after);
    });

    it('runs the extra final update after the event end date', async () => {
        await rememberTournaments(env, 'ATP', [{
            id: 89, name: 'Harbour Open', tier: 'ATP 250', date: '2027-01-01T00:00:00.000Z',
        }], { replace: true, year: '2027' });
        tournamentResults.mockImplementation(async () => ({
            data: { singles: [match(2, 12, 101, 202, 101)] },
        }));
        const first = Date.parse('2027-01-12T12:00:00.000Z');
        vi.setSystemTime(first);
        await warmWeekDraws(env, new Date(first), 9);
        expect((await readDraw(env, 'ATP', '89'))?.payload).toBeTruthy();

        const later = Date.parse('2027-01-20T12:00:00.000Z');
        vi.setSystemTime(later);
        const before = tournamentResults.mock.calls.length;
        await warmWeekDraws(env, new Date(later), 9);
        expect(tournamentResults.mock.calls.length).toBe(before + 1);
    });

    it('adds three rounds of results to an official draw without changing its order', async () => {
        const slots = [['101', '102'], ['103', '104'], ['105', '106'], ['107', '108']];
        const built = buildOfficialRecord({
            tournamentKey: '9010',
            season: '2027',
            tour: 'ATP',
            sourceHost: 'atptour.com',
            checkedAt: '2027-01-01',
            slots,
        });
        expect(built.ok, built.error).toBe(true);
        env.TENNIS_CACHE._store.set(officialDrawKvKey('ATP', '9010', '2027'), JSON.stringify(built.record));
        await rememberTournaments(env, 'ATP', [{
            id: 9010, name: 'Official Open', tier: 'ATP 250', date: '2027-02-01T00:00:00.000Z',
        }], { replace: true, year: '2027' });

        const firstRound = [
            match(1, 9, 101, 102),
            match(2, 9, 103, 104),
            match(3, 9, 105, 106),
            match(4, 9, 107, 108),
        ];
        tournamentFixtures.mockResolvedValue({ data: firstRound });
        tournamentResults.mockResolvedValue({ data: { singles: [] } });
        tournamentInfo.mockResolvedValue({ data: { name: 'Official Open' } });

        vi.setSystemTime(Date.parse('2027-01-31T00:00:00.000Z'));
        await warmWeekDraws(env, new Date('2027-01-31T00:00:00.000Z'), 9);
        let saved = await readDraw(env, 'ATP', '9010');
        expect(saved.payload.slotOrderVerified).toBe(true);
        const order = saved.payload.rounds.find(round => Number(round.roundId) === 9)
            .matches.map(row => `${row.player1Key}-${row.player2Key}`);
        expect(order).toEqual(['101-102', '103-104', '105-106', '107-108']);

        const played = {
            1: firstRound.map(row => ({ ...row, match_winner: row.player1Id, result: '6-4 6-3' })),
            2: [
                match(5, 10, 101, 103, 101),
                match(6, 10, 105, 107, 105),
            ],
            3: [match(7, 12, 101, 105, 101)],
        };
        for (const [offset, round] of [[1, 1], [2, 2], [3, 3]]) {
            const when = Date.parse('2027-01-31T00:00:00.000Z') + offset * 24 * 60 * 60 * 1000;
            vi.setSystemTime(when);
            const singles = [];
            for (let step = 1; step <= round; step++) singles.push(...played[step]);
            tournamentResults.mockResolvedValue({ data: { singles } });
            tournamentFixtures.mockResolvedValue({ data: [] });
            await warmWeekDraws(env, new Date(when), 9);
        }

        saved = await readDraw(env, 'ATP', '9010');
        expect(saved.payload.slotOrderVerified).toBe(true);
        expect(saved.payload.rounds.find(round => Number(round.roundId) === 9)
            .matches.map(row => `${row.player1Key}-${row.player2Key}`)).toEqual(order);
        for (const roundId of [9, 10, 12]) {
            const round = saved.payload.rounds.find(item => Number(item.roundId) === roundId);
            expect(round.matches.every(row => row.winner)).toBe(true);
        }

        vi.setSystemTime(Date.parse('2027-02-04T00:00:00.000Z'));
        tournamentResults.mockResolvedValue({ data: { singles: played[3] } });
        globalThis.caches.default = { async match() { return undefined; }, async put() {}, async delete() { return true; } };
        await handleDraws(new Request('https://example.test/api/draws?tournamentKey=9010&tour=ATP'), env);
        saved = await readDraw(env, 'ATP', '9010');
        expect(saved.payload.rounds.find(round => Number(round.roundId) === 9).matches.every(row => row.winner)).toBe(true);
        expect(saved.payload.rounds.find(round => Number(round.roundId) === 10).matches.every(row => row.winner)).toBe(true);
    });
});
