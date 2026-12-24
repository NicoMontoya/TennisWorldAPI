import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createMemoryD1 } from '../d1Memory.js';
import { rememberStandings } from '../d1Store.js';
import { handleScheduled } from '../index.js';
import { refreshStandings } from './standings.js';
import { readAsOf } from '../asOf.js';

const calendar = vi.fn();
const rankingsPaged = vi.fn();

vi.mock('../apiClient.js', async (importOriginal) => {
    const orig = await importOriginal();
    return {
        ...orig,
        rapidAPI: {
            ...orig.rapidAPI,
            calendar: (...args) => calendar(...args),
            rankingsPaged: (...args) => rankingsPaged(...args),
            rankingsPage: async (env, tour) => rankingsPaged(env, tour),
        },
    };
});

function installCaches() {
    const store = new Map();
    globalThis.caches = {
        default: {
            async match(req) {
                const key = typeof req === 'string' ? req : req.url;
                const entry = store.get(key);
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
        CORS_ORIGIN: '*',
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
            async put(key, value) { store.set(key, value); },
            async delete(key) { store.delete(key); },
            _store: store,
        },
    };
}

function rankingRow(tour) {
    return {
        position: 1,
        point: 9000,
        date: '2026-09-21T00:00:00.000Z',
        player: { id: tour === 'WTA' ? 43476 : 47275, name: tour === 'WTA' ? 'Swiatek' : 'Sinner', countryAcr: 'POL' },
    };
}

beforeEach(() => {
    installCaches();
    calendar.mockReset();
    calendar.mockResolvedValue({ data: [] });
    rankingsPaged.mockReset();
    rankingsPaged.mockImplementation(async (_env, tour) => ({ data: [rankingRow(tour)] }));
    globalThis.fetch = vi.fn(async () => { throw new Error('fetch must not run'); });
});

afterEach(() => {
    delete globalThis.caches;
    delete globalThis.fetch;
    vi.restoreAllMocks();
});

describe('public standings reads', () => {
    it('rejects a tour other than ATP or WTA before reading storage', async () => {
        const env = mockEnv();
        const res = await worker.fetch(new Request('https://example.test/api/standings?tour=ITF'), env);
        expect(res.status).toBe(400);
        expect(rankingsPaged).not.toHaveBeenCalled();
    });

    it('makes zero upstream calls for repeated cold public reads on both tours', async () => {
        const env = mockEnv();
        for (const tour of ['ATP', 'WTA']) {
            for (let i = 0; i < 5; i++) {
                const res = await worker.fetch(new Request(`https://example.test/api/standings?tour=${tour}`, {
                    headers: { 'CF-Connecting-IP': `203.0.113.${i + 1}` },
                }), env);
                expect(res.status).toBe(200);
                expect((await res.json()).data).toEqual([]);
            }
        }
        expect(rankingsPaged).not.toHaveBeenCalled();
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('serves stored D1 rows with asOf when KV is cold', async () => {
        const env = mockEnv();
        await rememberStandings(env, 'ATP', [
            { playerKey: '47275', rank: 1, name: 'Sinner', points: 100, tour: 'ATP' },
        ], { replace: true });
        const res = await worker.fetch(new Request('https://example.test/api/standings?tour=ATP'), env);
        const body = await res.json();
        expect(body.data[0]).toMatchObject({ playerKey: '47275', name: 'Sinner' });
        expect(body.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect(rankingsPaged).not.toHaveBeenCalled();
    });

    it('lets the scheduled path refresh standings and does not retry every run after a failure', async () => {
        const env = mockEnv();
        await handleScheduled(env, { scheduledTime: Date.UTC(2026, 8, 21, 6, 0, 0) });
        expect(rankingsPaged).toHaveBeenCalled();
        expect(env.TENNIS_CACHE._store.has('tw:standings2:ATP')).toBe(true);

        const failed = mockEnv();
        rankingsPaged.mockRejectedValue(new Error('upstream down'));
        await refreshStandings(failed, 'ATP');
        const callsAfterFail = rankingsPaged.mock.calls.length;
        await refreshStandings(failed, 'ATP');
        expect(rankingsPaged.mock.calls.length).toBe(callsAfterFail);
    });

    it('serves stored rows when the daily cap is exhausted', async () => {
        const env = mockEnv();
        await rememberStandings(env, 'WTA', [
            { playerKey: '43476', rank: 1, name: 'Swiatek', points: 80, tour: 'WTA' },
        ], { replace: true });
        const day = new Date().toISOString().slice(0, 10);
        env.DB._tables.call_tally.push({ provider: 'rapidapi', utc_day: day, count: 50 });
        rankingsPaged.mockRejectedValue(Object.assign(new Error('Upstream request failed'), { name: 'QuotaStopError' }));
        await refreshStandings(env, 'WTA');
        const res = await worker.fetch(new Request('https://example.test/api/standings?tour=WTA'), env);
        const body = await res.json();
        expect(body.data[0]).toMatchObject({ playerKey: '43476', name: 'Swiatek' });
        expect(body.asOf).toBeTruthy();
        expect(readAsOf).toBeTypeOf('function');
    });
});
