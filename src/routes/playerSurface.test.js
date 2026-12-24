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

function match({ id, date, winner, tournamentId, name, court, opponent = 99, opponentName = '' }) {
    const row = {
        id,
        date,
        match_winner: winner,
        player1Id: winner,
        player2Id: opponent,
        player2: opponentName ? { id: opponent, name: opponentName } : undefined,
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
            matchKey: '2025-0416-369',
            date: `${PREV}-05-07`,
            tournamentName: 'Rome Masters',
            surface: 'clay',
            round: 'QF',
            opponentKey: '68074',
            opponentName: 'Carlos Alcaraz',
            won: true,
            score: '6-4 6-4',
        }]);
        installUpstream({
            playerKey: SINNER,
            matches: [
                match({
                    id: 30, date: `${PREV}-05-16`, winner: Number(SINNER), tournamentId: 416,
                    opponent: 68074, opponentName: 'Carlos Alcaraz',
                }),
            ],
            calendars: { [String(YEAR)]: [] },
        });

        const history = (await (await worker.fetch(
            get(`/api/player-history?tour=ATP&playerKey=${SINNER}`),
            env,
        )).json()).data;
        const prev = history.seasons.find(s => s.year === PREV);
        expect(prev.wins + prev.losses).toBe(1);
        expect(prev.clay).toEqual({ wins: 1, losses: 0 });
        expect(prev.hard).toEqual({ wins: 0, losses: 0 });
        expect(seasonSurfaceTotal(prev)).toBe(1);
    });

    it('leaves an ambiguous log join unknown and does not change season totals', async () => {
        await writeMatchLog(env, 'ATP', SINNER, [
            {
                matchKey: 'log-rome',
                date: `${PREV}-05-07`,
                tournamentName: 'Rome Masters',
                surface: 'clay',
                round: 'QF',
                opponentKey: '55',
                opponentName: 'Same Opponent',
                won: true,
                score: '6-4 6-4',
            },
            {
                matchKey: 'log-halle',
                date: `${PREV}-05-12`,
                tournamentName: 'Halle',
                surface: 'grass',
                round: 'QF',
                opponentKey: '55',
                opponentName: 'Same Opponent',
                won: false,
                score: '6-4 6-4',
            },
            {
                matchKey: 'log-extra',
                date: `${PREV}-09-01`,
                tournamentName: 'Unrelated Extra',
                surface: 'hard',
                round: 'F',
                opponentKey: '99',
                opponentName: 'Nobody',
                won: true,
                score: '6-4 6-4',
            },
        ]);
        installUpstream({
            playerKey: SINNER,
            matches: [
                match({
                    id: 40, date: `${PREV}-05-16`, winner: Number(SINNER), tournamentId: 900,
                    opponent: 55, opponentName: 'Same Opponent',
                }),
            ],
            calendars: { [String(YEAR)]: [] },
        });

        const history = (await (await worker.fetch(
            get(`/api/player-history?tour=ATP&playerKey=${SINNER}`),
            env,
        )).json()).data;
        const prev = history.seasons.find(s => s.year === PREV);
        expect(prev.wins).toBe(1);
        expect(prev.losses).toBe(0);
        expect(prev.unknown).toEqual({ wins: 1, losses: 0 });
        expect(prev.clay).toEqual({ wins: 0, losses: 0 });
        expect(prev.grass).toEqual({ wins: 0, losses: 0 });
        expect(seasonSurfaceTotal(prev)).toBe(1);
    });

    it('resolves most ATP past-season fixture matches from the career log', async () => {
        const log = [
            { matchKey: 'rg', date: `${PREV}-05-26`, tournamentName: 'Roland Garros', surface: 'clay', opponentKey: '11', opponentName: 'Opp Eleven', won: true, score: '6-4 6-4', round: 'QF' },
            { matchKey: 'wb', date: `${PREV}-06-30`, tournamentName: 'Wimbledon', surface: 'grass', opponentKey: '12', opponentName: 'Opp Twelve', won: false, score: '6-4 6-4', round: 'R16' },
            { matchKey: 'uo', date: `${PREV}-08-24`, tournamentName: 'Us Open', surface: 'hard', opponentKey: '13', opponentName: 'Opp Thirteen', won: true, score: '6-4 6-4', round: 'R16' },
            { matchKey: 'rm', date: `${PREV}-05-07`, tournamentName: 'Rome Masters', surface: 'clay', opponentKey: '14', opponentName: 'Opp Fourteen', won: true, score: '6-4 6-4', round: 'SF' },
            { matchKey: 'iw', date: `${PREV}-03-06`, tournamentName: 'Indian Wells Masters', surface: 'hard', opponentKey: '15', opponentName: 'Opp Fifteen', won: true, score: '6-4 6-4', round: 'QF' },
            { matchKey: 'bc', date: `${PREV}-04-14`, tournamentName: 'Barcelona', surface: 'clay', opponentKey: 's100', opponentName: 'Jack Draper', won: true, score: '6-4 6-4', round: 'QF' },
            { matchKey: 'mc', date: `${PREV}-04-06`, tournamentName: 'Monte Carlo Masters', surface: 'clay', opponentKey: '16', opponentName: 'Opp Sixteen', won: false, score: '6-4 6-4', round: 'QF' },
        ];
        await writeMatchLog(env, 'ATP', SINNER, log);

        const past = [
            match({ id: 1, date: `${PREV}-06-04`, winner: Number(SINNER), tournamentId: 520, opponent: 11, opponentName: 'Opp Eleven' }),
            match({ id: 2, date: `${PREV}-07-06`, winner: 12, tournamentId: 540, opponent: 12, opponentName: 'Opp Twelve' }),
            match({ id: 3, date: `${PREV}-09-01`, winner: Number(SINNER), tournamentId: 560, opponent: 13, opponentName: 'Opp Thirteen' }),
            match({ id: 4, date: `${PREV}-05-16`, winner: Number(SINNER), tournamentId: 416, opponent: 14, opponentName: 'Opp Fourteen' }),
            match({ id: 5, date: `${PREV}-03-14`, winner: Number(SINNER), tournamentId: 404, opponent: 15, opponentName: 'Opp Fifteen' }),
            match({ id: 6, date: `${PREV}-04-18`, winner: Number(SINNER), tournamentId: 425, opponent: 201, opponentName: 'Jack Draper' }),
            match({ id: 7, date: `${PREV}-04-11`, winner: 16, tournamentId: 410, opponent: 16, opponentName: 'Opp Sixteen' }),
            match({ id: 8, date: `${PREV}-02-10`, winner: Number(SINNER), tournamentId: 777, opponent: 88, opponentName: 'Challenger Opp' }),
        ];
        installUpstream({
            playerKey: SINNER,
            matches: past,
            calendars: { [String(YEAR)]: [] },
        });

        const history = (await (await worker.fetch(
            get(`/api/player-history?tour=ATP&playerKey=${SINNER}`),
            env,
        )).json()).data;
        const prev = history.seasons.find(s => s.year === PREV);
        expect(prev.wins + prev.losses).toBe(past.length);
        expect(seasonSurfaceTotal(prev)).toBe(past.length);
        const resolved = past.length - splitTotal(prev.unknown);
        expect(resolved).toBe(7);
        expect(resolved / past.length).toBe(0.875);
        expect(prev.unknown).toEqual({ wins: 1, losses: 0 });
        expect(prev.clay.wins + prev.clay.losses).toBe(4);
        expect(prev.grass.wins + prev.grass.losses).toBe(1);
        expect(prev.hard.wins + prev.hard.losses).toBe(2);
    });

    it('leaves WTA past-season fixture matches unknown when that tour has no career log', async () => {
        const past = [
            match({ id: 1, date: `${PREV}-06-04`, winner: Number(SABALENKA), tournamentId: 520, opponent: 11 }),
            match({ id: 2, date: `${PREV}-07-06`, winner: 12, tournamentId: 540, opponent: 12 }),
            match({ id: 3, date: `${PREV}-09-01`, winner: Number(SABALENKA), tournamentId: 560, opponent: 13 }),
            match({ id: 4, date: `${PREV}-05-16`, winner: Number(SABALENKA), tournamentId: 416, opponent: 14 }),
        ];
        installUpstream({
            playerKey: SABALENKA,
            matches: past,
            calendars: { [String(YEAR)]: [] },
        });

        const history = (await (await worker.fetch(
            get(`/api/player-history?tour=WTA&playerKey=${SABALENKA}`),
            env,
        )).json()).data;
        const prev = history.seasons.find(s => s.year === PREV);
        expect(prev.wins + prev.losses).toBe(4);
        expect(prev.unknown).toEqual({ wins: 3, losses: 1 });
        expect(prev.hard).toEqual({ wins: 0, losses: 0 });
        expect(prev.clay).toEqual({ wins: 0, losses: 0 });
        expect(prev.grass).toEqual({ wins: 0, losses: 0 });
        expect(seasonSurfaceTotal(prev)).toBe(4);
    });
});
