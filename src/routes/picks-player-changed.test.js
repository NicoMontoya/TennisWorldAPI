import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createSqliteD1 } from '../d1Sqlite.js';
import { rememberFixtures } from '../d1Store.js';
import { resetFixtureStatusMemoryForTests } from './fixtures.js';
import { setPicksNowForTests } from '../picksClock.js';

const ORIGIN = 'https://example.test';
const SECRET = 'test-admin-secret';
const NOW = '2026-11-18T12:00:00.000Z';

function mockEnv() {
    const store = new Map();
    return {
        CORS_ORIGIN: ORIGIN,
        ADMIN_SECRET: SECRET,
        RAPIDAPI_KEY: 'test-rapid-key',
        RAPIDAPI_HARD_STOP: 'off',
        PICKS_COUNT_PAUSED_FROM: 'off',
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

describe('fresh card after a player change', () => {
    let env;
    let cookie;

    beforeEach(async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(NOW));
        setPicksNowForTests(() => Date.now());
        env = mockEnv();
        installMockCaches();
        resetFixtureStatusMemoryForTests();
        cookie = await member(env, 'changed@example.test', 'Ada', '203.0.113.80');
        await rememberFixtures(env, 'ATP', [fixture()]);
    });

    afterEach(() => {
        setPicksNowForTests();
        resetFixtureStatusMemoryForTests();
        delete globalThis.caches;
        delete globalThis.fetch;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    async function post(who, body) {
        const res = await worker.fetch(call('/api/picks', {
            method: 'POST', cookie: who, body: { matchKey: 'm1', tour: 'ATP', playerKey: '10', ...body },
        }), env);
        return [res.status, await res.json()];
    }

    async function open(who = cookie) {
        const res = await worker.fetch(call('/api/picks/open', { cookie: who }), env);
        expect(res.status).toBe(200);
        return (await res.json()).data;
    }

    async function mine(who = cookie) {
        const res = await worker.fetch(call('/api/picks/mine', { cookie: who }), env);
        expect(res.status).toBe(200);
        return (await res.json()).data;
    }

    const stored = (email = 'changed@example.test', matchKey = 'm1') => env.DB._raw
        .prepare('SELECT * FROM picks WHERE member_id = ? AND match_key = ?')
        .get(email, matchKey);

    it('shows a fresh open card and a void mine row when the opponent changes', async () => {
        expect((await post(cookie, { confidence: 70 }))[0]).toBe(200);
        const before = { ...stored() };
        await rememberFixtures(env, 'ATP', [fixture({ player2Key: '12', player2Name: 'Zverev' })]);

        const card = (await open()).matches.find(match => match.matchKey === 'm1');
        expect(card).toMatchObject({
            player1Key: '10', player2Key: '12', pick: null, confidence: null,
        });

        const data = await mine();
        expect(data.picks).toHaveLength(1);
        expect(data.picks[0]).toMatchObject({
            matchKey: 'm1',
            result: 'void',
            voidReason: 'player_changed',
            confidence: null,
            pickPoints: 0,
            state: 'void',
        });
        expect(data.summary.points).toBe(0);
        expect({ ...stored() }).toMatchObject({
            picked_player_key: before.picked_player_key,
            pick_player_lo: before.pick_player_lo,
            pick_player_hi: before.pick_player_hi,
            confidence: 70,
            result: before.result,
            void_reason: before.void_reason,
        });
    });

    it('keeps the pick and confidence when the same pair is only reversed', async () => {
        expect((await post(cookie, { confidence: 70 }))[0]).toBe(200);
        await rememberFixtures(env, 'ATP', [fixture({
            player1Key: '11', player1Name: 'Sinner', player2Key: '10', player2Name: 'Alcaraz',
        })]);

        const card = (await open()).matches.find(match => match.matchKey === 'm1');
        expect(card).toMatchObject({ pick: '10', confidence: 70 });
        expect((await mine()).picks[0]).toMatchObject({
            pickedPlayerKey: '10', result: 'pending', voidReason: null, confidence: 70,
        });
        expect(stored()).toMatchObject({ picked_player_key: '10', confidence: 70, result: 'pending' });
    });

    it('shows the original pick and confidence again when the pair returns before lock', async () => {
        expect((await post(cookie, { confidence: 70 }))[0]).toBe(200);
        await rememberFixtures(env, 'ATP', [fixture({ player2Key: '12', player2Name: 'Zverev' })]);
        expect((await open()).matches.find(match => match.matchKey === 'm1')).toMatchObject({
            pick: null, confidence: null,
        });
        expect((await mine()).picks[0]).toMatchObject({
            result: 'void', voidReason: 'player_changed', confidence: null,
        });

        await rememberFixtures(env, 'ATP', [fixture()]);
        expect((await open()).matches.find(match => match.matchKey === 'm1')).toMatchObject({
            pick: '10', confidence: 70,
        });
        expect((await mine()).picks[0]).toMatchObject({
            pickedPlayerKey: '10', result: 'pending', voidReason: null, confidence: 70,
        });
        expect(stored()).toMatchObject({
            picked_player_key: '10', pick_player_lo: '10', pick_player_hi: '11', confidence: 70,
        });
    });

    it('re-picks the same player after the opponent changes', async () => {
        expect((await post(cookie, { confidence: 70 }))[0]).toBe(200);
        await rememberFixtures(env, 'ATP', [fixture({ player2Key: '12', player2Name: 'Zverev' })]);

        expect((await post(cookie, { playerKey: '10' }))[0]).toBe(200);
        expect(stored()).toMatchObject({
            picked_player_key: '10', pick_player_lo: '10', pick_player_hi: '12',
            result: 'pending', confidence: null,
        });
        expect((await mine()).picks[0]).toMatchObject({
            pickedPlayerKey: '10', result: 'pending', voidReason: null, confidence: null,
        });

        expect((await post(cookie, { playerKey: '10', confidence: 80 }))[0]).toBe(200);
        expect(stored()).toMatchObject({ picked_player_key: '10', result: 'pending', confidence: 80 });
        expect((await mine()).picks[0]).toMatchObject({
            pickedPlayerKey: '10', result: 'pending', confidence: 80,
        });
    });

    it('hides confidence on a player_changed void after the match locks', async () => {
        expect((await post(cookie, { confidence: 70 }))[0]).toBe(200);
        await rememberFixtures(env, 'ATP', [fixture({ player2Key: '12', player2Name: 'Zverev' })]);
        expect((await mine()).picks[0]).toMatchObject({
            result: 'void', voidReason: 'player_changed', confidence: null,
        });

        vi.setSystemTime(new Date('2026-11-18T17:45:00.000Z'));
        const data = await mine();
        expect(data.picks[0]).toMatchObject({
            result: 'void', voidReason: 'player_changed', confidence: null, pickPoints: 0,
        });
        expect(stored()).toMatchObject({
            picked_player_key: '10', confidence: 70, result: 'void', void_reason: 'player_changed',
        });
    });

    it('leaves other members, unchanged matches, and lock behavior alone', async () => {
        const other = await member(env, 'other-changed@example.test', 'Bea', '203.0.113.81');
        await rememberFixtures(env, 'ATP', [
            fixture(),
            fixture({ matchKey: 'm2', player1Key: '20', player1Name: 'Rune', player2Key: '21', player2Name: 'Fritz' }),
        ]);
        await rememberFixtures(env, 'WTA', [fixture({
            matchKey: 'w1', eventType: 'WTA Singles', tournamentName: 'WTA Finals',
            player1Key: '30', player1Name: 'Swiatek', player2Key: '31', player2Name: 'Sabalenka',
        })]);

        expect((await post(cookie, { confidence: 70 }))[0]).toBe(200);
        expect((await post(cookie, { matchKey: 'm2', playerKey: '20', confidence: 55 }))[0]).toBe(200);
        expect((await post(other, { confidence: 80 }))[0]).toBe(200);
        const wta = await worker.fetch(call('/api/picks', {
            method: 'POST', cookie, body: { matchKey: 'w1', tour: 'WTA', playerKey: '30', confidence: 65 },
        }), env);
        expect(wta.status).toBe(200);

        await rememberFixtures(env, 'ATP', [
            fixture({ player2Key: '12', player2Name: 'Zverev' }),
            fixture({ matchKey: 'm2', player1Key: '20', player1Name: 'Rune', player2Key: '21', player2Name: 'Fritz' }),
        ]);

        const adaOpen = await open();
        expect(adaOpen.matches.find(match => match.matchKey === 'm1' && match.tour === 'ATP'))
            .toMatchObject({ pick: null, confidence: null });
        expect(adaOpen.matches.find(match => match.matchKey === 'm2'))
            .toMatchObject({ pick: '20', confidence: 55 });
        expect(adaOpen.matches.find(match => match.matchKey === 'w1' && match.tour === 'WTA'))
            .toMatchObject({ pick: '30', confidence: 65 });

        const beaOpen = await open(other);
        expect(beaOpen.matches.find(match => match.matchKey === 'm1' && match.tour === 'ATP'))
            .toMatchObject({ pick: null, confidence: null });
        expect(stored('other-changed@example.test')).toMatchObject({
            picked_player_key: '10', confidence: 80, result: 'pending',
        });
        expect(stored('changed@example.test', 'm2')).toMatchObject({
            picked_player_key: '20', confidence: 55, result: 'pending',
        });

        const adaMine = await mine();
        expect(adaMine.picks.find(pick => pick.matchKey === 'm1' && pick.tour === 'ATP')).toMatchObject({
            result: 'void', voidReason: 'player_changed', confidence: null, pickPoints: 0,
        });
        expect(adaMine.picks.find(pick => pick.matchKey === 'm2')).toMatchObject({
            result: 'pending', confidence: 55,
        });
        expect(adaMine.picks.find(pick => pick.matchKey === 'w1' && pick.tour === 'WTA')).toMatchObject({
            result: 'pending', confidence: 65, pickedPlayerKey: '30',
        });

        vi.setSystemTime(new Date('2026-11-18T17:45:00.000Z'));
        const locked = await post(cookie, { playerKey: '10', confidence: 90 });
        expect(locked[0]).toBe(409);
        expect(locked[1].code).toBe('locked');
        expect((await open()).matches.find(match => match.matchKey === 'm1' && match.tour === 'ATP')).toBeUndefined();
        expect(stored()).toMatchObject({ picked_player_key: '10', confidence: 70 });
    });
});
