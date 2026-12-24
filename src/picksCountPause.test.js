// Leaderboard counting pause on real SQLite. Fake D1 never runs the picks SQL.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './index.js';
import { rememberFixtures } from './d1Store.js';
import { resetFixtureStatusMemoryForTests } from './routes/fixtures.js';
import { setPicksNowForTests } from './picksClock.js';
import { readPick } from './picksStore.js';

const ORIGIN = 'https://example.test';
const SECRET = 'test-admin-secret';
const PAUSE_AT = '2026-11-18T18:00:00.000Z';
const PAUSE_MS = Date.parse(PAUSE_AT);

function migration(name) {
    return readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
}

function createSqliteD1() {
    const db = new DatabaseSync(':memory:');
    db.exec(migration('0001_last_good.sql'));
    db.exec(migration('0002_invites.sql'));
    db.exec(migration('0003_picks.sql'));
    function prepare(sql) {
        const st = db.prepare(sql);
        const ops = args => ({
            async run() { return { meta: { changes: Number(st.run(...args).changes) } }; },
            async first() { return st.get(...args) ?? null; },
            async all() { return { results: st.all(...args) }; },
        });
        return { ...ops([]), bind: (...args) => ops(args) };
    }
    return {
        prepare,
        async batch(stmts) {
            const out = [];
            for (const stmt of stmts) out.push(await stmt.run());
            return out;
        },
        _db: db,
    };
}

function mockEnv(vars = {}) {
    const store = new Map();
    return {
        CORS_ORIGIN: ORIGIN,
        ADMIN_SECRET: SECRET,
        DB: createSqliteD1(),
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
        ...vars,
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
                response.headers.forEach((value, key) => { headers[key] = value; });
                store.set(url, { body: await response.clone().text(), headers });
            },
        },
    };
}

function call(path, { method = 'GET', body, cookie, ip, secret } = {}) {
    const headers = {};
    if (method === 'POST') {
        headers.Origin = ORIGIN;
        headers['Content-Type'] = 'application/json';
    }
    if (cookie) headers.Cookie = cookie;
    if (ip) headers['CF-Connecting-IP'] = ip;
    if (secret) headers['x-admin-secret'] = SECRET;
    return new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(body === undefined ? {} : body) : undefined,
    });
}

function cookiePair(response) {
    const lines = typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [response.headers.get('set-cookie')].filter(Boolean);
    const line = lines.find(value => value && value.startsWith('__Host-tw_session=')) || '';
    return line.split(';')[0];
}

async function member(env, email, displayName, ip) {
    const issued = await worker.fetch(call('/api/admin/invites', { method: 'POST', secret: true, body: {} }), env);
    expect(issued.status).toBe(200);
    const inviteCode = (await issued.json()).data.code;
    const res = await worker.fetch(call('/api/auth/register', {
        method: 'POST',
        ip,
        body: { firstName: 'Ada', lastName: 'Lovelace', password: 'secret1', email, displayName, inviteCode },
    }), env);
    expect(res.status, email).toBe(200);
    return cookiePair(res);
}

function fixture(overrides = {}) {
    return {
        matchKey: 'early',
        tournamentKey: '900',
        tournamentName: 'Nitto ATP Finals',
        tier: 'tour',
        eventType: 'ATP Singles',
        date: '2026-11-18',
        time: '18:00',
        startsAtUtc: '2026-11-18T17:00:00.000Z',
        status: 'Not Started',
        round: 'Round Robin',
        roundId: 1,
        player1Key: '10',
        player1Name: 'Alcaraz',
        player2Key: '11',
        player2Name: 'Sinner',
        winner: '',
        setScores: [],
        ...overrides,
    };
}

function live(overrides = {}) {
    return {
        matchKey: 'early',
        player1Key: '10',
        player2Key: '11',
        tournamentKey: '900',
        roundId: 1,
        status: 'Finished',
        statusText: 'Finished',
        winner: '10',
        setScores: ['6-4', '6-3'],
        ...overrides,
    };
}

describe('picks leaderboard counting pause', () => {
    let env;
    let now;

    beforeEach(() => {
        env = mockEnv();
        installMockCaches();
        now = Date.parse('2026-11-16T12:00:00.000Z');
        setPicksNowForTests(() => now);
        resetFixtureStatusMemoryForTests();
    });

    afterEach(() => {
        setPicksNowForTests();
        resetFixtureStatusMemoryForTests();
        delete globalThis.caches;
        vi.restoreAllMocks();
    });

    async function seedGradedPair() {
        const ada = await member(env, 'pause-ada@example.test', 'Ada P', '203.0.113.40');
        await rememberFixtures(env, 'ATP', [
            fixture({ matchKey: 'early', startsAtUtc: '2026-11-18T17:00:00.000Z' }),
            fixture({
                matchKey: 'exact',
                startsAtUtc: PAUSE_AT,
                player1Key: '20',
                player2Key: '21',
                player1Name: 'Zverev',
                player2Name: 'Medvedev',
            }),
        ]);
        expect((await worker.fetch(call('/api/picks', {
            method: 'POST', cookie: ada, ip: '203.0.113.40',
            body: { matchKey: 'early', playerKey: '10' },
        }), env)).status).toBe(200);
        expect((await worker.fetch(call('/api/picks', {
            method: 'POST', cookie: ada, ip: '203.0.113.40',
            body: { matchKey: 'exact', playerKey: '20' },
        }), env)).status).toBe(200);
        env.TENNIS_CACHE._store.set('tw:livescore3:ATP:all', JSON.stringify({
            data: [
                live({ matchKey: 'early' }),
                live({ matchKey: 'exact', player1Key: '20', player2Key: '21', winner: '20' }),
            ],
            cachedAt: '2026-11-16T12:00:00.000Z',
        }));
        return ada;
    }

    async function board(cookie) {
        const res = await worker.fetch(call('/api/leaderboard', { cookie }), env);
        expect(res.status).toBe(200);
        return res.json();
    }

    it('wrangler.toml starts counting paused and no pick counts with that value', async () => {
        const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
        const match = toml.match(/^\s*PICKS_COUNT_PAUSED_FROM\s*=\s*"([^"]+)"/m);
        expect(match?.[1]).toBe('2026-01-01T00:00:00Z');
        const ada = await seedGradedPair();
        env.PICKS_COUNT_PAUSED_FROM = match[1];
        const paused = await board(ada);
        expect(paused.countingPaused).toBe(true);
        expect(paused.data).toEqual([]);
        expect((await readPick(env, 'pause-ada@example.test', 'early')).result).toBe('correct');
        expect((await readPick(env, 'pause-ada@example.test', 'exact')).result).toBe('correct');
    });

    it('missing or empty pauses every pick', async () => {
        const ada = await seedGradedPair();
        const unset = await board(ada);
        expect(unset.countingPaused).toBe(true);
        expect(unset.data).toEqual([]);

        env.PICKS_COUNT_PAUSED_FROM = '   ';
        const empty = await board(ada);
        expect(empty.countingPaused).toBe(true);
        expect(empty.data).toEqual([]);
    });

    it('off turns counting on', async () => {
        const ada = await seedGradedPair();
        env.PICKS_COUNT_PAUSED_FROM = 'off';
        const on = await board(ada);
        expect(on.countingPaused).toBe(false);
        expect(on.data).toEqual([
            { rank: 1, displayName: 'Ada P', points: 2, graded: 2, isMe: true },
        ]);
    });

    it('a set pause keeps save, lock and grade, and the board stays empty', async () => {
        const ada = await seedGradedPair();
        env.PICKS_COUNT_PAUSED_FROM = PAUSE_AT;

        const paused = await board(ada);
        expect(paused.countingPaused).toBe(true);
        expect(paused.data).toEqual([]);

        const early = await readPick(env, 'pause-ada@example.test', 'early');
        const exact = await readPick(env, 'pause-ada@example.test', 'exact');
        expect(early).toMatchObject({ result: 'correct', lock_at: Date.parse('2026-11-18T17:00:00.000Z') });
        expect(exact).toMatchObject({ result: 'correct', lock_at: PAUSE_MS });
        expect(early.locked_at).not.toBeNull();
        expect(exact.locked_at).not.toBeNull();

        const mine = await worker.fetch(call('/api/picks/mine', { cookie: ada }), env);
        const picks = (await mine.json()).data.picks;
        expect(picks.find(pick => pick.matchKey === 'exact').result).toBe('correct');
        expect(picks.find(pick => pick.matchKey === 'early').result).toBe('correct');
    });

    it('a match that locks exactly at the pause time does not count', async () => {
        const ada = await seedGradedPair();
        env.PICKS_COUNT_PAUSED_FROM = PAUSE_AT;
        const paused = await board(ada);
        expect(paused.countingPaused).toBe(true);
        expect(paused.data).toEqual([]);
        const exact = await readPick(env, 'pause-ada@example.test', 'exact');
        expect(exact.lock_at).toBe(PAUSE_MS);
        expect(exact.result).toBe('correct');
    });

    it.each([
        undefined,
        '',
        ' ',
        'OFF',
        ' off ',
        'of',
        'false',
        '0',
        '2020-01-01T00:00:00Z',
        '2099-01-01T00:00:00Z',
    ])('setting %j pauses counting and returns no rows', async (value) => {
        const ada = await seedGradedPair();
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        if (value === undefined) delete env.PICKS_COUNT_PAUSED_FROM;
        else env.PICKS_COUNT_PAUSED_FROM = value;
        const paused = await board(ada);
        expect(paused.countingPaused).toBe(true);
        expect(paused.data).toEqual([]);
        error.mockRestore();
    });

    it('the exact value off turns counting on', async () => {
        const ada = await seedGradedPair();
        env.PICKS_COUNT_PAUSED_FROM = 'off';
        const on = await board(ada);
        expect(on.countingPaused).toBe(false);
        expect(on.data).toEqual([
            { rank: 1, displayName: 'Ada P', points: 2, graded: 2, isMe: true },
        ]);
    });

    it('every paused setting returns an empty board', async () => {
        const ada = await seedGradedPair();
        const cases = [
            '2099-01-01T00:00:00Z',
            '2026-01-01T00:00:00Z',
            undefined,
            '',
            '   ',
            'not-a-utc-time',
        ];
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        for (const value of cases) {
            if (value === undefined) delete env.PICKS_COUNT_PAUSED_FROM;
            else env.PICKS_COUNT_PAUSED_FROM = value;
            const paused = await board(ada);
            expect(paused.countingPaused, String(value)).toBe(true);
            expect(paused.data, String(value)).toEqual([]);
        }
        error.mockRestore();
        env.PICKS_COUNT_PAUSED_FROM = 'off';
        const on = await board(ada);
        expect(on.countingPaused).toBe(false);
        expect(on.data).toEqual([
            { rank: 1, displayName: 'Ada P', points: 2, graded: 2, isMe: true },
        ]);
    });

    it('an invalid value pauses every pick and logs an error', async () => {
        const ada = await seedGradedPair();
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        env.PICKS_COUNT_PAUSED_FROM = 'not-a-utc-time';
        const paused = await board(ada);
        expect(paused.countingPaused).toBe(true);
        expect(paused.data).toEqual([]);
        expect(error).toHaveBeenCalled();
        expect((await readPick(env, 'pause-ada@example.test', 'early')).result).toBe('correct');
        expect((await readPick(env, 'pause-ada@example.test', 'exact')).result).toBe('correct');
    });

    it('clearing the variable leaves counting paused', async () => {
        const ada = await seedGradedPair();
        env.PICKS_COUNT_PAUSED_FROM = PAUSE_AT;
        expect((await board(ada)).data).toEqual([]);

        delete env.PICKS_COUNT_PAUSED_FROM;
        const cleared = await board(ada);
        expect(cleared.countingPaused).toBe(true);
        expect(cleared.data).toEqual([]);
        expect((await readPick(env, 'pause-ada@example.test', 'exact')).result).toBe('correct');
    });

    it('no public or member route can change the switch', async () => {
        const ada = await seedGradedPair();
        env.PICKS_COUNT_PAUSED_FROM = PAUSE_AT;
        const sneaky = await worker.fetch(call('/api/leaderboard?PICKS_COUNT_PAUSED_FROM=', { cookie: ada }), env);
        expect((await sneaky.json()).countingPaused).toBe(true);
        const posted = await worker.fetch(call('/api/picks', {
            method: 'POST', cookie: ada, ip: '203.0.113.40',
            body: { matchKey: 'early', playerKey: '10', PICKS_COUNT_PAUSED_FROM: '' },
        }), env);
        expect(posted.status).toBe(409);
        expect(env.PICKS_COUNT_PAUSED_FROM).toBe(PAUSE_AT);
        expect((await board(ada)).countingPaused).toBe(true);
    });

    it('leaderboard stays an array with countingPaused and spends no feed call or KV write', async () => {
        const ada = await member(env, 'pause-empty@example.test', 'Empty P', '203.0.113.41');
        env.PICKS_COUNT_PAUSED_FROM = 'off';
        const puts = [];
        const originalPut = env.TENNIS_CACHE.put.bind(env.TENNIS_CACHE);
        env.TENNIS_CACHE.put = async (key, value) => {
            puts.push(String(key));
            return originalPut(key, value);
        };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
            throw new Error('feed call');
        });
        const res = await worker.fetch(call('/api/leaderboard', { cookie: ada }), env);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(Array.isArray(body.data)).toBe(true);
        expect(body.data).toEqual([]);
        expect(body.countingPaused).toBe(false);
        expect(puts).toEqual([]);
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});
