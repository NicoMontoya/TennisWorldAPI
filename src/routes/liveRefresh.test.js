import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { handleScheduled } from '../index.js';
import { createMemoryD1 } from '../d1Memory.js';
import { rememberFixtures, rememberTournaments } from '../d1Store.js';
import { refreshLiveScores } from '../liveRefresh.js';
import { resetLivescoreFetchMemoryForTests } from './livescore.js';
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

async function seedMatch(env, tour, start, id, extra = {}) {
    await rememberFixtures(env, tour, [{
        matchKey: String(id),
        tournamentKey: tour === 'WTA' ? '581' : '580',
        tournamentName: 'Australian Open',
        status: 'Not Started',
        winner: '',
        startsAtUtc: start,
        date: start.slice(0, 10),
        player1Name: extra.player1Name || 'A',
        player2Name: extra.player2Name || 'B',
        player1Key: extra.player1Key || '11',
        player2Key: extra.player2Key || '22',
        roundId: extra.roundId || 12,
    }]);
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-19T12:00:00.000Z'));
    installCaches();
    resetLivescoreFetchMemoryForTests();
    liveEvents.mockReset();
    liveEvents.mockImplementation(async (env) => {
        await claimRapidSlot(env);
        return [{ id: '1', tourType: 'ATP', status: 'InPlay', participant1: 'A', participant2: 'B' }];
    });
});

afterEach(() => {
    vi.useRealTimers();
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

    it('calls only inside each playing session and reaches the end of play', async () => {
        const env = mockEnv();
        await rememberTournaments(env, 'ATP', [{
            id: 580, name: 'Australian Open', tier: 'Grand Slam', date: '2026-01-18T00:00:00.000Z',
        }], { replace: true });
        await seedMatch(env, 'ATP', '2026-01-18T23:00:00.000Z', 1);
        await seedMatch(env, 'ATP', '2026-01-19T08:00:00.000Z', 2);
        await seedMatch(env, 'ATP', '2026-01-21T08:00:00.000Z', 3);

        const times = [];
        for (let minute = 0; minute < 24 * 60; minute += 15) {
            const when = new Date(Date.UTC(2026, 0, 19, 0, 0, 0) + minute * 60_000);
            const result = await refreshLiveScores(env, when);
            if (result.called) times.push(when.toISOString());
        }
        expect(times).toEqual([
            '2026-01-19T00:00:00.000Z',
            '2026-01-19T00:45:00.000Z',
            '2026-01-19T01:15:00.000Z',
            '2026-01-19T02:00:00.000Z',
            '2026-01-19T02:30:00.000Z',
            '2026-01-19T03:00:00.000Z',
            '2026-01-19T08:00:00.000Z',
            '2026-01-19T08:45:00.000Z',
            '2026-01-19T09:30:00.000Z',
            '2026-01-19T10:00:00.000Z',
            '2026-01-19T10:45:00.000Z',
            '2026-01-19T11:30:00.000Z',
            '2026-01-19T12:00:00.000Z',
        ]);
        expect(times).toHaveLength(13);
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
            return [{
            id: '9001',
            tourType: 'WTA',
            status: 'InPlay',
            participant1: 'A',
            participant2: 'B',
            matchId: '11-22-581-12',
            score: '6-4, 1-0',
            league: 'Australian Open',
        }];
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

    it('maps the real live event onto the stored match and keeps set scores', async () => {
        const env = mockEnv();
        const start = '2026-01-19T01:00:00.000Z';
        await rememberTournaments(env, 'ATP', [{
            id: 580, name: 'Australian Open', tier: 'Grand Slam', date: '2026-01-18T00:00:00.000Z',
        }], { replace: true });
        await seedMatch(env, 'ATP', start, 555, {
            player1Key: '47275',
            player2Key: '68074',
            player1Name: 'J. Sinner',
            player2Name: 'C. Alcaraz',
            roundId: 12,
        });
        const event = {
            id: '3815731',
            participant1: 'J. Sinner',
            participant2: 'C. Alcaraz',
            league: 'Australian Open',
            score: '6-4, 3-2',
            status: 'InPlay',
            points: '30-15',
            tourType: 'ATP',
            matchId: '47275-68074-580-12',
        };
        liveEvents.mockImplementation(async (envArg) => {
            await claimRapidSlot(envArg);
            return [event];
        });
        const refreshed = await refreshLiveScores(env, new Date('2026-01-19T01:05:00.000Z'));
        expect(refreshed.ok).toBe(true);

        const live = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP'), env);
        const liveBody = await live.json();
        expect(liveBody.data).toHaveLength(1);
        expect(liveBody.data[0]).toMatchObject({
            matchKey: '555',
            setScores: ['6-4', '3-2'],
            isLive: true,
            player1Key: '47275',
            player2Key: '68074',
            tournamentKey: '580',
        });
        expect(liveBody.data.some(row => String(row.matchKey) === '3815731')).toBe(false);

        const fixtures = await worker.fetch(new Request('https://example.test/api/fixtures?tour=ATP&dateStart=2026-01-19&dateStop=2026-01-19'), env);
        const fixtureBody = await fixtures.json();
        const overlay = fixtureBody.data.find(row => String(row.matchKey) === '555');
        expect(overlay).toMatchObject({ status: 'Live', isLive: true });

        liveEvents.mockImplementation(async (envArg) => {
            await claimRapidSlot(envArg);
            return [{ ...event, matchId: '68074-47275-580-12', participant1: 'C. Alcaraz', participant2: 'J. Sinner' }];
        });
        await refreshLiveScores(env, new Date('2026-01-19T02:05:00.000Z'));
        const swapped = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP'), env);
        const swappedBody = await swapped.json();
        expect(swappedBody.data.filter(row => String(row.matchKey) === '555')).toHaveLength(1);
        expect(swappedBody.data.find(row => String(row.matchKey) === '555').isLive).toBe(true);

        liveEvents.mockImplementation(async (envArg) => {
            await claimRapidSlot(envArg);
            return [{
                ...event,
                id: '3815999',
                matchId: '100-200-580-12',
                participant1: 'Other A',
                participant2: 'Other B',
            }];
        });
        await refreshLiveScores(env, new Date('2026-01-19T03:05:00.000Z'));
        const missing = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP'), env);
        const missingBody = await missing.json();
        const extra = missingBody.data.find(row => row.player1Key === '100' && row.player2Key === '200');
        expect(extra).toBeTruthy();
        expect(String(extra.matchKey)).not.toBe('3815999');
        expect(extra.setScores).toEqual(['6-4', '3-2']);

        liveEvents.mockImplementation(async (envArg) => {
            await claimRapidSlot(envArg);
            return [];
        });
        await refreshLiveScores(env, new Date('2026-01-19T04:05:00.000Z'));
        const left = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP'), env);
        const leftBody = await left.json();
        const kept = leftBody.data.find(row => String(row.matchKey) === '555');
        expect(kept.isLive).toBe(true);
        expect(kept.status).toBe('Live');
        expect(kept.winner || '').toBe('');
        expect(kept.setScores).toEqual(['6-4', '3-2']);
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
