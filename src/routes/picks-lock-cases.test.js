import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../index.js';
import { createSqliteD1 } from '../d1Sqlite.js';
import { rememberFixtures } from '../d1Store.js';
import { resetFixtureStatusMemoryForTests } from './fixtures.js';
import { setPicksNowForTests } from '../picksClock.js';

const ORIGIN = 'https://example.test';
const SECRET = 'test-admin-secret';

function mockEnv() {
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
        method, headers,
        body: method === 'POST' ? JSON.stringify(body === undefined ? {} : body) : undefined,
    });
}

function cookiePair(response) {
    const lines = typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [response.headers.get('set-cookie')].filter(Boolean);
    return (lines.find(value => value && value.startsWith('__Host-tw_session=')) || '').split(';')[0];
}

async function member(env) {
    const issued = await worker.fetch(call('/api/admin/invites', { method: 'POST', secret: true, body: {} }), env);
    const inviteCode = (await issued.json()).data.code;
    const res = await worker.fetch(call('/api/auth/register', {
        method: 'POST', ip: '203.0.113.70',
        body: { firstName: 'Ada', lastName: 'Lovelace', password: 'secret1', email: 'cases@example.test', displayName: 'Ada', inviteCode },
    }), env);
    return cookiePair(res);
}

function fixture(overrides = {}) {
    return {
        matchKey: 'm1', tournamentKey: '900', tournamentName: 'Nitto ATP Finals',
        tier: 'tour', eventType: 'ATP Singles', date: '2026-11-18', time: '19:00',
        startsAtUtc: '2026-11-18T18:00:00.000Z', status: 'Not Started',
        player1Key: '10', player2Key: '11', winner: '', setScores: [], ...overrides,
    };
}

describe('picks lock cases', () => {
    let env;
    beforeEach(() => {
        env = mockEnv();
        globalThis.caches = { default: { async match() {}, async put() {} } };
        resetFixtureStatusMemoryForTests();
    });
    afterEach(() => {
        setPicksNowForTests();
        resetFixtureStatusMemoryForTests();
        delete globalThis.caches;
    });

    it('a graded wrong pick stays wrong if the recorded winner later changes', async () => {
        const cookie = await member(env);
        await rememberFixtures(env, 'ATP', [fixture()]);
        setPicksNowForTests(() => Date.parse('2026-11-18T12:00:00Z'));
        await worker.fetch(call('/api/picks', { method: 'POST', cookie, body: { matchKey: 'm1', playerKey: '10' } }), env);
        setPicksNowForTests(() => Date.parse('2026-11-18T21:00:00Z'));
        await rememberFixtures(env, 'ATP', [fixture({ status: 'Finished', winner: '11', setScores: ['4-6', '4-6'] })]);
        const first = await worker.fetch(call('/api/picks/mine', { cookie }), env);
        expect((await first.json()).data.picks[0].result).toBe('wrong');
        await rememberFixtures(env, 'ATP', [fixture({ status: 'Finished', winner: '10', setScores: ['6-4', '6-4'] })]);
        const second = await worker.fetch(call('/api/picks/mine', { cookie }), env);
        expect((await second.json()).data.picks[0].result).toBe('wrong');
    });
});
