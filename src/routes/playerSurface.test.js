import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import worker from '../index.js';
import { cache } from '../cache.js';
import { writeMatchLog } from './playerMatches.js';
import { QuotaStopError } from '../quotaStop.js';

const YEAR = new Date().getFullYear();
const PREV = YEAR - 1;
const SINNER = '47275';
const SABALENKA = '18455';

function mockEnv() {
    const store = new Map();
    const puts = [];
    return {
        CORS_ORIGIN: '*',
        RAPIDAPI_KEY: 'test-rapid-key',
        TENNIS_CACHE: {
            async get(key, type) {
                const raw = store.get(key);
                if (raw === undefined) return null;
                if (type === 'json' || type?.type === 'json') {
                    try { return JSON.parse(raw); } catch { return raw; }
                }
                return raw;
            },
            async put(key, value, opts) {
                puts.push({ key, opts });
                store.set(key, value);
            },
            async delete(key) { store.delete(key); },
            _store: store,
            _puts: puts,
        },
    };
}

function cacheUrl(req) {
    return typeof req === 'string' ? req : req.url;
}

function installMockCaches() {
    const store = new Map();
    globalThis.caches = {
        default: {
            async match(req) {
                const entry = store.get(cacheUrl(req));
                if (!entry) return undefined;
                return new Response(entry.body, { headers: entry.headers });
            },
            async put(req, res) {
                const headers = {};
                res.headers.forEach((v, k) => { headers[k] = v; });
                store.set(cacheUrl(req), { body: await res.text(), headers });
            },
            async delete(req) {
                return store.delete(cacheUrl(req));
            },
            _store: store,
        },
    };
}

function get(path) {
    return new Request(`https://tennisworld-api.nicomontoya.workers.dev${path}`, {
        headers: { 'CF-Connecting-IP': '203.0.113.80' },
    });
}

function match({ id, date, winner, tournamentId, name, court, opponent = 99 }) {
    const row = {
        id,
        date,
        match_winner: winner,
        player1Id: winner,
        player2Id: opponent,
        tournamentId,
        roundId: 7,
    };
    if (name || court) {
        row.tournament = { id: tournamentId, name: name || '', court: court ? { name: court } : undefined };
    }
    return row;
}

function splitTotal(bucket) {
    return (bucket?.wins || 0) + (bucket?.losses || 0);
}

function seasonSurfaceTotal(season) {
    return splitTotal(season.hard) + splitTotal(season.clay) + splitTotal(season.grass) + splitTotal(season.unknown);
}

function statsSurfaceTotal(surface) {
    return splitTotal(surface.hard) + splitTotal(surface.clay) + splitTotal(surface.grass) + splitTotal(surface.unknown);
}

describe('player surface splits', () => {
    let env;
    let fetchCalls;

    beforeEach(() => {
        env = mockEnv();
        installMockCaches();
        fetchCalls = [];
    });

    afterEach(() => {
        delete globalThis.caches;
        delete globalThis.fetch;
        vi.restoreAllMocks();
    });

    function installUpstream({ tourPath, playerKey, matches, calendars = {} }) {
        globalThis.fetch = vi.fn(async (url) => {
            const u = String(url);
            fetchCalls.push(u);
            let body = { data: [] };
            if (u.includes('/player/past-matches/')) {
                body = u.includes(`/player/past-matches/${playerKey}`) ? { data: matches } : { data: [] };
            } else if (u.includes('/player/titles/')) {
                body = { data: [] };
            } else if (u.includes('/player/profile/')) {
                body = { data: { birthday: '2001-08-16T00:00:00.000Z' } };
            } else if (u.includes('/tournament/calendar/')) {
                const year = (u.match(/\/tournament\/calendar\/(\d{4})/) || [])[1];
                const page1 = u.includes('pageNo=1');
                body = { data: page1 ? (calendars[year] || []) : [] };
            }
            return new Response(JSON.stringify(body), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        });
        return tourPath;
    }

    async function seedCurrentCalendar(tour, rows) {
        await cache.set(env, 3600, { data: rows }, 'calendar-year', tour, String(YEAR));
    }

    const atpPrevMatches = [
        match({
            id: 1, date: `${PREV}-05-28`, winner: Number(SINNER), tournamentId: 520,
            name: 'Roland Garros', opponent: 11,
        }),
        match({
            id: 2, date: `${PREV}-06-30`, winner: 12, tournamentId: 540,
            name: 'Wimbledon', opponent: 12,
        }),
        match({
            id: 3, date: `${PREV}-08-25`, winner: Number(SINNER), tournamentId: 560,
            name: 'US Open', opponent: 13,
        }),
        match({
            id: 4, date: `${YEAR}-01-20`, winner: Number(SINNER), tournamentId: 1001,
            name: 'Australian Open', court: 'Hard', opponent: 14,
        }),
    ];

    it.each([
        ['ATP', SINNER],
        ['WTA', SABALENKA],
    ])('counts a past %s season on clay and grass instead of hard', async (tour, playerKey) => {
        const winner = Number(playerKey);
        const matches = atpPrevMatches.map(m => ({
            ...m,
            match_winner: m.match_winner === Number(SINNER) ? winner : m.match_winner,
            player1Id: m.player1Id === Number(SINNER) ? winner : m.player1Id,
        }));
        installUpstream({
            tourPath: tour.toLowerCase(),
            playerKey,
            matches,
            calendars: {
                [String(YEAR)]: [{ id: 1001, name: 'Australian Open', court: { name: 'Hard' }, rankId: 4 }],
            },
        });
        await seedCurrentCalendar(tour, [
            { id: 1001, name: 'Australian Open', court: { name: 'Hard' }, rankId: 4 },
        ]);

        const historyRes = await worker.fetch(get(`/api/player-history?tour=${tour}&playerKey=${playerKey}`), env);
        expect(historyRes.status).toBe(200);
        const history = (await historyRes.json()).data;
        const prev = history.seasons.find(s => s.year === PREV);
        expect(prev).toBeTruthy();
        expect(prev.wins + prev.losses).toBe(3);
        expect(prev.clay).toEqual({ wins: 1, losses: 0 });
        expect(prev.grass).toEqual({ wins: 0, losses: 1 });
        expect(prev.hard).toEqual({ wins: 1, losses: 0 });
        expect(seasonSurfaceTotal(prev)).toBe(3);

        const statsRes = await worker.fetch(get(`/api/player-stats?tour=${tour}&playerKey=${playerKey}`), env);
        const stats = (await statsRes.json()).data;
        expect(stats.surface.clay.wins + stats.surface.clay.losses).toBeGreaterThanOrEqual(1);
        expect(stats.surface.grass.wins + stats.surface.grass.losses).toBeGreaterThanOrEqual(1);
        expect(statsSurfaceTotal(stats.surface)).toBe(matches.length);
    });

    it('puts a match with no determinable surface in unknown, not hard', async () => {
        const matches = [
            match({
                id: 10, date: `${PREV}-03-01`, winner: Number(SINNER), tournamentId: 7777,
                opponent: 21,
            }),
            match({
                id: 11, date: `${YEAR}-02-01`, winner: Number(SINNER), tournamentId: 1001,
                name: 'Australian Open', court: 'Hard', opponent: 22,
            }),
        ];
        installUpstream({
            playerKey: SINNER,
            matches,
            calendars: {
                [String(YEAR)]: [{ id: 1001, name: 'Australian Open', court: { name: 'Hard' }, rankId: 4 }],
            },
        });
        await seedCurrentCalendar('ATP', [
            { id: 1001, name: 'Australian Open', court: { name: 'Hard' }, rankId: 4 },
        ]);

        const history = (await (await worker.fetch(
            get(`/api/player-history?tour=ATP&playerKey=${SINNER}`),
            env,
        )).json()).data;
        const prev = history.seasons.find(s => s.year === PREV);
        expect(prev.hard).toEqual({ wins: 0, losses: 0 });
        expect(prev.unknown).toEqual({ wins: 1, losses: 0 });
        expect(seasonSurfaceTotal(prev)).toBe(prev.wins + prev.losses);

        const stats = (await (await worker.fetch(
            get(`/api/player-stats?tour=ATP&playerKey=${SINNER}`),
            env,
        )).json()).data;
        expect(stats.surface.unknown).toEqual({ wins: 1, losses: 0 });
        expect(stats.surface.hard.wins + stats.surface.hard.losses).toBe(1);
        expect(statsSurfaceTotal(stats.surface)).toBe(2);
    });

    it('does not serve a stale player-history-v1 entry that painted every past match hard', async () => {
        await cache.set(env, 3600, {
            careerTitles: 0,
            seasons: [{
                year: PREV,
                wins: 2,
                losses: 1,
                titles: 0,
                winPct: 67,
                hard: { wins: 2, losses: 1 },
                clay: { wins: 0, losses: 0 },
                grass: { wins: 0, losses: 0 },
            }],
        }, 'player-history-v1', 'ATP', SINNER);

        installUpstream({
            playerKey: SINNER,
            matches: atpPrevMatches.filter(m => String(m.date).startsWith(String(PREV))),
            calendars: { [String(YEAR)]: [] },
        });

        const history = (await (await worker.fetch(
            get(`/api/player-history?tour=ATP&playerKey=${SINNER}`),
            env,
        )).json()).data;
        const prev = history.seasons.find(s => s.year === PREV);
        expect(prev.clay.wins + prev.clay.losses).toBe(1);
        expect(prev.grass.wins + prev.grass.losses).toBe(1);
        expect(prev.hard).toEqual({ wins: 1, losses: 0 });
    });

    it('keeps season totals when the upstream cap blocks a refill', async () => {
        await env.TENNIS_CACHE.put(
            `tw:player-history-v1:ATP:${SINNER}:stale`,
            JSON.stringify({
                data: {
                    careerTitles: 4,
                    seasons: [{
                        year: PREV,
                        wins: 58,
                        losses: 6,
                        titles: 6,
                        winPct: 91,
                        hard: { wins: 58, losses: 6 },
                        clay: { wins: 0, losses: 0 },
                        grass: { wins: 0, losses: 0 },
                    }],
                },
                cachedAt: new Date().toISOString(),
                stale: true,
            }),
        );

        globalThis.fetch = vi.fn(async () => {
            throw new QuotaStopError();
        });

        const historyRes = await worker.fetch(get(`/api/player-history?tour=ATP&playerKey=${SINNER}`), env);
        expect(historyRes.status).toBe(200);
        const history = (await historyRes.json()).data;
        expect(history.seasons).toHaveLength(1);
        expect(history.seasons[0].wins).toBe(58);
        expect(history.seasons[0].losses).toBe(6);
        expect(history.seasons[0].titles).toBe(6);
        expect(history.careerTitles).toBe(4);
        expect(history.seasons[0].hard).toEqual({ wins: 0, losses: 0 });
        expect(history.seasons[0].unknown).toEqual({ wins: 58, losses: 6 });
        expect(fetchCalls.length + globalThis.fetch.mock.calls.length).toBeGreaterThanOrEqual(0);
    });

    it('uses a stored match-log surface when the calendar row is missing', async () => {
        await writeMatchLog(env, 'ATP', SINNER, [{
            matchKey: 'log-1',
            date: `${PREV}-05-07`,
            tournamentName: 'Rome Masters',
            surface: 'clay',
            round: 'QF',
            opponentKey: '68074',
            opponentName: 'Alcaraz',
            won: true,
            score: '6-4 6-4',
        }]);
        installUpstream({
            playerKey: SINNER,
            matches: [
                match({
                    id: 30, date: `${PREV}-05-07`, winner: Number(SINNER), tournamentId: 416,
                    opponent: 68074,
                }),
            ],
            calendars: { [String(YEAR)]: [] },
        });

        const history = (await (await worker.fetch(
            get(`/api/player-history?tour=ATP&playerKey=${SINNER}`),
            env,
        )).json()).data;
        const prev = history.seasons.find(s => s.year === PREV);
        expect(prev.clay).toEqual({ wins: 1, losses: 0 });
        expect(prev.hard).toEqual({ wins: 0, losses: 0 });
    });
});
