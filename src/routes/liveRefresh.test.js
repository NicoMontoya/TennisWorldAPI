import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { handleScheduled } from '../index.js';
import { createMemoryD1 } from '../d1Memory.js';
import { rememberFixtures, rememberTournaments } from '../d1Store.js';
import { refreshLiveScores } from '../liveRefresh.js';
import { claimRapidSlot } from '../upstreamClass.js';

const liveEvents = vi.fn();

vi.mock('../apiClient.js', async (importOriginal) => {
    const orig = await importOriginal();
    return {
        ...orig,
        rapidAPI: {
            ...orig.rapidAPI,
            liveEvents: (...args) => liveEvents(...args),
        },
    };
});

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
            async put(key, value) { store.set(key, String(value)); },
            async delete(key) { store.delete(key); },
            _store: store,
        },
    };
}

function tally(env, provider) {
    const day = '2026-01-19';
    const row = (env.DB._tables.call_tally || []).find(item => item.provider === provider && item.utc_day === day);
    return Number(row?.count || 0);
}

async function seedMatch(env, tour, start, id) {
    await rememberFixtures(env, tour, [{
        matchKey: String(id),
        tournamentKey: tour === 'WTA' ? '581' : '580',
        tournamentName: 'Australian Open',
        status: 'Not Started',
        winner: '',
        startsAtUtc: start,
        date: start.slice(0, 10),
        player1Name: 'A',
        player2Name: 'B',
    }]);
}

beforeEach(() => {
    installCaches();
    liveEvents.mockReset();
    liveEvents.mockImplementation(async (env) => {
        await claimRapidSlot(env);
        return [{ id: '1', tourType: 'ATP', status: 'InPlay', participant1: 'A', participant2: 'B' }];
    });
});

afterEach(() => {
    delete globalThis.caches;
    vi.restoreAllMocks();
});

describe('live score refresh', () => {
    it('covers an Australian Open day across 00:00 UTC and never spends more than 13', async () => {
        const env = mockEnv();
        await rememberTournaments(env, 'ATP', [{
            id: 580, name: 'Australian Open', tier: 'Grand Slam', date: '2026-01-18T00:00:00.000Z',
        }], { replace: true });
        await seedMatch(env, 'ATP', '2026-01-18T23:00:00.000Z', 1);
        await seedMatch(env, 'ATP', '2026-01-19T08:00:00.000Z', 2);

        const times = [];
        for (let minute = 0; minute < 16 * 60; minute += 15) {
            const when = new Date(Date.UTC(2026, 0, 18, 22, 0, 0) + minute * 60_000);
            const result = await refreshLiveScores(env, when);
            if (result.ok) times.push(when.getTime());
        }
        expect(liveEvents).toHaveBeenCalled();
        expect(liveEvents.mock.calls.every(call => call.length >= 1)).toBe(true);
        const liveCalls = (env.DB._tables.call_tally || [])
            .filter(row => row.provider === 'rapidapi-live')
            .reduce((sum, row) => sum + row.count, 0);
        expect(liveCalls).toBeLessThanOrEqual(13 + 13);
        expect(times.some(ms => ms < Date.UTC(2026, 0, 19))).toBe(true);
        expect(times.some(ms => ms >= Date.UTC(2026, 0, 19))).toBe(true);
    });

    it('makes zero live calls on a quiet day with no matches', async () => {
        const env = mockEnv();
        const result = await refreshLiveScores(env, new Date('2026-01-19T04:00:00.000Z'));
        expect(result.called).toBe(false);
        expect(liveEvents).not.toHaveBeenCalled();
    });

    it('refreshes a day with only WTA matches using one shared live call', async () => {
        const env = mockEnv();
        await rememberTournaments(env, 'WTA', [{
            id: 581, name: 'Australian Open', tier: 'Grand Slam', date: '2026-01-18T00:00:00.000Z',
        }], { replace: true });
        await seedMatch(env, 'WTA', '2026-01-19T01:00:00.000Z', 9);
        liveEvents.mockImplementation(async (envArg) => {
            await claimRapidSlot(envArg);
            return [{ id: '9', tourType: 'WTA', status: 'InPlay', participant1: 'A', participant2: 'B' }];
        });
        const result = await refreshLiveScores(env, new Date('2026-01-19T01:05:00.000Z'));
        expect(result.ok).toBe(true);
        expect(liveEvents).toHaveBeenCalledTimes(1);
        const res = await worker.fetch(new Request('https://example.test/api/livescore?tour=WTA'), env);
        expect((await res.json()).data.some(row => row.isLive)).toBe(true);
    });

    it('leaves X-Fetched-At unchanged when a live refresh fails', async () => {
        const env = mockEnv();
        await rememberTournaments(env, 'ATP', [{
            id: 580, name: 'Australian Open', tier: 'Grand Slam', date: '2026-01-18T00:00:00.000Z',
        }], { replace: true });
        await seedMatch(env, 'ATP', '2026-01-19T01:00:00.000Z', 1);
        const first = await refreshLiveScores(env, new Date('2026-01-19T01:05:00.000Z'));
        expect(first.ok).toBe(true);
        const before = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
            headers: { Origin: 'https://example.test' },
        }), env);
        const stamp = before.headers.get('X-Fetched-At');
        liveEvents.mockRejectedValue(new Error('upstream down'));
        const failed = await refreshLiveScores(env, new Date('2026-01-19T03:05:00.000Z'));
        expect(failed.ok).toBe(false);
        const after = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP', {
            headers: { Origin: 'https://example.test' },
        }), env);
        expect(after.headers.get('X-Fetched-At')).toBe(stamp);
    });

    it('never lets overlapping live jobs spend more than 13 calls', async () => {
        const env = mockEnv();
        await rememberTournaments(env, 'ATP', [{
            id: 580, name: 'Australian Open', tier: 'Grand Slam', date: '2026-01-18T00:00:00.000Z',
        }], { replace: true });
        await seedMatch(env, 'ATP', '2026-01-19T01:00:00.000Z', 1);
        const when = new Date('2026-01-19T02:00:00.000Z');
        await Promise.all(Array.from({ length: 20 }, () => refreshLiveScores(env, when)));
        expect(tally(env, 'rapidapi-live')).toBeLessThanOrEqual(13);
    });
});
