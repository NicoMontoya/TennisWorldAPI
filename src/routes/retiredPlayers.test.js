import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createMemoryD1 } from '../d1Memory.js';
import { writeMatchLog } from './playerMatches.js';

const FEDERER = 's103819';
const DJOKOVIC = '5992';

function installCaches() {
    const store = new Map();
    globalThis.caches = {
        default: {
            async match(req) {
                const entry = store.get(typeof req === 'string' ? req : req.url);
                if (!entry) return undefined;
                return new Response(entry.body, { status: 200, headers: entry.headers });
            },
            async put(req, response) {
                const headers = {};
                response.headers.forEach((v, k) => { headers[k] = v; });
                store.set(typeof req === 'string' ? req : req.url, { body: await response.clone().text(), headers });
            },
            async delete(req) { return store.delete(typeof req === 'string' ? req : req.url); },
        },
    };
}

function mockEnv() {
    const store = new Map();
    const puts = [];
    return {
        CORS_ORIGIN: 'https://example.test',
        RAPIDAPI_KEY: 'x',
        RAPIDAPI_HARD_STOP: 'on',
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
            _puts: puts,
        },
    };
}

function meetings(count, opponentKey) {
    return Array.from({ length: count }, (_, i) => ({
        matchKey: `fed-${i + 1}`,
        date: `201${i % 10}-01-${String((i % 27) + 1).padStart(2, '0')}`,
        tournamentName: 'Finals',
        surface: 'hard',
        round: 'F',
        opponentKey,
        opponentName: 'Novak Djokovic',
        won: i % 2 === 0,
        score: '6-4 6-4',
    }));
}

async function seedLegends(env, tour, rows) {
    await env.TENNIS_CACHE.put(`tw:vintage-legends:v1:${tour}`, JSON.stringify(rows));
    env.TENNIS_CACHE._puts.length = 0;
}

let fetchCalls;

beforeEach(() => {
    installCaches();
    fetchCalls = [];
    globalThis.fetch = vi.fn(async (url) => {
        fetchCalls.push(String(url));
        throw new Error('fetch must not run');
    });
});

afterEach(() => {
    delete globalThis.caches;
    delete globalThis.fetch;
    vi.restoreAllMocks();
});

async function get(env, path) {
    return worker.fetch(new Request(`https://example.test${path}`), env);
}

function assertQuiet(env) {
    expect(fetchCalls).toEqual([]);
    expect(env.TENNIS_CACHE._puts).toEqual([]);
}

describe('retired players on h2h and predict', () => {
    it('returns the stored Federer and Djokovic meetings both ways', async () => {
        const env = mockEnv();
        await seedLegends(env, 'ATP', [{ id: FEDERER, name: 'Roger Federer' }]);
        await writeMatchLog(env, 'ATP', FEDERER, meetings(51, DJOKOVIC));
        env.TENNIS_CACHE._puts.length = 0;
        await env.TENNIS_CACHE.put('tw:standings2:ATP', JSON.stringify({
            data: [{ playerKey: DJOKOVIC, rank: 1, name: 'Novak Djokovic' }],
            cachedAt: new Date().toISOString(),
            stale: false,
        }));
        env.TENNIS_CACHE._puts.length = 0;

        const forward = await get(env, `/api/h2h?tour=ATP&playerKeyA=${FEDERER}&playerKeyB=${DJOKOVIC}`);
        const reverse = await get(env, `/api/h2h?tour=ATP&playerKeyA=${DJOKOVIC}&playerKeyB=${FEDERER}`);
        expect(forward.status).toBe(200);
        expect(reverse.status).toBe(200);
        expect((await forward.json()).data.h2hMatches).toHaveLength(51);
        expect((await reverse.json()).data.h2hMatches).toHaveLength(51);
        assertQuiet(env);
    });

    it('serves two retired players and a known pair with nothing stored', async () => {
        const env = mockEnv();
        await seedLegends(env, 'ATP', [
            { id: 's1', name: 'One' },
            { id: 's2', name: 'Two' },
        ]);
        const both = await get(env, '/api/h2h?tour=ATP&playerKeyA=s1&playerKeyB=s2');
        expect(both.status).toBe(200);
        expect((await both.json()).data.noData).toBe(true);

        await env.TENNIS_CACHE.put('tw:standings2:ATP', JSON.stringify({
            data: [{ playerKey: DJOKOVIC, rank: 1, name: 'Novak Djokovic' }],
            cachedAt: new Date().toISOString(),
            stale: false,
        }));
        env.TENNIS_CACHE._puts.length = 0;
        const empty = await get(env, `/api/h2h?tour=ATP&playerKeyA=s1&playerKeyB=${DJOKOVIC}`);
        expect(empty.status).toBe(200);
        expect((await empty.json()).data.noData).toBe(true);
        const predicted = await get(env, '/api/predict?tour=ATP&playerKeyA=s1&playerKeyB=s2');
        expect(predicted.status).toBe(200);
        expect((await predicted.json()).data.noData).toBe(true);
        assertQuiet(env);
    });

    it('returns 404 for an unknown retired id and for a retired man on WTA', async () => {
        const env = mockEnv();
        await seedLegends(env, 'ATP', [{ id: FEDERER, name: 'Roger Federer' }]);
        await env.TENNIS_CACHE.put('tw:standings2:WTA', JSON.stringify({
            data: [{ playerKey: '1', rank: 1, name: 'A' }],
            cachedAt: new Date().toISOString(),
            stale: false,
        }));
        env.TENNIS_CACHE._puts.length = 0;
        const unknown = await get(env, '/api/h2h?tour=ATP&playerKeyA=s999999&playerKeyB=5992');
        expect(unknown.status).toBe(404);
        const wta = await get(env, `/api/h2h?tour=WTA&playerKeyA=${FEDERER}&playerKeyB=1`);
        expect(wta.status).toBe(404);
        assertQuiet(env);
    });

    it('accepts an uppercase S and rejects malformed retired ids', async () => {
        const env = mockEnv();
        await seedLegends(env, 'ATP', [{ id: FEDERER, name: 'Roger Federer' }]);
        await writeMatchLog(env, 'ATP', FEDERER, meetings(1, DJOKOVIC));
        await env.TENNIS_CACHE.put('tw:standings2:ATP', JSON.stringify({
            data: [{ playerKey: DJOKOVIC, rank: 1, name: 'Novak Djokovic' }],
            cachedAt: new Date().toISOString(),
            stale: false,
        }));
        env.TENNIS_CACHE._puts.length = 0;
        const upper = await get(env, `/api/h2h?tour=ATP&playerKeyA=S103819&playerKeyB=${DJOKOVIC}`);
        expect(upper.status).toBe(200);
        for (const bad of ['s', 's1x', 's12345678901']) {
            const res = await get(env, `/api/h2h?tour=ATP&playerKeyA=${bad}&playerKeyB=${DJOKOVIC}`);
            expect(res.status, bad).toBe(400);
        }
        assertQuiet(env);
    });

    it('predicts with a retired player from stored data', async () => {
        const env = mockEnv();
        await seedLegends(env, 'ATP', [{ id: FEDERER, name: 'Roger Federer' }]);
        await writeMatchLog(env, 'ATP', FEDERER, meetings(3, DJOKOVIC));
        await env.TENNIS_CACHE.put('tw:standings2:ATP', JSON.stringify({
            data: [{ playerKey: DJOKOVIC, rank: 1, name: 'Novak Djokovic' }],
            cachedAt: new Date().toISOString(),
            stale: false,
        }));
        env.TENNIS_CACHE._puts.length = 0;
        const res = await get(env, `/api/predict?tour=ATP&playerKeyA=${FEDERER}&playerKeyB=${DJOKOVIC}&surface=hard`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.noData).toBe(false);
        assertQuiet(env);
    });

    it('answers 60 unknown retired ids from one IP without feed calls or KV writes', async () => {
        const env = mockEnv();
        for (let i = 0; i < 60; i++) {
            const res = await worker.fetch(new Request(
                `https://example.test/api/h2h?tour=ATP&playerKeyA=s${800000 + i}&playerKeyB=5992`,
                { headers: { 'CF-Connecting-IP': '203.0.113.44' } },
            ), env);
            expect([404, 429]).toContain(res.status);
        }
        assertQuiet(env);
    });

    it('returns ranking history for a retired id and lists retired players from stored data', async () => {
        const env = mockEnv();
        await seedLegends(env, 'ATP', [{ id: FEDERER, name: 'Roger Federer', countryAcr: 'SUI' }]);
        await env.TENNIS_CACHE.put('tw:standings2:ATP', JSON.stringify({
            data: [{ playerKey: DJOKOVIC, rank: 1, name: 'Novak Djokovic', country: 'SRB' }],
            cachedAt: new Date().toISOString(),
            stale: false,
        }));
        env.TENNIS_CACHE._puts.length = 0;
        const history = await get(env, `/api/player-ranking-history?tour=ATP&playerKey=${FEDERER}`);
        expect(history.status).toBe(200);
        expect((await history.json()).data.history).toEqual([]);
        const roster = await get(env, '/api/vintage-roster?tour=ATP');
        expect(roster.status).toBe(200);
        const rows = (await roster.json()).data.roster;
        expect(rows.some(row => row.id === FEDERER)).toBe(true);
        assertQuiet(env);
    });
});
