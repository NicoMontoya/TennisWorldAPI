import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createSqliteD1 } from '../d1Sqlite.js';
import { rememberFixtures } from '../d1Store.js';
import { resetFixtureStatusMemoryForTests, refreshFixturesSchedule } from './fixtures.js';
import { setPicksNowForTests } from '../picksClock.js';
import { SCHEDULE_MAX_AGE_MS } from '../pickMatches.js';

const ORIGIN = 'https://example.test';
const SECRET = 'test-admin-secret';
const START = Date.parse('2026-11-18T18:00:00.000Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function mockEnv() {
    const store = new Map();
    return {
        CORS_ORIGIN: ORIGIN,
        ADMIN_SECRET: SECRET,
        RAPIDAPI_KEY: 'test-rapid-key',
        RAPIDAPI_HARD_STOP: 'off',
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
    const inviteCode = (await issued.json()).data.code;
    const res = await worker.fetch(call('/api/auth/register', {
        method: 'POST', ip,
        body: { firstName: 'Ada', lastName: 'Lovelace', password: 'secret1', email, displayName, inviteCode },
    }), env);
    expect(res.status).toBe(200);
    return cookiePair(res);
}

function fixture(overrides = {}) {
    return {
        matchKey: 'm1', tournamentKey: '900', tournamentName: 'Nitto ATP Finals',
        tier: 'tour', eventType: 'ATP Singles', date: '2026-11-18', time: '19:00',
        startsAtUtc: '2026-11-18T18:00:00.000Z', status: 'Not Started', round: 'Round Robin',
        roundId: 1, player1Key: '10', player1Name: 'Alcaraz', player2Key: '11', player2Name: 'Sinner',
        winner: '', setScores: [], ...overrides,
    };
}

describe('permanent match lock', () => {
    let env;
    beforeEach(() => {
        env = mockEnv();
        installMockCaches();
        resetFixtureStatusMemoryForTests();
    });
    afterEach(() => {
        setPicksNowForTests();
        resetFixtureStatusMemoryForTests();
        delete globalThis.caches;
        delete globalThis.fetch;
        vi.restoreAllMocks();
    });

    const at = (iso) => setPicksNowForTests(() => Date.parse(iso));
    const lockRow = (key, tour = 'ATP') => env.DB._raw.prepare('SELECT * FROM pick_matches WHERE tour = ? AND match_key = ?').get(tour, key);
    async function post(cookie, body) {
        const res = await worker.fetch(call('/api/picks', { method: 'POST', cookie, body }), env);
        return [res.status, await res.json()];
    }

    it('a locked match stays locked after a reschedule, including for a member with no pick', async () => {
        const early = await member(env, 'lock-early@example.test', 'Early', '203.0.113.50');
        const late = await member(env, 'lock-late@example.test', 'Late', '203.0.113.51');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T12:00:00Z');
        expect((await post(early, { matchKey: 'm1', playerKey: '10' }))[0]).toBe(200);
        at('2026-11-18T18:30:00Z');
        expect((await post(late, { matchKey: 'm1', playerKey: '11' }))[0]).toBe(409);
        await rememberFixtures(env, 'ATP', [fixture({ startsAtUtc: '2026-11-19T18:00:00.000Z', date: '2026-11-19' })]);
        expect((await post(late, { matchKey: 'm1', playerKey: '11' }))[0]).toBe(409);
        expect((await post(early, { matchKey: 'm1', playerKey: '11' }))[0]).toBe(409);
        expect(lockRow('m1').locked_at).not.toBeNull();
    });

    it('a reschedule before the lock moves lock_at, and after the lock it does not', async () => {
        const cookie = await member(env, 'lock-move@example.test', 'Ada', '203.0.113.52');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T12:00:00Z');
        await worker.fetch(call('/api/picks/open', { cookie }), env);
        const first = lockRow('m1').lock_at;
        await rememberFixtures(env, 'ATP', [fixture({ startsAtUtc: '2026-11-18T20:00:00.000Z' })]);
        await worker.fetch(call('/api/picks/open', { cookie }), env);
        expect(lockRow('m1').lock_at).not.toBe(first);
        expect(lockRow('m1').locked_at).toBeNull();
        at('2026-11-18T20:00:00Z');
        await worker.fetch(call('/api/picks/open', { cookie }), env);
        const lockedAt = lockRow('m1').locked_at;
        await rememberFixtures(env, 'ATP', [fixture({ startsAtUtc: '2026-11-19T18:00:00.000Z', date: '2026-11-19' })]);
        await worker.fetch(call('/api/picks/open', { cookie }), env);
        expect(lockRow('m1').locked_at).toBe(lockedAt);
    });

    it('picks close 15 minutes before start', async () => {
        const cookie = await member(env, 'lock-earlyclose@example.test', 'Ada', '203.0.113.53');
        await rememberFixtures(env, 'ATP', [fixture()]);
        setPicksNowForTests(() => START - 16 * MIN);
        expect((await post(cookie, { matchKey: 'm1', playerKey: '10' }))[0]).toBe(200);
        setPicksNowForTests(() => START - 14 * MIN);
        expect((await post(cookie, { matchKey: 'm1', playerKey: '11' }))[0]).toBe(409);
    });

    it('accepts a 6h59m schedule and refuses a 7h01m schedule', async () => {
        const cookie = await member(env, 'lock-age@example.test', 'Ada', '203.0.113.54');
        await rememberFixtures(env, 'ATP', [fixture()]);
        const now = Date.parse('2026-11-18T12:00:00Z');
        at('2026-11-18T12:00:00Z');
        env.DB._raw.prepare("UPDATE fixtures SET fetched_at = ? WHERE tour = 'ATP'")
            .run(new Date(now - (6 * HOUR + 59 * MIN)).toISOString());
        expect((await post(cookie, { matchKey: 'm1', playerKey: '10' }))[0]).toBe(200);
        env.DB._raw.prepare("UPDATE fixtures SET fetched_at = ? WHERE tour = 'ATP'")
            .run(new Date(now - (7 * HOUR + 1 * MIN)).toISOString());
        const [status, body] = await post(cookie, { matchKey: 'm1', playerKey: '11' });
        expect(status).toBe(503);
        expect(body).toMatchObject({ error: 'Picks are paused until the schedule updates.', code: 'schedule_old' });
        expect(SCHEDULE_MAX_AGE_MS).toBe(7 * HOUR);
    });

    it('the same match number on ATP and WTA stays separate', async () => {
        const a = await member(env, 'lock-atp@example.test', 'Ada', '203.0.113.55');
        const b = await member(env, 'lock-wta@example.test', 'Bea', '203.0.113.56');
        await rememberFixtures(env, 'ATP', [fixture({ startsAtUtc: '2026-11-25T18:00:00.000Z', date: '2026-11-25' })]);
        await rememberFixtures(env, 'WTA', [fixture({
            eventType: 'WTA Singles', tournamentName: 'WTA Finals', player1Key: '30', player2Key: '31',
            startsAtUtc: '2026-11-25T18:00:00.000Z', date: '2026-11-25',
        })]);
        at('2026-11-20T12:00:00Z');
        expect((await post(a, { matchKey: 'm1', playerKey: '10' }))[0]).toBe(400);
        expect((await post(a, { matchKey: 'm1', playerKey: '10', tour: 'ATP' }))[0]).toBe(200);
        expect((await post(b, { matchKey: 'm1', playerKey: '31', tour: 'WTA' }))[0]).toBe(200);
        expect((await post(a, { matchKey: 'm1', playerKey: '30', tour: 'WTA' }))[1].code).toBe('other_tour');
        at('2026-11-21T12:00:00Z');
        env.TENNIS_CACHE._store.set('tw:livescore3:ATP:all', JSON.stringify({
            data: [fixture({ status: 'Live', setScores: [{ p1: 1, p2: 0 }] })],
            cachedAt: '2026-11-21T12:00:00.000Z',
        }));
        await worker.fetch(call('/api/picks/open', { cookie: a }), env);
        expect(lockRow('m1', 'ATP').locked_at).not.toBeNull();
        expect(lockRow('m1', 'WTA').locked_at).toBeNull();
    });

    it('an opponent swap before lock voids the pick and a later pick is accepted', async () => {
        const cookie = await member(env, 'lock-swap-before@example.test', 'Ada', '203.0.113.57');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T12:00:00Z');
        await post(cookie, { matchKey: 'm1', playerKey: '10' });
        await rememberFixtures(env, 'ATP', [fixture({ player2Key: '99', player2Name: 'Alternate' })]);
        const mine = await worker.fetch(call('/api/picks/mine', { cookie }), env);
        expect((await mine.json()).data.picks[0]).toMatchObject({ result: 'void', voidReason: 'player_changed' });
        expect((await post(cookie, { matchKey: 'm1', playerKey: '99' }))[0]).toBe(200);
    });

    it('an opponent swap after lock voids the pick and it stays void', async () => {
        const cookie = await member(env, 'lock-swap-after@example.test', 'Ada', '203.0.113.58');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T12:00:00Z');
        await post(cookie, { matchKey: 'm1', playerKey: '10' });
        at('2026-11-18T18:30:00Z');
        await worker.fetch(call('/api/picks/mine', { cookie }), env);
        await rememberFixtures(env, 'ATP', [fixture({
            player2Key: '99', status: 'Finished', winner: '10', setScores: [{ p1: 6, p2: 1 }, { p1: 6, p2: 1 }],
        })]);
        const first = await worker.fetch(call('/api/picks/mine', { cookie }), env);
        expect((await first.json()).data.picks[0].result).toBe('void');
        await rememberFixtures(env, 'ATP', [fixture({
            status: 'Finished', winner: '10', setScores: [{ p1: 6, p2: 1 }, { p1: 6, p2: 1 }],
        })]);
        const again = await worker.fetch(call('/api/picks/mine', { cookie }), env);
        expect((await again.json()).data.picks[0].result).toBe('void');
    });

    it('picks requests make no KV writes and no feed calls, and repeats write nothing', async () => {
        const cookie = await member(env, 'lock-writes@example.test', 'Ada', '203.0.113.59');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T12:00:00Z');
        const puts = [];
        const orig = env.TENNIS_CACHE.put.bind(env.TENNIS_CACHE);
        env.TENNIS_CACHE.put = async (key, value) => { puts.push(key); return orig(key, value); };
        const calls = [];
        globalThis.fetch = vi.fn(async (url) => { calls.push(String(url)); return new Response('{}'); });
        await worker.fetch(call('/api/picks/open', { cookie }), env);
        await post(cookie, { matchKey: 'm1', playerKey: '10' });
        const before = env.DB._stats.written;
        await worker.fetch(call('/api/picks/open', { cookie }), env);
        await worker.fetch(call('/api/picks/mine', { cookie }), env);
        await worker.fetch(call('/api/leaderboard', { cookie }), env);
        await post(cookie, { matchKey: 'm1', playerKey: '10' });
        expect(env.DB._stats.written - before).toBe(0);
        expect(puts).toEqual([]);
        expect(calls).toEqual([]);
    });

    it('lock-row reads stay bounded when older matches are stored', async () => {
        const cookie = await member(env, 'lock-reads@example.test', 'Ada', '203.0.113.60');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T12:00:00Z');
        await worker.fetch(call('/api/picks/open', { cookie }), env);
        const insert = env.DB._raw.prepare(`INSERT INTO pick_matches (tour, match_key, lock_at, locked_at, lock_reason, created_at, updated_at)
            VALUES ('ATP', ?, 1, 1, 'time', 1, 1)`);
        for (let i = 0; i < 40; i++) insert.run(`old-${i}`);
        env.DB._stats.lockReads = 0;
        await worker.fetch(call('/api/picks/open', { cookie }), env);
        expect(env.DB._stats.lockReads).toBeLessThan(10);
    });

    it('a locked match that left the board is still refused on save', async () => {
        const cookie = await member(env, 'lock-offboard@example.test', 'Ada', '203.0.113.61');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T18:30:00Z');
        await worker.fetch(call('/api/picks/open', { cookie }), env);
        expect(lockRow('m1').locked_at).not.toBeNull();
        env.DB._raw.prepare("DELETE FROM fixtures WHERE tour = 'ATP' AND match_key = 'm1'").run();
        const [status, body] = await post(cookie, { matchKey: 'm1', playerKey: '10' });
        expect(status).toBe(409);
        expect(body.code).toBe('locked');
    });

    it('the scheduled refresh runs before standings and stays within 4 calls a run and 16 a day', async () => {
        const order = [];
        const calls = [];
        globalThis.fetch = vi.fn(async (url) => {
            const href = String(url);
            calls.push(href);
            if (href.includes('/fixtures')) order.push('fixtures');
            if (href.includes('/ranking/')) order.push('standings');
            if (href.includes('/calendar/')) order.push('calendar');
            return new Response(JSON.stringify({ data: [{ id: 1, date: '2026-11-25', player1Id: 10, player2Id: 11, player1: { id: 10, name: 'A' }, player2: { id: 11, name: 'B' }, tournament: { id: 9, name: 'Finals' } }], hasNextPage: false }), {
                status: 200, headers: { 'Content-Type': 'application/json' },
            });
        });
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        for (let i = 0; i < 4; i++) {
            await worker.scheduled({ scheduledTime: Date.parse('2026-11-20T12:00:00Z') + i }, env);
        }
        expect(order.indexOf('fixtures')).toBeGreaterThanOrEqual(0);
        expect(order.indexOf('fixtures')).toBeLessThan(order.indexOf('standings'));
        const fixtureCalls = calls.filter(url => /\/(atp|wta)\/fixtures/.test(url));
        expect(fixtureCalls.length).toBeLessThanOrEqual(16);
        expect(fixtureCalls.length / 4).toBeLessThanOrEqual(4);
    });

    it('open lists paused tours and mine marks counts', async () => {
        const cookie = await member(env, 'lock-counts@example.test', 'Ada', '203.0.113.62');
        await rememberFixtures(env, 'ATP', [fixture()]);
        await rememberFixtures(env, 'WTA', [fixture({
            matchKey: 'w1', eventType: 'WTA Singles', tournamentName: 'WTA Finals',
            player1Key: '30', player2Key: '31',
        })]);
        at('2026-11-18T12:00:00Z');
        env.DB._raw.prepare("UPDATE fixtures SET fetched_at = ? WHERE tour = 'WTA'")
            .run(new Date(Date.parse('2026-11-18T12:00:00Z') - 8 * HOUR).toISOString());
        const open = await worker.fetch(call('/api/picks/open', { cookie }), env);
        expect((await open.json()).data.pausedTours).toEqual(['WTA']);
        await post(cookie, { matchKey: 'm1', playerKey: '10' });
        at('2026-11-18T21:00:00Z');
        await rememberFixtures(env, 'ATP', [fixture({ status: 'Finished', winner: '10', setScores: ['6-4', '6-3'] })]);
        env.PICKS_COUNT_PAUSED_FROM = '2026-01-01T00:00:00Z';
        const pausedMine = await worker.fetch(call('/api/picks/mine', { cookie }), env);
        expect((await pausedMine.json()).data.picks[0].counts).toBe(false);
        env.PICKS_COUNT_PAUSED_FROM = 'off';
        const openMine = await worker.fetch(call('/api/picks/mine', { cookie }), env);
        expect((await openMine.json()).data.picks[0].counts).toBe(false);
        const board = await worker.fetch(call('/api/leaderboard', { cookie }), env);
        expect((await board.json()).data).toEqual([]);
        env.DB._raw.prepare('UPDATE picks SET count_eligible = 1').run();
        const counted = await worker.fetch(call('/api/picks/mine', { cookie }), env);
        expect((await counted.json()).data.picks[0].counts).toBe(true);
    });

    it('a date-range fixtures read does not refresh a match it did not return', async () => {
        const cookie = await member(env, 'lock-age-range@example.test', 'Ada', '203.0.113.63');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T12:00:00Z');
        const now = Date.parse('2026-11-18T12:00:00Z');
        env.DB._raw.prepare("UPDATE fixtures SET fetched_at = ? WHERE match_key = 'm1'")
            .run(new Date(now - 30 * HOUR).toISOString());
        env.RAPIDAPI_KEY = 'test-rapid-key';
        env.RAPIDAPI_HARD_STOP = 'off';
        globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
            data: [{
                id: 777777, date: '2027-02-01T10:00:00.000Z', roundId: 4,
                tournament: { id: 5, name: 'Somewhere Open' },
                player1: { id: 501, name: 'X' }, player2: { id: 502, name: 'Y' },
            }],
            hasNextPage: false,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        expect((await post(cookie, { matchKey: 'm1', playerKey: '10' }))[0]).toBe(503);
        await worker.fetch(call('/api/fixtures?tour=ATP&dateStart=2027-02-01&dateStop=2027-02-02', { ip: '203.0.113.63' }), env);
        expect((await post(cookie, { matchKey: 'm1', playerKey: '10' }))[0]).toBe(503);
        expect(env.DB._raw.prepare("SELECT fetched_at FROM fixtures WHERE match_key = 'm1'").get().fetched_at)
            .toBe(new Date(now - 30 * HOUR).toISOString());
    });

    it('a refresh that does not return the match leaves the save refused, and a refresh that returns it allows the save', async () => {
        const cookie = await member(env, 'lock-age-refresh@example.test', 'Ada', '203.0.113.64');
        await rememberFixtures(env, 'ATP', [fixture({ matchKey: '1', startsAtUtc: '2026-11-25T18:00:00.000Z', date: '2026-11-25' })]);
        at('2026-11-20T12:00:00Z');
        const now = Date.parse('2026-11-20T12:00:00Z');
        env.DB._raw.prepare("UPDATE fixtures SET fetched_at = ? WHERE match_key = '1'")
            .run(new Date(now - 30 * HOUR).toISOString());
        env.RAPIDAPI_KEY = 'test-rapid-key';
        env.RAPIDAPI_HARD_STOP = 'off';
        globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
            data: [{
                id: 777777, date: '2026-11-25T10:00:00.000Z', roundId: 4,
                tournament: { id: 5, name: 'Somewhere Open' },
                player1: { id: 501, name: 'X' }, player2: { id: 502, name: 'Y' },
            }],
            hasNextPage: false,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        await refreshFixturesSchedule(env);
        expect((await post(cookie, { matchKey: '1', playerKey: '10', tour: 'ATP' }))[0]).toBe(503);
        globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
            data: [{
                id: 1, date: '2026-11-25T18:00:00.000Z', roundId: 4,
                tournament: { id: 900, name: 'Nitto ATP Finals' },
                player1: { id: 10, name: 'Alcaraz' }, player2: { id: 11, name: 'Sinner' },
            }],
            hasNextPage: false,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        await refreshFixturesSchedule(env);
        expect((await post(cookie, { matchKey: '1', playerKey: '10', tour: 'ATP' }))[0]).toBe(200);
    });

    it('a full fixtures page requests the next page', async () => {
        at('2026-11-20T12:00:00Z');
        const calls = [];
        globalThis.fetch = vi.fn(async (url) => {
            const href = String(url);
            calls.push(href);
            const pageNo = Number(new URL(href).searchParams.get('pageNo') || '1');
            const size = href.includes('/atp/') && pageNo === 1 ? 200 : 1;
            const data = Array.from({ length: size }, (_, i) => ({
                id: (href.includes('/wta/') ? 8000 : 1000) + pageNo * 300 + i,
                date: '2026-11-25T18:00:00.000Z',
                roundId: 4,
                tournament: { id: 900, name: 'Nitto ATP Finals' },
                player1: { id: 10, name: 'A' },
                player2: { id: 11, name: 'B' },
            }));
            return new Response(JSON.stringify({ data, hasNextPage: size === 200 }), {
                status: 200, headers: { 'Content-Type': 'application/json' },
            });
        });
        await refreshFixturesSchedule(env, ['ATP']);
        expect(calls.some(url => url.includes('pageNo=2'))).toBe(true);
    });

    it('interleaved saves name a stored player and a reload shows the last stored pick', async () => {
        const cookie = await member(env, 'lock-race@example.test', 'Ada', '203.0.113.65');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T12:00:00Z');
        const [first, second] = await Promise.all([
            post(cookie, { matchKey: 'm1', playerKey: '10' }),
            post(cookie, { matchKey: 'm1', playerKey: '11' }),
        ]);
        const stored = env.DB._raw.prepare("SELECT picked_player_key FROM picks WHERE member_id = ? AND match_key = 'm1'")
            .get('lock-race@example.test');
        expect(['10', '11']).toContain(String(stored.picked_player_key));
        for (const [status, body] of [first, second]) {
            expect(status).toBe(200);
            expect(['10', '11']).toContain(body.data.pickedPlayerKey);
        }
        const mine = await worker.fetch(call('/api/picks/mine', { cookie }), env);
        expect((await mine.json()).data.picks[0].pickedPlayerKey).toBe(String(stored.picked_player_key));
    });

    it('a save that cannot be read back returns 500 without a code', async () => {
        const cookie = await member(env, 'lock-unread@example.test', 'Ada', '203.0.113.66');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T12:00:00Z');
        const original = env.DB.prepare.bind(env.DB);
        env.DB.prepare = (sql) => {
            const stmt = original(sql);
            if (!/FROM picks WHERE member_id/i.test(sql)) return stmt;
            return {
                bind: (...args) => {
                    const bound = stmt.bind(...args);
                    return { ...bound, first: async () => null, all: bound.all.bind(bound), run: bound.run.bind(bound) };
                },
            };
        };
        const [status, body] = await post(cookie, { matchKey: 'm1', playerKey: '10' });
        expect(status).toBe(500);
        expect(body).toEqual({ ok: false, error: "Couldn't save this pick." });
        expect(body.code).toBeUndefined();
    });

    it('a save that writes nothing and cannot be read back returns 500 without a code', async () => {
        const cookie = await member(env, 'lock-nowrite@example.test', 'Ada', '203.0.113.67');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T12:00:00Z');
        expect((await post(cookie, { matchKey: 'm1', playerKey: '10' }))[0]).toBe(200);
        const original = env.DB.prepare.bind(env.DB);
        env.DB.prepare = (sql) => {
            const stmt = original(sql);
            if (/INSERT INTO picks/i.test(sql)) {
                return {
                    bind: (...args) => {
                        const bound = stmt.bind(...args);
                        return {
                            ...bound,
                            run: async () => ({ success: true, meta: { changes: 0 }, results: [] }),
                            first: bound.first.bind(bound),
                            all: bound.all.bind(bound),
                        };
                    },
                };
            }
            if (!/FROM picks WHERE member_id/i.test(sql)) return stmt;
            return {
                bind: (...args) => {
                    const bound = stmt.bind(...args);
                    return { ...bound, first: async () => null, all: bound.all.bind(bound), run: bound.run.bind(bound) };
                },
            };
        };
        const [status, body] = await post(cookie, { matchKey: 'm1', playerKey: '11' });
        expect(status).toBe(500);
        expect(body).toEqual({ ok: false, error: "Couldn't save this pick." });
        expect(body.code).toBeUndefined();
    });
});
