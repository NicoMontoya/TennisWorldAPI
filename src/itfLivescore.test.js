import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from './index.js';
import { createMemoryD1 } from './d1Memory.js';
import { rememberDraw, rememberFixtures, rememberTournaments } from './d1Store.js';
import { resetLivescoreFetchMemoryForTests } from './routes/livescore.js';
import { readFixtureBoard } from './routes/fixtures.js';
import { decideGrade } from './picksGrade.js';

const NOW = new Date('2027-01-02T20:36:00.000Z');

const ITF_EVENTS = [
    ['91001', 'M15 Monastir'],
    ['91002', 'M25 Bali'],
    ['91003', 'M25 Marrakech'],
];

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

function fixture(tournamentKey, tournamentName, matchKey, date, startsAtUtc, extra = {}) {
    return {
        matchKey,
        tournamentKey,
        tournamentName,
        date,
        startsAtUtc,
        status: 'Not Started',
        round: 'Round 1',
        roundId: 4,
        eventType: 'ATP Singles',
        tier: extra.tier || 'itf',
        player1Key: '11',
        player1Name: 'Ada',
        player2Key: '22',
        player2Name: 'Bea',
        winner: '',
        setScores: [],
        ...extra,
    };
}

function countByEvent(rows) {
    const counts = {};
    for (const [, name] of ITF_EVENTS) counts[name] = 0;
    for (const row of rows || []) {
        const name = row?.tournamentName;
        if (counts[name] != null) counts[name] += 1;
    }
    return counts;
}

describe('stale ITF livescore rows', () => {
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
        vi.restoreAllMocks();
    });

    it('drops past ITF fixtures that never receive a stored result', async () => {
        await rememberTournaments(env, 'ATP', [{
            id: 22340, name: 'United Cup - Australia', tier: 'United Cup', date: '2027-01-04T00:00:00.000Z',
        }], { replace: true, year: '2027' });

        const stored = [];
        let n = 1;
        for (const [id, name] of ITF_EVENTS) {
            for (let i = 0; i < 8; i++) {
                stored.push(fixture(id, name, String(1000 + n++), '2026-12-31', '2026-12-31T10:00:00.000Z'));
            }
            for (let i = 0; i < 4; i++) {
                stored.push(fixture(id, name, String(1000 + n++), '2027-01-01', '2027-01-01T10:00:00.000Z'));
            }
        }
        stored.push(fixture('22340', 'United Cup - Australia', '9002', '2027-01-02', '2027-01-02T10:00:00.000Z', {
            tier: 'tour',
            round: 'Round Robin',
            roundId: 8,
        }));
        await rememberFixtures(env, 'ATP', stored);

        const before = countByEvent(stored);
        expect(before).toEqual({
            'M15 Monastir': 12,
            'M25 Bali': 12,
            'M25 Marrakech': 12,
        });

        let writes = 0;
        const prepare = env.DB.prepare.bind(env.DB);
        env.DB.prepare = (sql) => {
            if (!/^\s*SELECT/i.test(String(sql))) writes += 1;
            return prepare(sql);
        };

        const res = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
            headers: { 'CF-Connecting-IP': '203.0.113.90' },
        }), env, { waitUntil() {} });
        expect(res.status).toBe(200);
        const data = (await res.json()).data || [];
        const after = countByEvent(data);
        expect(after).toEqual({
            'M15 Monastir': 0,
            'M25 Bali': 0,
            'M25 Marrakech': 0,
        });
        expect(data.some(row => String(row.matchKey) === '9002')).toBe(true);
        expect(data.every(row => row.status !== 'Finished' || row.winner)).toBe(true);
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(writes).toBe(0);
        expect(env.TENNIS_CACHE._puts).toEqual([]);
    });

    it('keeps a stale ITF row when the stored draw already has the result', async () => {
        await rememberFixtures(env, 'ATP', [
            fixture('91001', 'M15 Monastir', '1001', '2026-12-31', '2026-12-31T10:00:00.000Z'),
        ]);
        await rememberDraw(env, 'ATP', '91001', {
            tournamentKey: '91001',
            name: 'M15 Monastir',
            rounds: [{
                round: 'Round 1',
                roundId: 4,
                matches: [{
                    matchKey: '1001',
                    player1Key: '11',
                    player2Key: '22',
                    winner: '22',
                    setScores: ['6-4', '6-3'],
                    status: 'Finished',
                    tournamentKey: '91001',
                }],
            }],
        }, '2027-01-02T04:00:00.000Z');

        let drawQueries = 0;
        let fixtureQueries = 0;
        const prepare = env.DB.prepare.bind(env.DB);
        env.DB.prepare = (sql) => {
            if (/FROM draws/i.test(String(sql))) drawQueries += 1;
            if (/FROM fixtures/i.test(String(sql))) fixtureQueries += 1;
            return prepare(sql);
        };

        const res = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
            headers: { 'CF-Connecting-IP': '203.0.113.92' },
        }), env, { waitUntil() {} });
        expect(res.status).toBe(200);
        const row = ((await res.json()).data || []).find(item => String(item.matchKey) === '1001');
        expect(row?.status).toBe('Finished');
        expect(String(row?.winner)).toBe('22');
        expect(drawQueries).toBe(1);
        expect(fixtureQueries).toBe(1);

        const settled = await readFixtureBoard(env, { tour: 'ATP', tournamentKey: '91001' }, [{
            matchKey: '1001',
            tournamentKey: '91001',
            player1Key: '11',
            player2Key: '22',
            status: 'Not Started',
            winner: '',
            setScores: [],
        }], NOW);
        const grade = decideGrade(settled.rows[0], {
            picked_player_key: '22', player1_key: '11', player2_key: '22', result: 'pending', void_reason: '',
        }, NOW.getTime());
        expect(grade.result).toBe('correct');
        expect(String(row.winner)).toBe(String(settled.rows[0].winner));
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(env.TENNIS_CACHE._puts).toEqual([]);
    });
});
