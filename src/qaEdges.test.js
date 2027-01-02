import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from './index.js';
import { cache } from './cache.js';
import { createMemoryD1 } from './d1Memory.js';
import { rememberDraw, rememberFixtures, rememberTournaments } from './d1Store.js';
import { storeBuiltDraw } from './drawBuild.js';
import { readFixtureBoard } from './routes/fixtures.js';
import { decideGrade } from './picksGrade.js';
import { resetLivescoreFetchMemoryForTests } from './routes/livescore.js';

const NOW = new Date('2027-01-02T04:00:00.000Z');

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

function fixture(tour, tournamentKey, matchKey, extra = {}) {
    return {
        matchKey,
        tournamentKey,
        tournamentName: 'Event',
        date: '2027-01-02',
        startsAtUtc: '2027-01-02T02:00:00.000Z',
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
        finalResult: '',
        ...extra,
    };
}

function finishedDraw(tournamentKey, matchKey) {
    return {
        tournamentKey,
        name: 'Draw',
        rounds: [{
            round: 'Round 1',
            roundId: 4,
            matches: [{
                matchKey,
                player1Key: '11',
                player2Key: '22',
                winner: 'player2',
                setScores: ['4-6', '3-6'],
                status: 'Finished',
                tournamentKey,
            }],
        }],
    };
}

const TOURS = {
    WTA: [
        ['17470', '8002'],
        ['17471', '8101'],
        ['17472', '8201'],
        ['17473', '8301'],
    ],
    ATP: [
        ['22340', '9002'],
        ['22341', '9101'],
        ['22342', '9201'],
        ['22343', '9301'],
    ],
};

async function seedFour(env, tour, { brisbaneStale = false, reverse = false, mixed = false } = {}) {
    const events = reverse ? [...TOURS[tour]].reverse() : TOURS[tour];
    await rememberTournaments(env, tour, events.map(([id], index) => ({
        id: Number(id),
        name: index === 0 ? 'United Cup - Australia' : `Event ${id}`,
        tier: tour === 'WTA' ? 'WTA 500' : 'ATP 250',
        date: '2027-01-04T00:00:00.000Z',
    })), { replace: true, year: '2027' });
    const rows = events.map(([id, matchKey], index) => {
        const extra = {};
        if (brisbaneStale && index === (reverse ? 2 : 1)) {
            extra.status = 'Finished';
            extra.winner = '11';
            extra.setScores = ['6-4', '6-3'];
        } else if (mixed && index % 2 === 1) {
            extra.status = 'Live';
            extra.setScores = ['6-4', '2-1'];
        }
        return fixture(tour, id, matchKey, extra);
    });
    await rememberFixtures(env, tour, rows);
    for (const [id, matchKey] of events) {
        await rememberDraw(env, tour, id, finishedDraw(id, matchKey), '2027-01-02T04:00:00.000Z');
    }
}

async function board(env, tour) {
    const res = await worker.fetch(new Request(`https://example.test/api/livescore?tour=${tour}`, {
        headers: { 'CF-Connecting-IP': '203.0.113.80' },
    }), env, { waitUntil() {} });
    expect(res.status).toBe(200);
    return (await res.json()).data || [];
}

function expectPlayer2(rows, matchKeys) {
    for (const key of matchKeys) {
        const row = rows.find(item => String(item.matchKey) === key);
        expect(row?.status).toBe('Finished');
        expect(String(row?.winner)).toBe('22');
    }
}

describe('four tournaments', () => {
    let env;
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        resetLivescoreFetchMemoryForTests();
        env = mockEnv();
        installCaches();
        globalThis.fetch = vi.fn(async () => { throw new Error('fetch must not run'); });
    });
    afterEach(() => {
        vi.useRealTimers();
        delete globalThis.caches;
        delete globalThis.fetch;
    });

    it.each([
        ['WTA', {}],
        ['ATP', {}],
        ['WTA', { brisbaneStale: true }],
        ['ATP', { brisbaneStale: true }],
        ['WTA', { reverse: true }],
        ['ATP', { reverse: true }],
        ['WTA', { mixed: true }],
        ['ATP', { mixed: true }],
    ])('shows every finished draw on a cold %s board', async (tour, opts) => {
        await seedFour(env, tour, opts);
        const keys = TOURS[tour].map(([, matchKey]) => matchKey);
        expectPlayer2(await board(env, tour), keys);
        expectPlayer2(await board(env, tour), keys);
        vi.setSystemTime(new Date(NOW.getTime() + 3 * 60 * 1000));
        expectPlayer2(await board(env, tour), keys);
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(env.TENNIS_CACHE._puts).toEqual([]);
    });

    it('reads draws once for 17 tournaments and none on repeat', async () => {
        const ids = Array.from({ length: 17 }, (_, i) => String(30000 + i));
        await rememberFixtures(env, 'WTA', ids.map((id, i) => fixture('WTA', id, String(7000 + i))));
        for (const [i, id] of ids.entries()) {
            await rememberDraw(env, 'WTA', id, finishedDraw(id, String(7000 + i)), '2027-01-02T04:00:00.000Z');
        }
        let drawQueries = 0;
        let fixtureQueries = 0;
        let drawSql = '';
        const prepare = env.DB.prepare.bind(env.DB);
        env.DB.prepare = (sql) => {
            if (/FROM draws/i.test(String(sql))) {
                drawQueries += 1;
                drawSql = String(sql);
            }
            if (/FROM fixtures/i.test(String(sql))) fixtureQueries += 1;
            return prepare(sql);
        };
        const first = await board(env, 'WTA');
        expect(drawQueries).toBe(1);
        expect(fixtureQueries).toBe(1);
        expect(drawSql).toMatch(/tournament_key IN \(\?(, \?){15}\)/);
        expect(drawSql).toMatch(/ORDER BY tournament_key/);
        const finished = new Set(first.filter(row => row.status === 'Finished' && String(row.winner) === '22').map(row => String(row.matchKey)));
        expect(finished.size).toBe(16);
        drawQueries = 0;
        fixtureQueries = 0;
        await board(env, 'WTA');
        expect(drawQueries).toBe(0);
        expect(fixtureQueries).toBe(0);
    });

    it.each([
        ['ATP', 17],
        ['WTA', 17],
        ['ATP', 20],
        ['WTA', 20],
    ])('drops only finished %s tournaments when %s draws exceed the overlay cap', async (tour, count) => {
        const unfinishedIds = ['9', ...Array.from({ length: 15 }, (_, i) => String(100 + i))];
        const finishedIds = Array.from({ length: count - unfinishedIds.length }, (_, i) => String(200 + i));
        const ids = [...unfinishedIds, ...finishedIds];
        expect(ids).toHaveLength(count);
        expect(ids).toContain('9');
        const rows = ids.map((id, i) => fixture(tour, id, String(8000 + i), finishedIds.includes(id)
            ? { status: 'Finished', winner: '11', setScores: ['6-4', '6-3'] }
            : {}));
        await rememberFixtures(env, tour, rows);
        for (const [i, id] of ids.entries()) {
            await rememberDraw(env, tour, id, finishedDraw(id, String(8000 + i)), '2027-01-02T04:00:00.000Z');
        }
        let drawQueries = 0;
        let fixtureQueries = 0;
        let drawSql = '';
        const prepare = env.DB.prepare.bind(env.DB);
        env.DB.prepare = (sql) => {
            if (/FROM draws/i.test(String(sql))) {
                drawQueries += 1;
                drawSql = String(sql);
            }
            if (/FROM fixtures/i.test(String(sql))) fixtureQueries += 1;
            return prepare(sql);
        };
        const first = await board(env, tour);
        expect(drawQueries).toBe(1);
        expect(fixtureQueries).toBe(1);
        expect(drawSql).toMatch(/tournament_key IN \(\?(, \?){15}\)/);
        const overlaid = new Set(first.filter(row => row.status === 'Finished' && String(row.winner) === '22').map(row => String(row.tournamentKey)));
        for (const id of unfinishedIds) expect(overlaid.has(id)).toBe(true);
        expect(overlaid.has('9')).toBe(true);
        for (const id of finishedIds) expect(overlaid.has(id)).toBe(false);
        expect(overlaid.size).toBe(16);
        const dropped = ids.filter(id => !overlaid.has(id));
        expect(dropped).toEqual(finishedIds);
        for (const id of dropped) {
            const row = rows.find(item => item.tournamentKey === id);
            expect(row.status).toBe('Finished');
        }
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(env.TENNIS_CACHE._puts).toEqual([]);
    });
});

describe('public narrowed rule', () => {
    afterEach(() => {
        delete globalThis.caches;
        vi.useRealTimers();
    });

    it.each(['ATP', 'WTA'])('a newer finished draw replaces a live cached row on %s', async (tour) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2027-01-02T03:00:00.000Z'));
        const env = mockEnv();
        installCaches();
        const tid = tour === 'WTA' ? '17471' : '22341';
        const matchKey = tour === 'WTA' ? '8102' : '9102';
        const live = {
            tournamentKey: tid,
            name: 'Draw',
            rounds: [{
                round: 'Round 1',
                roundId: 4,
                matches: [{
                    matchKey, player1Key: '11', player2Key: '22', tournamentKey: tid,
                    status: 'Live', winner: '', setScores: ['6-4', '2-1'],
                }],
            }],
        };
        await rememberFixtures(env, tour, [fixture(tour, tid, matchKey, { status: 'Live', setScores: ['6-4', '2-1'] })]);
        await storeBuiltDraw(env, tour, tid, live);
        const cached = await cache.get(env, 'draws14', tid, tour);
        expect(cached.fetchedAt).toBe('2027-01-02T03:00:00.000Z');
        await rememberDraw(env, tour, tid, finishedDraw(tid, matchKey), '2027-01-02T04:00:00.000Z');
        const schedule = fixture(tour, tid, matchKey, { status: 'Live', setScores: ['6-4', '2-1'] });
        const settled = await readFixtureBoard(env, { tour, tournamentKey: tid }, [schedule], NOW);
        const grade = decideGrade(settled.rows[0], {
            picked_player_key: '22', player1_key: '11', player2_key: '22', result: 'pending', void_reason: '',
        }, NOW.getTime());
        expect(grade.result).toBe('correct');

        resetLivescoreFetchMemoryForTests();
        await cache.set(env, 60, [{
            matchKey, tournamentKey: tid, player1Key: '11', player2Key: '22',
            status: 'Live', winner: '', setScores: ['6-4', '2-1'],
        }], 'livescore3', tour, 'all', { fetchedAt: '2027-01-02T03:00:00.000Z' });
        const res = await worker.fetch(new Request(`https://example.test/api/livescore?tour=${tour}`, {
            headers: { 'CF-Connecting-IP': '203.0.113.81' },
        }), env, { waitUntil() {} });
        const row = ((await res.json()).data || []).find(item => String(item.matchKey) === matchKey);
        expect(row?.status).toBe('Finished');
        expect(String(row?.winner)).toBe('22');
    });

    it('a public GET makes no D1 writes', async () => {
        const env = mockEnv();
        installCaches();
        resetLivescoreFetchMemoryForTests();
        await rememberFixtures(env, 'WTA', [fixture('WTA', '17470', '8002')]);
        let writes = 0;
        const prepare = env.DB.prepare.bind(env.DB);
        env.DB.prepare = (sql) => {
            if (!/^\s*SELECT/i.test(String(sql))) writes += 1;
            return prepare(sql);
        };
        const res = await worker.fetch(new Request('https://example.test/api/livescore?tour=WTA', {
            headers: { 'CF-Connecting-IP': '203.0.113.82' },
        }), env, { waitUntil() {} });
        expect(res.status).toBe(200);
        expect(writes).toBe(0);
    });
});
