import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createMemoryD1 } from '../d1Memory.js';
import {
    EVENT_RESULTS_CAP,
    LIVE_SCORES_CAP,
    MATCH_SCHEDULE_CAP,
    RANKINGS_CALENDAR_CAP,
} from '../feedBudget.js';
import { rapidDailyCallCap } from '../quotaStop.js';

const ROUTES = [
    '/api/standings?tour=ATP',
    '/api/player-stats?tour=ATP&playerKey=',
    '/api/livescore?tour=ATP&tournamentKey=',
    '/api/fixtures?tour=ATP&tournamentKey=',
    '/api/players?tour=ATP&playerKey=',
    '/api/matchup?a=',
    '/api/tournaments?tour=ATP',
    '/api/hub?tour=ATP',
    '/api/draws?tour=ATP&tournamentKey=',
    '/api/calendar?tour=ATP',
    '/api/player-history?tour=ATP&playerKey=',
    '/api/vintage-roster?tour=ATP',
    '/api/player-vintage?tour=ATP&playerKey=',
    '/api/vintage-rank-by-age?tour=ATP&playerKey=',
    '/api/player-ranking-history?tour=ATP&playerKey=',
    '/api/rankings-history?tour=ATP&meta=1',
    '/api/rankings/surface-form?tour=ATP&surface=hard',
];

function pathFor(base, i) {
    if (base.includes('playerKeyA=')) return `${base}${1000 + i}&playerKeyB=${5000 + i}`;
    if (base.includes('playerKey=')) return `${base}${1000 + i}`;
    if (base.includes('tournamentKey=')) return `${base}${2000 + i}`;
    if (base.includes('matchup')) return `${base}${1000 + i}&b=${5000 + i}`;
    if (base.includes('calendar')) return `${base}&dateStart=2026-01-${String((i % 27) + 1).padStart(2, '0')}&dateStop=2026-01-${String((i % 27) + 1).padStart(2, '0')}`;
    if (base.includes('standings?') || base.includes('hub?') || base.includes('tournaments?') || base.includes('vintage-roster') || base.includes('surface-form') || base.includes('rankings-history')) {
        return `${base}${base.includes('?') ? '&' : '?'}n=${i}`;
    }
    return base;
}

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
            async delete(req) {
                return store.delete(typeof req === 'string' ? req : req.url);
            },
        },
    };
}

function mockEnv() {
    const store = new Map();
    const puts = [];
    return {
        CORS_ORIGIN: 'https://example.test',
        RAPIDAPI_KEY: 'x',
        TENNIS_API_KEY: 'y',
        RAPIDAPI_HARD_STOP: 'on',
        RAPIDAPI_DAILY_CALL_CAP: '50',
        API_TENNIS_HARD_STOP: 'on',
        API_TENNIS_DAILY_CAP: '100',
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

function tally(env, provider) {
    const day = new Date().toISOString().slice(0, 10);
    const row = (env.DB._tables.call_tally || []).find(item => item.provider === provider && item.utc_day === day);
    return Number(row?.count || 0);
}

let fetchCalls;

beforeEach(() => {
    installCaches();
    fetchCalls = [];
    globalThis.fetch = vi.fn(async (url) => {
        fetchCalls.push(String(url));
        return new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        });
    });
});

afterEach(() => {
    delete globalThis.caches;
    delete globalThis.fetch;
    vi.restoreAllMocks();
});

describe('public GET reserved budget', () => {
    it('keeps the reserved share intact after 60 distinct requests per route from one IP and from rotating IPs', async () => {
        const env = mockEnv();
        const cap = rapidDailyCallCap(env);
        expect(cap).toBe(50);
        expect(MATCH_SCHEDULE_CAP + RANKINGS_CALENDAR_CAP + EVENT_RESULTS_CAP + LIVE_SCORES_CAP).toBe(48);

        for (const base of ROUTES) {
            for (let i = 0; i < 60; i++) {
                await worker.fetch(new Request(`https://example.test${pathFor(base, i)}`, {
                    headers: { 'CF-Connecting-IP': '203.0.113.9' },
                }), env);
            }
            for (let i = 0; i < 60; i++) {
                await worker.fetch(new Request(`https://example.test${pathFor(base, i + 100)}`, {
                    headers: { 'CF-Connecting-IP': `198.51.100.${(i % 200) + 1}` },
                }), env);
            }
        }

        expect(tally(env, 'rapidapi')).toBe(0);
        expect(tally(env, 'rapidapi-rankings')).toBe(0);
        expect(tally(env, 'rapidapi-events')).toBe(0);
        expect(tally(env, 'rapidapi-live')).toBe(0);
        expect(tally(env, 'rapidapi-schedule')).toBe(0);
        expect(env.TENNIS_CACHE._puts.filter(key => key !== 'tw:quota:stop:v1')).toEqual([]);
        expect(fetchCalls).toEqual([]);
        expect(tally(env, 'api-tennis')).toBe(0);
    }, 60000);

    it('keeps the reserved share intact for valid stored parameters', async () => {
        const env = mockEnv();
        const today = new Date().toISOString().slice(0, 10);
        await env.TENNIS_CACHE.put('tw:standings2:ATP', JSON.stringify({
            data: [{ playerKey: '47275', rank: 1, name: 'Sinner' }],
            cachedAt: `${today}T00:00:00.000Z`,
            stale: false,
        }));
        await env.TENNIS_CACHE.put(`tw:calendar-year:ATP:${new Date().getUTCFullYear()}`, JSON.stringify({
            data: { data: [{ id: 16745, name: 'Metz', tier: 'ATP 250', date: today }] },
            cachedAt: `${today}T00:00:00.000Z`,
            stale: false,
        }));

        const valid = [
            '/api/standings?tour=ATP',
            '/api/standings?tour=WTA',
            '/api/calendar?tour=ATP',
            '/api/tournaments?tour=ATP',
            '/api/matchup?a=47275&b=68074',
            '/api/rankings-history?tour=ATP&meta=1',
            '/api/player-stats?tour=ATP&playerKey=47275',
            '/api/draws?tour=ATP&tournamentKey=16745',
            '/api/fixtures?tour=ATP&tournamentKey=16745',
            '/api/livescore?tour=ATP',
            '/api/hub?tour=ATP',
        ];
        for (const path of valid) {
            for (let i = 0; i < 60; i++) {
                await worker.fetch(new Request(`https://example.test${path}`, {
                    headers: { 'CF-Connecting-IP': '203.0.113.20' },
                }), env);
            }
            for (let i = 0; i < 60; i++) {
                await worker.fetch(new Request(`https://example.test${path}`, {
                    headers: { 'CF-Connecting-IP': `198.51.100.${(i % 200) + 1}` },
                }), env);
            }
        }
        expect(tally(env, 'rapidapi')).toBe(0);
        expect(tally(env, 'rapidapi-events')).toBe(0);
        expect(tally(env, 'rapidapi-live')).toBe(0);
        expect(fetchCalls).toEqual([]);
        expect(tally(env, 'api-tennis')).toBe(0);
    }, 60000);

    it('returns coverage none for an unknown id or date and spends nothing', async () => {
        const env = mockEnv();
        const res = await worker.fetch(new Request('https://example.test/api/player-stats?tour=ATP&playerKey=999001', {
            headers: { 'CF-Connecting-IP': '203.0.113.10' },
        }), env);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.coverage).toBe('none');
        expect(fetchCalls).toEqual([]);

        const dated = await worker.fetch(new Request('https://example.test/api/calendar?tour=ATP&dateStart=1999-01-01&dateStop=1999-01-07', {
            headers: { 'CF-Connecting-IP': '203.0.113.11' },
        }), env);
        expect(dated.status).toBe(200);
        expect((await dated.json()).coverage).toBe('none');
        expect(fetchCalls).toEqual([]);
    });

    it('serves stored tournaments, treats a blank-only list as empty, and returns 404 for surface standings', async () => {
        const env = mockEnv();
        await env.TENNIS_CACHE.put('tw:tournaments:ATP', JSON.stringify({
            data: [{ tournamentKey: '', name: '' }],
            cachedAt: new Date().toISOString(),
            stale: false,
        }));
        const blank = await worker.fetch(new Request('https://example.test/api/tournaments?tour=ATP'), env);
        expect(blank.status).toBe(200);
        expect((await blank.json()).data).toEqual([]);

        await env.TENNIS_CACHE.put('tw:tournaments:WTA', JSON.stringify({
            data: [{ tournamentKey: '9', name: 'Stored Open' }],
            cachedAt: new Date().toISOString(),
            stale: false,
        }));
        const stored = await worker.fetch(new Request('https://example.test/api/tournaments?tour=WTA'), env);
        expect((await stored.json()).data).toEqual([{ tournamentKey: '9', name: 'Stored Open' }]);

        const live = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP'), env);
        expect(live.status).toBe(200);
        const missing = await worker.fetch(new Request('https://example.test/api/surface-standings?tour=ATP&surface=hard'), env);
        expect(missing.status).toBe(404);
        expect(fetchCalls).toEqual([]);
        expect(fetchCalls.some(url => url.includes('api.api-tennis.com'))).toBe(false);
    });
});
