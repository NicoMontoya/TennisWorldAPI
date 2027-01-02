import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createMemoryD1 } from '../d1Memory.js';
import { rememberDraw, rememberFixtures, rememberTournaments } from '../d1Store.js';
import { resetLivescoreFetchMemoryForTests } from './livescore.js';

const LIVE_AT = '2026-01-19T01:05:00.000Z';
const OLDER_AT = '2026-01-19T00:40:00.000Z';
const RESULT_AT = '2026-01-19T02:10:00.000Z';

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
                store.set(typeof req === 'string' ? req : req.url, {
                    body: await response.clone().text(),
                    headers,
                });
            },
            async delete(req) {
                return store.delete(typeof req === 'string' ? req : req.url);
            },
        },
    };
}

function mockEnv() {
    const store = new Map();
    return {
        CORS_ORIGIN: 'https://example.test',
        RAPIDAPI_KEY: 'x',
        RAPIDAPI_HARD_STOP: 'on',
        RAPIDAPI_DAILY_CALL_CAP: '50',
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
            async put(key, value) { store.set(key, String(value)); },
            async delete(key) { store.delete(key); },
            _store: store,
        },
    };
}

async function seedLive(env, fetchedAt) {
    await env.TENNIS_CACHE.put('tw:livescore3:ATP:all', JSON.stringify({
        data: [{
            matchKey: '11',
            tournamentKey: '580',
            status: 'Finished',
            isLive: false,
            player1Name: 'A',
            player2Name: 'B',
        }],
        fetchedAt,
        cachedAt: '2026-01-19T03:00:00.000Z',
        stale: false,
    }));
}

beforeEach(() => {
    installCaches();
    resetLivescoreFetchMemoryForTests();
    globalThis.fetch = vi.fn(async () => { throw new Error('fetch must not run'); });
});

afterEach(() => {
    delete globalThis.caches;
    delete globalThis.fetch;
    vi.restoreAllMocks();
});

describe('score X-Fetched-At', () => {
    it('sends the stored live update time on /api/livescore and omits it when never updated', async () => {
        const env = mockEnv();
        const empty = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP'), env);
        expect(empty.headers.get('X-Fetched-At')).toBeNull();

        await seedLive(env, LIVE_AT);
        const first = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP'), env);
        expect(first.headers.get('X-Fetched-At')).toBe(LIVE_AT);
        const again = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP'), env);
        expect(again.headers.get('X-Fetched-At')).toBe(LIVE_AT);
        expect((await first.json()).data[0].matchKey).toBe('11');
    });

    it('sends the oldest live-score time used by /api/fixtures', async () => {
        const env = mockEnv();
        await rememberFixtures(env, 'ATP', [{
            matchKey: '11',
            tournamentKey: '580',
            tournamentName: 'Australian Open',
            date: '2099-01-19',
            status: 'Not Started',
            player1Name: 'A',
            player2Name: 'B',
        }]);
        await seedLive(env, LIVE_AT);
        await env.TENNIS_CACHE.put('tw:livescore3:ATP:all:last', JSON.stringify({
            data: [{ matchKey: '11', tournamentKey: '580', status: 'Live', isLive: true }],
            fetchedAt: OLDER_AT,
            cachedAt: '2026-01-19T03:00:00.000Z',
            stale: false,
        }));
        const res = await worker.fetch(new Request('https://example.test/api/fixtures?tour=ATP'), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('X-Fetched-At')).toBe(OLDER_AT);
        const again = await worker.fetch(new Request('https://example.test/api/fixtures?tour=ATP'), env);
        expect(again.headers.get('X-Fetched-At')).toBe(OLDER_AT);
    });

    it('sends the live update time on /api/hub', async () => {
        const env = mockEnv();
        const today = new Date().toISOString();
        await rememberTournaments(env, 'ATP', [{
            id: 580, name: 'Australian Open', tier: 'Grand Slam', date: today,
        }], { replace: true });
        await env.TENNIS_CACHE.put(`tw:calendar-year:ATP:${new Date().getUTCFullYear()}`, JSON.stringify({
            data: { data: [{ id: 580, name: 'Australian Open', tier: 'Grand Slam', date: today }] },
            cachedAt: today,
            stale: false,
        }));
        await seedLive(env, LIVE_AT);
        const res = await worker.fetch(new Request('https://example.test/api/hub?tour=ATP'), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('X-Fetched-At')).toBe(LIVE_AT);
    });

    it('sends the stored result update time on /api/draws', async () => {
        const env = mockEnv();
        await rememberDraw(env, 'ATP', '580', {
            tournamentKey: '580',
            name: 'Australian Open',
            totalMatches: 1,
            rounds: [{ round: 'Final', matches: [{ matchKey: '11', winner: 'player1' }] }],
        });
        await env.TENNIS_CACHE.put('tw:draws14:580:ATP', JSON.stringify({
            data: {
                tournamentKey: '580',
                name: 'Australian Open',
                totalMatches: 1,
                rounds: [{ round: 'Final', matches: [{ matchKey: '11', winner: 'player1' }] }],
            },
            fetchedAt: RESULT_AT,
            cachedAt: '2026-01-19T04:00:00.000Z',
            stale: false,
        }));
        const res = await worker.fetch(new Request('https://example.test/api/draws?tour=ATP&tournamentKey=580'), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('X-Fetched-At')).toBe(RESULT_AT);
        const body = await res.json();
        expect(body.data.name).toBe('Australian Open');
        const again = await worker.fetch(new Request('https://example.test/api/draws?tour=ATP&tournamentKey=580'), env);
        expect(again.headers.get('X-Fetched-At')).toBe(RESULT_AT);
    });
});
