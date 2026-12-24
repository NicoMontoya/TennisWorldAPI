import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { handleScheduled } from '../index.js';
import { createMemoryD1 } from '../d1Memory.js';
import { rememberTournaments, readDraw } from '../d1Store.js';
import { refreshActiveEvents } from '../eventRefresh.js';
import { claimRapidSlot } from '../upstreamClass.js';

const tournamentResults = vi.fn();
const tournamentFixtures = vi.fn();
const calendar = vi.fn();
const rankingsPaged = vi.fn();

vi.mock('../apiClient.js', async (importOriginal) => {
    const orig = await importOriginal();
    return {
        ...orig,
        rapidAPI: {
            ...orig.rapidAPI,
            tournamentResults: (...args) => tournamentResults(...args),
            tournamentFixtures: (...args) => tournamentFixtures(...args),
            calendar: (...args) => calendar(...args),
            rankingsPaged: (...args) => rankingsPaged(...args),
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
    const puts = [];
    return {
        CORS_ORIGIN: '*',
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
            async put(key, value) {
                puts.push(String(key));
                store.set(key, String(value));
            },
            async delete(key) { store.delete(key); },
            _store: store,
            _puts: puts,
        },
    };
}

function resultRow(id, winner = 1) {
    return {
        id,
        date: '2026-01-19T00:00:00.000Z',
        roundId: 6,
        player1Id: 1,
        player2Id: 2,
        match_winner: winner,
        result: '6-4 6-4',
        player1: { id: 1, name: 'A. Player' },
        player2: { id: 2, name: 'B. Player' },
    };
}

function fixtureRow(id) {
    return {
        id,
        date: '2026-01-19T11:00:00.000Z',
        roundId: 6,
        player1Id: 3,
        player2Id: 4,
        player1: { id: 3, name: 'C. Player' },
        player2: { id: 4, name: 'D. Player' },
    };
}

beforeEach(() => {
    installCaches();
    tournamentResults.mockReset();
    tournamentFixtures.mockReset();
    calendar.mockReset();
    rankingsPaged.mockReset();
    calendar.mockResolvedValue({ data: [] });
    rankingsPaged.mockResolvedValue({ data: [] });
    tournamentResults.mockImplementation(async (env, tour) => {
        await claimRapidSlot(env);
        return { data: { singles: [resultRow(tour === 'WTA' ? 22 : 11)] } };
    });
    tournamentFixtures.mockImplementation(async (env, tour) => {
        await claimRapidSlot(env);
        return { data: [fixtureRow(tour === 'WTA' ? 23 : 12)] };
    });
    globalThis.fetch = vi.fn(async () => { throw new Error('fetch must not run'); });
});

afterEach(() => {
    delete globalThis.caches;
    delete globalThis.fetch;
    vi.restoreAllMocks();
});

describe('scheduled event refresh', () => {
    it('stores a new January draw for ATP and WTA and shows the result on livescore', async () => {
        const env = mockEnv();
        const when = new Date('2026-01-19T12:00:00.000Z');
        await rememberTournaments(env, 'ATP', [{
            id: 580, name: 'Australian Open', tier: 'Grand Slam', date: '2026-01-18T00:00:00.000Z',
        }], { replace: true });
        await rememberTournaments(env, 'WTA', [{
            id: 581, name: 'Australian Open', tier: 'Grand Slam', date: '2026-01-18T00:00:00.000Z',
        }], { replace: true });

        const before = await worker.fetch(new Request('https://example.test/api/draws?tour=ATP&tournamentKey=580'), env);
        expect((await before.json()).data.rounds).toEqual([]);

        await handleScheduled(env, { scheduledTime: when.getTime(), cron: '0 */6 * * *' });

        const atp = await readDraw(env, 'ATP', '580');
        const wta = await readDraw(env, 'WTA', '581');
        expect(atp?.payload?.rounds?.length).toBeGreaterThan(0);
        expect(wta?.payload?.rounds?.length).toBeGreaterThan(0);

        const live = await worker.fetch(new Request('https://example.test/api/livescore?tour=ATP'), env);
        const body = await live.json();
        expect(body.data.some(row => row.status === 'Finished' && row.matchKey === '11')).toBe(true);
        expect(tournamentResults).toHaveBeenCalledTimes(2);
        expect(tournamentFixtures).toHaveBeenCalledTimes(2);
    });

    it('shares draw refreshes across a five-event week, longest-waiting first', async () => {
        const week = mockEnv();
        const events = [901, 902, 903, 904, 905];
        await rememberTournaments(week, 'ATP', events.map(id => ({
            id, name: `Tour ${id}`, tier: 'ATP 250', date: '2026-01-19T00:00:00.000Z',
        })), { replace: true });

        const counts = Object.fromEntries(events.map(id => [String(id), 0]));
        for (let pass = 0; pass < 3; pass++) {
            const when = new Date(Date.UTC(2026, 0, 19, 8 + pass, 0, 0));
            const rows = await refreshActiveEvents(week, when, { live: false });
            for (const row of rows) counts[row.id] = (counts[row.id] || 0) + 1;
        }
        const refreshed = Object.values(counts);
        expect(refreshed.some(n => n >= 1)).toBe(true);
        expect(Math.max(...refreshed) - Math.min(...refreshed)).toBeLessThanOrEqual(1);
    });
});
