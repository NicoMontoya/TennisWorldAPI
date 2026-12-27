import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import worker from '../index.js';
import { rapidAPI } from '../apiClient.js';
import { createMemoryD1 } from '../d1Memory.js';
import { rememberStandings } from '../d1Store.js';
import { MATCHUP_CACHE_VERSION, MATCHUP_HTTP_CACHE } from './matchup.js';
import { RL_PER_MINUTE, rateLimitCacheUrl } from '../security.js';
import {
    MATCHUP_FILTER_KEYS,
    appendDistinctMeetings,
    buildFilters,
    classifySackmannRow,
    countedMeetings,
    dateInWindow,
    linkRoster,
    monthOverlapsWindow,
    normMatchupSurface,
    sameMeeting,
    sortPair,
} from '../matchupStats.js';

const SECRET = 'test-admin-secret';

function urlOf(req) {
    return typeof req === 'string' ? req : req.url;
}

function installCaches() {
    const store = new Map();
    globalThis.caches = {
        default: {
            async match(req) {
                const entry = store.get(urlOf(req));
                if (!entry) return undefined;
                return new Response(entry.body, { status: 200, headers: entry.headers });
            },
            async put(req, response) {
                const headers = {};
                response.headers.forEach((v, k) => { headers[k] = v; });
                store.set(urlOf(req), { body: await response.clone().text(), headers });
            },
            async delete(req) {
                return store.delete(urlOf(req));
            },
            _store: store,
        },
    };
    return store;
}

function mockEnv(extra = {}) {
    const store = new Map();
    return {
        CORS_ORIGIN: '*',
        ADMIN_SECRET: SECRET,
        DEMO_MODE: 'false',
        RAPIDAPI_KEY: 'rapid-key-sentinel',
        TENNIS_API_KEY: 'tennis-key-sentinel',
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
        ...extra,
    };
}

function watch(env) {
    const sql = [];
    const kv = [];
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (text) => {
        sql.push(String(text).replace(/\s+/g, ' ').trim());
        return prepare(text);
    };
    const get = env.TENNIS_CACHE.get.bind(env.TENNIS_CACHE);
    env.TENNIS_CACHE.get = async (key, type) => {
        kv.push(String(key));
        return get(key, type);
    };
    return { sql, kv };
}

let ipSeq = 1;
function nextIp() {
    const n = ipSeq++;
    return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
}

function get(path, ip = nextIp()) {
    return new Request(`https://example.test${path}`, {
        headers: { 'CF-Connecting-IP': ip },
    });
}

function post(path, body, { secret = SECRET, ip = nextIp(), origin = 'https://example.test' } = {}) {
    const headers = {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': ip,
    };
    if (origin) headers.Origin = origin;
    if (secret != null) headers['x-admin-secret'] = secret;
    return new Request(`https://example.test${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
    });
}

function side(over = {}) {
    return {
        svpt: 10,
        firstIn: 6,
        firstWon: 4,
        secondWon: 2,
        svGms: 2,
        ace: 2,
        df: 0,
        bpSaved: 1,
        bpFaced: 1,
        ...over,
    };
}

function matchBody(over = {}) {
    const { a, b, ...rest } = over;
    return {
        tour: 'ATP',
        matchKey: '2024-580-1',
        playerA: '100',
        playerB: '200',
        winnerId: '100',
        date: '2024-06-01',
        event: 'Paris',
        surface: 'Hard',
        round: 'SF',
        score: '6-4 7-6',
        hasStats: true,
        a: side(),
        b: side({ ace: 0, df: 1, bpSaved: 0 }),
        ...rest,
        ...(a ? { a } : {}),
        ...(b ? { b } : {}),
    };
}

async function seedRoster(env, players) {
    await seedRosterTour(env, 'ATP', players);
}

async function seedRosterTour(env, tour, players) {
    await rememberStandings(env, tour, players.map(player => ({
        playerKey: player.id,
        name: player.name,
        rank: player.rank,
        tour,
    })));
}

function seedH2H(env, idA, idB, matches) {
    const key = `tw:h2h-v13:ATP:${idA}:${idB}`;
    return env.TENNIS_CACHE.put(key, JSON.stringify({
        data: { h2hMatches: matches, surfaceSplits: {} },
        cachedAt: '2026-05-01T00:00:00.000Z',
        stale: false,
    }));
}

let fetchCalls;
let pastSpy;

beforeEach(() => {
    installCaches();
    fetchCalls = [];
    globalThis.fetch = vi.fn(async (url) => {
        fetchCalls.push(String(url));
        return new Response('upstream', { status: 599 });
    });
    pastSpy = vi.spyOn(rapidAPI, 'playerPastMatches').mockRejectedValue(new Error('upstream'));
});

afterEach(() => {
    expect(fetchCalls.filter(url => /rapidapi|api-tennis|player\/past-matches/i.test(url))).toEqual([]);
    expect(pastSpy).not.toHaveBeenCalled();
    delete globalThis.caches;
    delete globalThis.fetch;
    vi.restoreAllMocks();
});

describe('matchup stat math', () => {
    it('classifies qualifying rounds separately from Challenger main draws and quarterfinals', () => {
        expect(classifySackmannRow('C', 'R64')).toBe('challenger');
        expect(classifySackmannRow('C', 'Q1')).toBe('qualifying');
        expect(classifySackmannRow('G', 'Q2')).toBe('qualifying');
        expect(classifySackmannRow('M', 'Q1')).toBe('qualifying');
        expect(classifySackmannRow('A', 'Q2')).toBe('qualifying');
        expect(classifySackmannRow('G', 'QF')).toBe('tour');
        expect(classifySackmannRow('M', 'R16')).toBe('tour');
        expect(classifySackmannRow('F', 'F')).toBe('tour');
        expect(classifySackmannRow('D', 'RR')).toBe('tour');
        expect(classifySackmannRow('O', 'F')).toBe('tour');
    });

    it('folds carpet into hard and sorts the pair numerically', () => {
        expect(normMatchupSurface('Carpet')).toBe('hard');
        expect(normMatchupSurface('I.hard')).toBe('hard');
        expect(normMatchupSurface('Clay')).toBe('clay');
        expect(normMatchupSurface('Grass')).toBe('grass');
        expect(sortPair('1000', '999')).toEqual(['999', '1000']);
        expect(sortPair('s10', '10')).toEqual(['10', 's10']);
        expect(MATCHUP_FILTER_KEYS).toHaveLength(12);
        expect(MATCHUP_FILTER_KEYS.some(key => key.includes('carpet'))).toBe(false);
    });

    it('computes counting-stat percentages and leaves a zero-attempt stat null', () => {
        // One meeting. Aces are per service game (8/12), not per match (8).
        const filters = buildFilters([{
            date: '2025-06-01',
            surface: 'hard',
            a: { svpt: 80, firstIn: 48, firstWon: 36, secondWon: 16, svGms: 12, ace: 8, df: 3, bpSaved: 4, bpFaced: 6 },
            b: { svpt: 70, firstIn: 42, firstWon: 28, secondWon: 12, svGms: 11, ace: 4, df: 2, bpSaved: 2, bpFaced: 5 },
        }], '2026-05-25');
        const a = filters['career-all'].a;
        expect(filters['career-all'].n).toBe(1);
        expect(a.pointsWonPct).toBe(54.7);
        expect(filters['career-all'].b.pointsWonPct).toBe(45.3);
        expect(Math.round((a.pointsWonPct + filters['career-all'].b.pointsWonPct) * 10)).toBe(1000);
        expect(a.firstServeInPct).toBe(60);
        expect(a.firstServeWonPct).toBe(75);
        expect(a.secondServeWonPct).toBe(50);
        expect(a.serviceGamesHeldPct).toBe(83.3);
        expect(a.returnGamesWonPct).toBe(27.3);
        expect(a.returnPointsWonPct).toBe(42.9);
        expect(a.breakPointsSaved).toBe(4);
        expect(a.breakPointsFaced).toBe(6);
        expect(a.breakPointsWon).toBe(3);
        expect(a.breakPointChances).toBe(5);
        expect(a.acesPerServiceGame).toBe(0.67);
        expect(a.doubleFaultsPerServiceGame).toBe(0.25);
        expect(a.acesPerServiceGame).not.toBe(8);

        const empty = buildFilters([{
            date: '2025-06-01',
            surface: 'hard',
            a: { svpt: 0, firstIn: 0, firstWon: 0, secondWon: 0, svGms: 0, ace: 0, df: 0, bpSaved: 0, bpFaced: 0 },
            b: { svpt: 4, firstIn: 2, firstWon: 1, secondWon: 1, svGms: 1, ace: 0, df: 0, bpSaved: 0, bpFaced: 0 },
        }], null);
        expect(empty['career-all'].a.firstServeInPct).toBeNull();
        expect(empty['career-all'].a.breakPointsSaved).toBeNull();
        expect(empty['career-all'].a.breakPointsFaced).toBeNull();
        expect(empty['career-all'].a.breakPointsWon).toBeNull();
        expect(empty['career-all'].a.breakPointChances).toBeNull();
        expect(empty['career-all'].a.acesPerServiceGame).toBeNull();
        expect(empty['12m-all'].n).toBe(0);
    });

    it('derives return stats from the opponent serve columns', () => {
        // 201 breaks in 2000 games rounds to 10.1 on its own, while the
        // opponent's hold rounds to 90.0. Return games won must be 100 - hold.
        const filters = buildFilters([{
            date: '2025-01-01',
            surface: 'hard',
            a: { svpt: 30, firstIn: 20, firstWon: 10, secondWon: 5, svGms: 2000, ace: 1, df: 1, bpSaved: 10, bpFaced: 40 },
            b: { svpt: 80, firstIn: 40, firstWon: 20, secondWon: 10, svGms: 2000, ace: 1, df: 1, bpSaved: 5, bpFaced: 206 },
        }], null);
        const { a, b } = filters['career-all'];
        expect(b.serviceGamesHeldPct).toBe(90);
        expect(a.returnGamesWonPct).toBe(10);
        expect(a.returnGamesWonPct).toBe(Math.round((100 - b.serviceGamesHeldPct) * 10) / 10);
        expect(b.returnGamesWonPct).toBe(Math.round((100 - a.serviceGamesHeldPct) * 10) / 10);
        // 1 - (20 + 10) / 80 = 62.5
        expect(a.returnPointsWonPct).toBe(62.5);
        expect(a.breakPointsWon).toBe(b.breakPointsFaced - b.breakPointsSaved);
        expect(a.breakPointChances).toBe(b.breakPointsFaced);
        expect(a.breakPointChances).not.toBe(a.breakPointsFaced);
        expect(b.breakPointsWon).toBe(a.breakPointsFaced - a.breakPointsSaved);
        expect(b.breakPointChances).toBe(a.breakPointsFaced);

        // 201 of 2000 points rounds to 10.1, and the complement rounds to 90.0.
        // Publishing both rounded shares would sum to 100.1. B is 100 - A.
        const split = buildFilters([{
            date: '2025-01-01',
            surface: 'clay',
            a: { svpt: 2000, firstIn: 201, firstWon: 201, secondWon: 0, svGms: 1, ace: 0, df: 0, bpSaved: 0, bpFaced: 0 },
            b: { svpt: 0, firstIn: 0, firstWon: 0, secondWon: 0, svGms: 1, ace: 0, df: 0, bpSaved: 0, bpFaced: 0 },
        }], null)['career-clay'];
        expect(split.a.pointsWonPct).toBe(10.1);
        expect(split.b.pointsWonPct).toBe(89.9);
        expect(Math.round((split.a.pointsWonPct + split.b.pointsWonPct) * 10)).toBe(1000);
    });

    it('anchors last-12-months and last-2-years to the dataset date', () => {
        const anchor = '2026-05-25';
        expect(dateInWindow('2025-05-25', '12m', anchor)).toBe(true);
        expect(dateInWindow('2025-05-24', '12m', anchor)).toBe(false);
        expect(dateInWindow('2024-05-25', '2y', anchor)).toBe(true);
        expect(dateInWindow('2024-05-24', '2y', anchor)).toBe(false);
        expect(dateInWindow('1991-01-01', 'career', anchor)).toBe(true);
        expect(monthOverlapsWindow(2025, 5, '12m', anchor)).toBe(true);
        expect(monthOverlapsWindow(2025, 4, '12m', anchor)).toBe(false);
        expect(monthOverlapsWindow(2024, 1, '2y', anchor)).toBe(false);
        expect(monthOverlapsWindow(2024, 5, '2y', anchor)).toBe(true);
    });

    it('logs only the top 200 and skips ambiguous names', () => {
        const linked = linkRoster([
            { playerId: '47275', name: 'Jannik Sinner', rank: 1 },
            { playerId: '33648', name: 'Carlos Alcaraz', rank: 2 },
            { playerId: '7', name: 'Alex Smith', rank: 4 },
            { playerId: '8', name: 'Nobody Known', rank: 12 },
            { playerId: '9', name: 'Deep Cut', rank: 250 },
        ], {
            'jannik sinner': ['206173'],
            'carlos alcaraz': ['207989'],
            'alex smith': ['111', '222'],
        });
        expect(linked.mapped.map(row => row.playerId)).toEqual(['47275', '33648']);
        expect(linked.ambiguousTop200).toEqual([
            { name: 'Alex Smith', rank: 4, playerId: '7', sackmannIds: ['111', '222'] },
        ]);
        expect(linked.unmatchedTop200).toEqual([
            { name: 'Nobody Known', rank: 12, playerId: '8' },
        ]);
    });
});

describe('GET /api/matchup', () => {
    it('makes zero RapidAPI fetches on a cache miss and on a cache hit', async () => {
        const env = mockEnv();
        const seen = watch(env);
        await seedRoster(env, [
            { id: '100', name: 'Jannik Sinner', rank: 1 },
            { id: '200', name: 'Carlos Alcaraz', rank: 2 },
        ]);
        const imported = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches: [matchBody()],
        }), env);
        expect(imported.status).toBe(200);

        seen.sql.length = 0;
        seen.kv.length = 0;
        const first = await worker.fetch(get('/api/matchup?a=200&b=100'), env);
        const miss = await first.json();
        expect(first.status).toBe(200);
        expect(miss.ok).toBe(true);
        expect(miss.data.players.map(player => player.id)).toEqual(['100', '200']);
        expect(seen.sql.length).toBeLessThanOrEqual(5);
        expect(seen.kv.length).toBeLessThanOrEqual(8);
        expect(fetchCalls).toEqual([]);
        expect(pastSpy).not.toHaveBeenCalled();

        const sqlAfterMiss = seen.sql.length;
        const kvAfterMiss = seen.kv.length;
        const second = await worker.fetch(get('/api/matchup?a=100&b=200'), env);
        const hit = await second.json();
        expect(second.status).toBe(200);
        expect(hit.data.players.map(player => player.id)).toEqual(['100', '200']);
        expect(seen.sql.length).toBe(sqlAfterMiss);
        expect(seen.kv.length).toBe(kvAfterMiss);
        expect(fetchCalls).toEqual([]);
        expect(pastSpy).not.toHaveBeenCalled();
        expect(second.headers.get('Cache-Control')).toBe(MATCHUP_HTTP_CACHE);
        expect(second.headers.get('Cache-Control')).toBe('public, max-age=300, s-maxage=172800');
        const edgeUrls = [...caches.default._store.keys()].map(String);
        expect(edgeUrls.some(url => url.includes(MATCHUP_CACHE_VERSION))).toBe(true);
        expect(edgeUrls.some(url => url.includes('matchup-v1') || url.includes('matchup-v2') || url.includes('matchup-v3'))).toBe(false);
        expect(MATCHUP_CACHE_VERSION).toBe('matchup-v7');
    });

    it('does not store an empty 0-0 pair', async () => {
        const env = mockEnv();
        await seedRoster(env, [
            { id: '100', name: 'Listed One', rank: 5 },
            { id: '200', name: 'Listed Two', rank: 8 },
        ]);
        const res = await worker.fetch(get('/api/matchup?a=100&b=200'), env);
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.data.meetings).toEqual([]);
        expect(body.data.record).toMatchObject({ a: 0, b: 0 });
        expect(body.data.history).toEqual({ stored: false });
        expect(res.headers.get('Cache-Control')).toBe('no-store');
        const edgeUrls = [...caches.default._store.keys()].map(String);
        expect(edgeUrls.some(url => url.includes('matchup-v'))).toBe(false);
    });

    it('returns 200 with H2H-cache record and empty stats for a listed player with no Sackmann link', async () => {
        const env = mockEnv();
        await seedRoster(env, [
            { id: '100', name: 'Listed One', rank: 5 },
            { id: '200', name: 'Listed Two', rank: 8 },
        ]);
        await seedH2H(env, '100', '200', [
            {
                date: '2024-03-01',
                tournamentName: 'Indian Wells',
                surface: 'Hard',
                round: 'Quarterfinal',
                winner: 'First Player',
                player1Key: '100',
                player2Key: '200',
                player1Name: 'Listed One',
                player2Name: 'Listed Two',
                finalResult: '6-3 6-4',
                setScores: [{ p1: 6, p2: 3 }, { p1: 6, p2: 4 }],
            },
            {
                date: '2025-11-02',
                tournamentName: 'Paris',
                surface: 'Hard',
                round: 'Semifinal',
                winner: 'Second Player',
                player1Key: '100',
                player2Key: '200',
                finalResult: '7-6(5) 6-4',
                setScores: [{ p1: 6, p2: 7, tiebreak: { p1: 7, p2: 5 } }, { p1: 4, p2: 6 }],
            },
        ]);
        const res = await worker.fetch(get('/api/matchup?a=100&b=200'), env);
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.data.players).toEqual([
            { id: '100', name: 'Listed One', rank: 5 },
            { id: '200', name: 'Listed Two', rank: 8 },
        ]);
        expect(body.data.record).toEqual({ a: 1, b: 1, bySurface: { hard: { a: 1, b: 1 } } });
        expect(body.data.meetings).toHaveLength(2);
        expect(body.data.meetings.every(meeting => meeting.hasStats === false)).toBe(true);
        expect(body.data.lastMeeting).toMatchObject({
            date: '2025-11-02',
            event: 'Paris',
            round: 'SF',
            winnerId: '200',
            hasStats: false,
        });
        expect(body.data.recordAsOf).toBe('2025-11-02');
        expect(body.data.statsThrough).toBeNull();
        for (const block of Object.values(body.data.stats)) expect(block.n).toBe(0);
        expect(body.data.tourAvg.includesChallenger).toBe(true);
        for (const [key, block] of Object.entries(body.data.tourAvg)) {
            if (key === 'includesChallenger') continue;
            expect(block.a.n).toBe(0);
            expect(block.b.n).toBe(0);
        }
        expect(fetchCalls).toEqual([]);
    });

    it('returns a generic 400 for a same-id pair and a generic 404 for an unknown id, echoing neither', async () => {
        const env = mockEnv();
        const seen = watch(env);
        await seedRoster(env, [{ id: '100', name: 'Listed One', rank: 5 }]);
        seen.sql.length = 0;
        seen.kv.length = 0;

        const same = await worker.fetch(get('/api/matchup?a=5550001&b=5550001'), env);
        const sameText = await same.text();
        expect(same.status).toBe(400);
        expect(JSON.parse(sameText)).toEqual({ ok: false, error: 'Invalid matchup.' });
        expect(sameText).not.toContain('5550001');
        expect(same.headers.get('Cache-Control')).toBe('no-store');

        const junk = await worker.fetch(get('/api/matchup?a=not-an-id&b=100'), env);
        const junkText = await junk.text();
        expect(junk.status).toBe(400);
        expect(junkText).not.toContain('not-an-id');
        expect(seen.sql).toEqual([]);
        expect(seen.kv).toEqual([]);

        const missing = await worker.fetch(get('/api/matchup?a=100&b=24681357'), env);
        const missingText = await missing.text();
        expect(missing.status).toBe(404);
        expect(JSON.parse(missingText)).toEqual({
            ok: false,
            error: "We couldn't find this matchup.",
            rankings: '/rankings',
            rankingsLabel: 'See rankings',
        });
        expect(missingText).not.toContain('24681357');
        expect(missingText).not.toContain('100');
        expect(missing.headers.get('Cache-Control')).toBe('no-store');
        expect(seen.sql.some(sql => sql.includes('matchup_matches'))).toBe(false);
        expect(seen.kv.length).toBeLessThanOrEqual(4);
        expect(seen.sql.length).toBeLessThanOrEqual(2);
        expect(fetchCalls).toEqual([]);
    });

    it('does not treat a stat row alone as a known player', async () => {
        const env = mockEnv();
        const imported = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches: [matchBody({ playerA: '888001', playerB: '888002', winnerId: '888001' })],
        }), env);
        expect(imported.status).toBe(200);
        const missing = await worker.fetch(get('/api/matchup?a=888001&b=888002'), env);
        const text = await missing.text();
        expect(missing.status).toBe(404);
        expect(text).not.toContain('888001');
        expect(text).not.toContain('888002');

        await seedRoster(env, [
            { id: '888001', name: 'Now Listed', rank: 20 },
            { id: '888002', name: 'Also Listed', rank: 21 },
        ]);
        const res = await worker.fetch(get('/api/matchup?a=888002&b=888001'), env);
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.data.players[0]).toMatchObject({ id: '888001', name: 'Now Listed' });
        expect(body.data.stats['career-all'].n).toBe(1);
    });

    it('keeps live-feed meetings in the record and out of the stat sample', async () => {
        const env = mockEnv();
        await seedRoster(env, [
            { id: '100', name: 'Jannik Sinner', rank: 1 },
            { id: '200', name: 'Carlos Alcaraz', rank: 2 },
        ]);
        const matches = [
            matchBody({ matchKey: 'm1', date: '2024-01-15', surface: 'Hard' }),
            matchBody({ matchKey: 'm2', date: '2025-06-01', surface: 'Clay', winnerId: '200' }),
            matchBody({ matchKey: 'm3', date: '2026-05-20', surface: 'Grass' }),
            matchBody({ matchKey: 'm4', date: '2026-12-01', surface: 'Hard', hasStats: false, a: undefined, b: undefined }),
        ];
        const imported = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches,
        }), env);
        expect((await imported.json()).data.written).toBe(4);
        await seedH2H(env, '200', '100', [{
            date: '2026-11-01',
            tournamentName: 'Paris',
            surface: 'Hard',
            round: 'F',
            winner: 'First Player',
            player1Key: '200',
            player2Key: '100',
            finalResult: '6-4 6-4',
            setScores: [{ p1: 6, p2: 4 }, { p1: 6, p2: 4 }],
        }]);
        const res = await worker.fetch(get('/api/matchup?a=100&b=200'), env);
        const data = (await res.json()).data;
        expect(data.statsThrough).toBe('2026-05-20');
        expect(data.recordAsOf).toBe('2026-12-01');
        expect(data.record.a + data.record.b).toBe(5);
        expect(data.meetings.find(meeting => meeting.date === '2026-11-01').hasStats).toBe(false);
        expect(data.meetings.find(meeting => meeting.date === '2026-12-01').hasStats).toBe(false);
        expect(data.stats['career-all'].n).toBe(3);
        expect(data.stats['12m-all'].n).toBe(2);
        expect(data.stats['2y-all'].n).toBe(2);
        expect(data.stats['career-grass'].n).toBe(1);
        expect(data.stats['career-hard'].n).toBe(1);
        // 2 aces / 2 service games on each of 3 stat matches → 1, not 2 per match.
        expect(data.stats['career-all'].a.acesPerServiceGame).toBe(1);
        expect(data.stats['career-all'].b.doubleFaultsPerServiceGame).toBe(0.5);
    });

    it('counts a carpet meeting as hard and orients stats after sorting the pair', async () => {
        const env = mockEnv();
        await seedRoster(env, [
            { id: '100', name: 'Low', rank: 1 },
            { id: '200', name: 'High', rank: 2 },
        ]);
        await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches: [matchBody({
                surface: 'Carpet',
                event: 'Indoor Cup',
                playerA: '200',
                playerB: '100',
                winnerId: '100',
                a: side({ ace: 9, svGms: 2 }),
                b: side({ ace: 1, svGms: 2 }),
            })],
        }), env);
        const data = (await (await worker.fetch(get('/api/matchup?b=200&a=100'), env)).json()).data;
        expect(data.meetings[0].surface).toBe('hard');
        expect(data.record.bySurface.grass).toBeUndefined();
        expect(data.record.bySurface.hard).toEqual({ a: 1, b: 0 });
        expect(data.stats['career-hard'].n).toBe(1);
        expect(data.stats['career-grass'].n).toBe(0);
        expect(data.stats['career-all'].a.acesPerServiceGame).toBe(0.5);
        expect(JSON.stringify(data.stats)).not.toMatch(/carpet/i);
    });

    it('keeps return-side identities on every filter for the imported Sinner–Alcaraz rows', async () => {
        const fixture = JSON.parse(readFileSync(
            new URL('../fixtures/matchup/sinner-alcaraz.json', import.meta.url),
            'utf8',
        ));
        const env = mockEnv();
        await seedRoster(env, [
            { id: fixture.sinnerId, name: 'Jannik Sinner', rank: 1 },
            { id: fixture.alcarazId, name: 'Carlos Alcaraz', rank: 2 },
        ]);
        const matches = fixture.matches.map((row, index) => {
            const kind = classifySackmannRow(row.level, row.round);
            return {
                tour: kind === 'challenger' ? 'ATPCH' : 'ATP',
                tourneyLevel: row.level,
                level: kind === 'challenger' ? 'challenger' : 'tour',
                matchKey: `sa-${index + 1}`,
                playerA: fixture.sinnerId,
                playerB: fixture.alcarazId,
                winnerId: row.winner === 'sinner' ? fixture.sinnerId : fixture.alcarazId,
                date: row.date,
                event: row.event,
                surface: row.surface,
                round: row.round,
                score: row.score,
                hasStats: true,
                a: row.sinner,
                b: row.alcaraz,
            };
        });
        matches.push({
            tour: 'ATP',
            tourneyLevel: 'G',
            level: 'tour',
            matchKey: 'wimbledon-q2',
            playerA: fixture.sinnerId,
            playerB: fixture.alcarazId,
            winnerId: fixture.sinnerId,
            date: '2025-06-24',
            event: 'Wimbledon',
            surface: 'Grass',
            round: 'Q2',
            score: '6-4 6-2',
            hasStats: true,
            a: { svpt: 50, firstIn: 30, firstWon: 20, secondWon: 8, svGms: 10, ace: 2, df: 1, bpSaved: 2, bpFaced: 3 },
            b: { svpt: 48, firstIn: 28, firstWon: 18, secondWon: 8, svGms: 9, ace: 1, df: 2, bpSaved: 1, bpFaced: 4 },
        });
        // A later Challenger row must not move statsThrough past the newest tour stat.
        matches.push({
            tour: 'ATP',
            level: 'tour',
            matchKey: 'tour-through',
            playerA: '910001',
            playerB: '910002',
            winnerId: '910001',
            date: '2026-05-25',
            event: 'Tour Marker',
            surface: 'Hard',
            round: 'F',
            score: '6-4 6-4',
            hasStats: true,
            a: { svpt: 10, firstIn: 6, firstWon: 4, secondWon: 2, svGms: 2, ace: 1, df: 0, bpSaved: 1, bpFaced: 1 },
            b: { svpt: 10, firstIn: 6, firstWon: 4, secondWon: 2, svGms: 2, ace: 0, df: 1, bpSaved: 0, bpFaced: 1 },
        });
        matches.push({
            tour: 'ATPCH',
            level: 'challenger',
            matchKey: 'challenger-later',
            playerA: fixture.sinnerId,
            playerB: fixture.alcarazId,
            winnerId: fixture.alcarazId,
            date: '2026-06-01',
            event: 'Birmingham CH',
            surface: 'Grass',
            round: 'R32',
            score: '6-3 6-4',
            hasStats: true,
            a: { svpt: 40, firstIn: 20, firstWon: 12, secondWon: 6, svGms: 8, ace: 1, df: 1, bpSaved: 1, bpFaced: 2 },
            b: { svpt: 42, firstIn: 22, firstWon: 14, secondWon: 6, svGms: 8, ace: 2, df: 1, bpSaved: 2, bpFaced: 3 },
        });
        const imported = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches,
        }), env);
        expect(imported.status).toBe(200);
        const importedBody = await imported.json();
        expect(importedBody.data.omitted).toBe(1);
        expect(importedBody.data.written).toBe(matches.length - 1);

        const res = await worker.fetch(get(`/api/matchup?a=${fixture.alcarazId}&b=${fixture.sinnerId}`), env);
        const data = (await res.json()).data;
        expect(res.status).toBe(200);
        expect(data.record).toMatchObject({ a: 10, b: 7 });
        expect(data.record.a + data.record.b).toBe(17);
        expect(data.meetings.some(meeting => meeting.event === 'Villena CH' && meeting.level === 'challenger')).toBe(true);
        expect(data.meetings.some(meeting => meeting.round === 'Q2')).toBe(false);
        expect(data.meetings.some(meeting => meeting.round === 'QF' && meeting.level === 'tour')).toBe(true);
        expect(JSON.stringify(data.record)).not.toContain('Q2');
        expect(JSON.stringify(data.meetings)).not.toContain('Q2');
        expect(data.meetings.some(meeting => meeting.event === 'Birmingham CH' && meeting.level === 'challenger')).toBe(true);
        expect(data.lastMeeting.level).toBe('tour');
        expect(data.lastMeeting.date).toBe('2026-04-05');
        expect(data.recordAsOf).toBe('2026-04-05');
        expect(data.statsThrough).toBe('2026-05-25');
        expect(data.stats['career-all'].n).toBe(17);
        expect(data.tourAvg.includesChallenger).toBe(true);
        expect(data.stats['career-all'].a.breakPointsConverted).toBeUndefined();

        const complement = (value) => (value == null ? null : Math.round((100 - value) * 10) / 10);
        const pct = (num, den) => (!den || den <= 0 ? null : Math.round((Math.max(0, num) / den) * 1000) / 10);
        const serve = (rows, who) => rows.reduce((acc, row) => {
            acc.svpt += row[who].svpt;
            acc.firstWon += row[who].firstWon;
            acc.secondWon += row[who].secondWon;
            return acc;
        }, { svpt: 0, firstWon: 0, secondWon: 0 });

        for (const [key, block] of Object.entries(data.stats)) {
            const [window, surface] = key.split('-');
            const rows = fixture.matches.filter((row) => {
                if (row.level === 'C' || String(row.file).includes('qual_chall')) return false;
                if (surface !== 'all' && normMatchupSurface(row.surface) !== surface) return false;
                return dateInWindow(row.date, window, data.statsThrough);
            });
            const { a, b } = block;
            expect(a.returnGamesWonPct, key).toBe(complement(b.serviceGamesHeldPct));
            expect(b.returnGamesWonPct, key).toBe(complement(a.serviceGamesHeldPct));
            expect(a.breakPointChances, key).toBe(b.breakPointsFaced);
            expect(b.breakPointChances, key).toBe(a.breakPointsFaced);
            if (b.breakPointsFaced == null) expect(a.breakPointsWon, key).toBeNull();
            else expect(a.breakPointsWon, key).toBe(b.breakPointsFaced - b.breakPointsSaved);
            if (a.breakPointsFaced == null) expect(b.breakPointsWon, key).toBeNull();
            else expect(b.breakPointsWon, key).toBe(a.breakPointsFaced - a.breakPointsSaved);
            const [lo] = [fixture.sinnerId, fixture.alcarazId].sort((x, y) => Number(x) - Number(y));
            const aWho = lo === fixture.sinnerId ? 'sinner' : 'alcaraz';
            const bWho = aWho === 'sinner' ? 'alcaraz' : 'sinner';
            const left = serve(rows, aWho);
            const right = serve(rows, bWho);
            expect(a.returnPointsWonPct, key).toBe(pct(right.svpt - right.firstWon - right.secondWon, right.svpt));
            expect(b.returnPointsWonPct, key).toBe(pct(left.svpt - left.firstWon - left.secondWon, left.svpt));
            const den = left.svpt + right.svpt;
            if (!den) {
                expect(a.pointsWonPct, key).toBeNull();
                expect(b.pointsWonPct, key).toBeNull();
            } else {
                const aWon = (left.firstWon + left.secondWon) + (right.svpt - right.firstWon - right.secondWon);
                const aPct = pct(aWon, den);
                expect(a.pointsWonPct, key).toBe(aPct);
                expect(b.pointsWonPct, key).toBe(complement(aPct));
                expect(Math.round((a.pointsWonPct + b.pointsWonPct) * 10), key).toBe(1000);
            }
        }
    });

    it('rate limits per IP with the retry copy and does not call upstream', async () => {
        const env = mockEnv();
        const ip = '203.0.113.77';
        await caches.default.put(rateLimitCacheUrl('matchup', ip), new Response(
            JSON.stringify({ count: RL_PER_MINUTE.max, windowStart: Date.now() }),
            { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60' } },
        ));
        const res = await worker.fetch(get('/api/matchup?a=100&b=200', ip), env);
        const text = await res.text();
        expect(res.status).toBe(429);
        expect(text).toMatch(/Too many requests\. Try again in \d+s\./);
        expect(res.headers.get('Retry-After')).toMatch(/^\d+$/);
        expect(text).not.toContain('100');
        expect(text).not.toContain('200');
        expect(fetchCalls).toEqual([]);
        expect(pastSpy).not.toHaveBeenCalled();
    });

    it('fills Sinner–Alcaraz from one match log, either player order, with no upstream calls', async () => {
        const log = JSON.parse(readFileSync(
            new URL('../fixtures/matchup/sinner-alcaraz-log.json', import.meta.url),
            'utf8',
        ));
        const env = mockEnv();
        await seedRoster(env, [
            { id: '47275', name: 'Jannik Sinner', rank: 2 },
            { id: '68074', name: 'Carlos Alcaraz', rank: 3 },
        ]);
        await env.TENNIS_CACHE.put('tw:matches:v1:ATP:47275', JSON.stringify(log));
        // Same numeric ids on the other tour must not enter this ATP pair.
        await env.TENNIS_CACHE.put('tw:matches:v1:WTA:47275', JSON.stringify([{
            matchKey: 'wta-should-not-mix',
            date: '2024-01-01',
            tournamentName: 'Other Tour',
            surface: 'hard',
            round: 'F',
            opponentKey: '68074',
            opponentName: 'Someone Else',
            won: true,
            score: '6-0 6-0',
        }]));

        for (const path of ['/api/matchup?a=47275&b=68074', '/api/matchup?a=68074&b=47275']) {
            const res = await worker.fetch(get(path), env);
            const data = (await res.json()).data;
            expect(res.status, path).toBe(200);
            expect(data.players.map(player => player.id), path).toEqual(['47275', '68074']);
            expect(data.record, path).toMatchObject({
                a: 7,
                b: 10,
                bySurface: {
                    hard: { a: 3, b: 7 },
                    grass: { a: 2, b: 0 },
                    clay: { a: 2, b: 3 },
                },
            });
            expect(data.meetings, path).toHaveLength(17);
            expect(data.meetings.some(meeting => meeting.event === 'Other Tour'), path).toBe(false);
            expect(data.meetings.every(meeting => meeting.dateKind === 'eventStart'), path).toBe(true);
            expect(data.meetings.every(meeting => meeting.hasStats === false), path).toBe(true);
            const wimbledon = data.meetings.find(meeting => meeting.date === '2022-06-27');
            expect(wimbledon.score, path).toBe('6-1 6-4 6-7(8) 6-3');
            const retirement = data.meetings.find(meeting => meeting.event === 'Cincinnati Masters');
            expect(retirement.score, path).toBe('5-0 RET');
            expect(data.lastMeeting, path).toMatchObject({
                event: 'Monte Carlo Masters',
                date: '2026-04-05',
                dateKind: 'eventStart',
            });
            expect(data.recordThrough, path).toEqual({
                event: 'Monte Carlo Masters',
                year: 2026,
                dateKind: 'eventStart',
            });
            expect(data.history, path).toEqual({ stored: true });
            expect(data.source, path).toMatchObject({
                matchLog: true,
                name: 'Jeff Sackmann / Tennis Abstract',
                license: 'CC BY-NC-SA 4.0',
                licenseUrl: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
            });
            for (const block of Object.values(data.stats)) {
                expect(block.n, path).toBe(0);
                expect(block.a.pointsWonPct, path).toBeNull();
                expect(block.b.pointsWonPct, path).toBeNull();
            }
            expect(res.headers.get('Cache-Control'), path).toBe(MATCHUP_HTTP_CACHE);
        }
        expect(fetchCalls).toEqual([]);
        expect(pastSpy).not.toHaveBeenCalled();
    });

    it('reads the other player log when only one log is stored, and does not double-count a D1 row', async () => {
        const log = JSON.parse(readFileSync(
            new URL('../fixtures/matchup/sinner-alcaraz-log.json', import.meta.url),
            'utf8',
        ));
        const flipped = log.map(row => ({
            ...row,
            opponentKey: '47275',
            opponentName: 'Jannik Sinner',
            won: !row.won,
        }));
        const env = mockEnv();
        await seedRoster(env, [
            { id: '47275', name: 'Jannik Sinner', rank: 2 },
            { id: '68074', name: 'Carlos Alcaraz', rank: 3 },
        ]);
        await env.TENNIS_CACHE.put('tw:matches:v1:ATP:68074', JSON.stringify(flipped));
        const onlyB = await worker.fetch(get('/api/matchup?a=47275&b=68074'), env);
        const fromB = (await onlyB.json()).data;
        expect(fromB.record).toMatchObject({ a: 7, b: 10 });
        expect(fromB.meetings).toHaveLength(17);

        const imported = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches: [matchBody({
                matchKey: '2026-0410-373',
                playerA: '47275',
                playerB: '68074',
                winnerId: '47275',
                date: '2026-04-05',
                event: 'Monte Carlo Masters',
                surface: 'Clay',
                round: 'F',
                score: '7-6(5) 6-3',
            })],
        }), env);
        expect(imported.status).toBe(200);
        const overlap = await worker.fetch(get('/api/matchup?a=68074&b=47275'), env);
        const data = (await overlap.json()).data;
        expect(data.meetings).toHaveLength(17);
        expect(data.record).toMatchObject({ a: 7, b: 10 });
        expect(data.meetings.filter(meeting => meeting.event === 'Monte Carlo Masters')).toHaveLength(1);
        expect(data.stats['career-all'].n).toBe(1);
        expect(fetchCalls).toEqual([]);
        expect(pastSpy).not.toHaveBeenCalled();
    });

    it('keeps a walkover and a retirement, and reports no stored history when both sources are empty', async () => {
        const env = mockEnv();
        await seedRoster(env, [
            { id: '100', name: 'Listed One', rank: 5 },
            { id: '200', name: 'Listed Two', rank: 8 },
            { id: '300', name: 'Listed Three', rank: 9 },
            { id: '400', name: 'Listed Four', rank: 10 },
        ]);
        await env.TENNIS_CACHE.put('tw:matches:v1:ATP:100', JSON.stringify([
            {
                matchKey: 'wo-1',
                date: '2024-05-01',
                tournamentName: 'Madrid',
                surface: 'clay',
                round: 'QF',
                opponentKey: '200',
                won: true,
                score: 'W/O',
            },
            {
                matchKey: 'ret-1',
                date: '2024-06-01',
                tournamentName: 'Halle',
                surface: 'grass',
                round: 'F',
                opponentKey: '200',
                won: false,
                score: '5-0 RET',
            },
            {
                matchKey: 'qual-1',
                date: '2024-06-20',
                tournamentName: 'Wimbledon',
                surface: 'grass',
                round: 'Q2',
                opponentKey: '200',
                won: true,
                score: '6-4 6-2',
            },
        ]));
        const played = await worker.fetch(get('/api/matchup?a=200&b=100'), env);
        const data = (await played.json()).data;
        expect(data.meetings).toHaveLength(2);
        expect(data.record).toMatchObject({ a: 0, b: 1 });
        expect(data.meetings.map(meeting => meeting.score).sort()).toEqual(['5-0 RET', 'W/O']);
        expect(data.meetings.find(meeting => meeting.score === 'W/O')).toMatchObject({ walkover: true, counted: false });
        expect(data.lastMeeting.score).toBe('5-0 RET');
        expect(data.meetings.some(meeting => meeting.round === 'Q2')).toBe(false);

        const empty = await worker.fetch(get('/api/matchup?a=300&b=400'), env);
        const none = (await empty.json()).data;
        expect(none.record).toMatchObject({ a: 0, b: 0 });
        expect(none.meetings).toEqual([]);
        expect(none.history).toEqual({ stored: false });
        expect(none.source.matchLog).toBe(false);
        expect(empty.headers.get('Cache-Control')).toBe('no-store');
        expect(fetchCalls).toEqual([]);
        expect(pastSpy).not.toHaveBeenCalled();
    });

    it('counts a log row and a feed row once when the dates and keys differ', async () => {
        const env = mockEnv();
        await seedRoster(env, [
            { id: '47275', name: 'Jannik Sinner', rank: 2 },
            { id: '68074', name: 'Carlos Alcaraz', rank: 3 },
        ]);
        await env.TENNIS_CACHE.put('tw:matches:v1:ATP:47275', JSON.stringify([{
            matchKey: '2026-0410-373',
            date: '2026-04-05',
            tournamentName: 'Monte Carlo Masters',
            surface: 'clay',
            round: 'Final',
            opponentKey: '68074',
            opponentName: 'Carlos Alcaraz',
            won: true,
            score: '7-6(5) 6-3',
        }]));
        await seedH2H(env, '47275', '68074', [{
            matchKey: 'feed-monte-carlo-final',
            date: '2026-04-11',
            tournamentName: 'Monte Carlo Masters',
            surface: 'Clay',
            round: 'Final',
            winner: 'First Player',
            player1Key: '47275',
            player2Key: '68074',
            finalResult: '7-6(5) 6-3',
            setScores: [{ p1: 7, p2: 6, tiebreak: { p1: 7, p2: 5 } }, { p1: 6, p2: 3 }],
        }]);
        const res = await worker.fetch(get('/api/matchup?a=68074&b=47275'), env);
        const data = (await res.json()).data;
        expect(res.status).toBe(200);
        expect(data.meetings).toHaveLength(1);
        expect(data.record).toMatchObject({ a: 1, b: 0 });
        expect(data.meetings[0]).toMatchObject({
            event: 'Monte Carlo Masters',
            date: '2026-04-05',
            dateKind: 'eventStart',
            score: '7-6(5) 6-3',
        });
        expect(fetchCalls).toEqual([]);
        expect(pastSpy).not.toHaveBeenCalled();
    });

    it('keeps two close meetings in different events as two, including a walkover', async () => {
        const env = mockEnv();
        await seedRoster(env, [
            { id: '47275', name: 'Jannik Sinner', rank: 2 },
            { id: '68074', name: 'Carlos Alcaraz', rank: 3 },
        ]);
        await env.TENNIS_CACHE.put('tw:matches:v1:ATP:47275', JSON.stringify([
            {
                matchKey: '2026-0410-373',
                date: '2026-04-05',
                tournamentName: 'Monte Carlo Masters',
                surface: 'clay',
                round: 'Final',
                opponentKey: '68074',
                won: true,
                score: '7-6(5) 6-3',
            },
            {
                matchKey: '2026-0420-100',
                date: '2026-04-13',
                tournamentName: 'Barcelona',
                surface: 'clay',
                round: 'Final',
                opponentKey: '68074',
                won: false,
                score: 'W/O',
            },
        ]));
        await seedH2H(env, '68074', '47275', [
            {
                matchKey: 'feed-monte-carlo-final',
                date: '2026-04-11',
                tournamentName: 'Monte Carlo Masters',
                surface: 'Clay',
                round: 'Final',
                winner: 'Second Player',
                player1Key: '68074',
                player2Key: '47275',
                finalResult: '7-6(5) 6-3',
                setScores: [{ p1: 6, p2: 7, tiebreak: { p1: 5, p2: 7 } }, { p1: 3, p2: 6 }],
            },
            {
                matchKey: 'feed-barcelona-final',
                date: '2026-04-19',
                tournamentName: 'Barcelona',
                surface: 'Clay',
                round: 'Final',
                winner: 'First Player',
                player1Key: '68074',
                player2Key: '47275',
                finalResult: 'W/O',
                setScores: [],
            },
        ]);
        const res = await worker.fetch(get('/api/matchup?a=47275&b=68074'), env);
        const data = (await res.json()).data;
        expect(data.meetings).toHaveLength(2);
        expect(data.meetings.map(meeting => meeting.event).sort()).toEqual(['Barcelona', 'Monte Carlo Masters']);
        const barcelona = data.meetings.find(meeting => meeting.event === 'Barcelona');
        expect(barcelona).toMatchObject({ score: 'W/O', walkover: true, counted: false });
        expect(data.record).toMatchObject({ a: 1, b: 0 });
        expect(data.record.bySurface.clay).toEqual({ a: 1, b: 0 });
        expect(fetchCalls).toEqual([]);
        expect(pastSpy).not.toHaveBeenCalled();
    });

    it('counts renamed events once, and keeps back-to-back weeks and a round robin plus final as two', async () => {
        const pairs = [
            ['Roland Garros', 'Roland Garros - Paris'],
            ['Roland Garros', 'French Open'],
            ['Rome Masters', "Internazionali BNL d'Italia - Rome"],
        ];
        for (const [index, [logName, feedName]] of pairs.entries()) {
            const env = mockEnv();
            const left = String(51001 + index * 2);
            const right = String(51002 + index * 2);
            await seedRoster(env, [
                { id: left, name: 'Jannik Sinner', rank: 2 },
                { id: right, name: 'Carlos Alcaraz', rank: 3 },
            ]);
            await env.TENNIS_CACHE.put(`tw:matches:v1:ATP:${left}`, JSON.stringify([{
                matchKey: `log-${index}`,
                date: '2025-05-26',
                tournamentName: logName,
                surface: 'clay',
                round: 'F',
                opponentKey: right,
                won: false,
                score: '4-6 6-7(4) 6-4 7-6(3) 7-6(2)',
            }]));
            await seedH2H(env, right, left, [{
                matchKey: `feed-${index}`,
                date: '2025-06-08',
                tournamentName: feedName,
                surface: 'Clay',
                round: 'Final',
                winner: 'First Player',
                player1Key: right,
                player2Key: left,
                finalResult: '6-4 7-6 4-6 6-7 6-7',
                setScores: [
                    { p1: 6, p2: 4 },
                    { p1: 7, p2: 6, tiebreak: { p1: 7, p2: 4 } },
                    { p1: 4, p2: 6 },
                    { p1: 6, p2: 7, tiebreak: { p1: 3, p2: 7 } },
                    { p1: 6, p2: 7, tiebreak: { p1: 2, p2: 7 } },
                ],
            }]);
            const data = (await (await worker.fetch(get(`/api/matchup?a=${left}&b=${right}`), env)).json()).data;
            expect(data.meetings, `${logName} / ${feedName}`).toHaveLength(1);
            expect(data.meetings[0].event, `${logName} / ${feedName}`).toBe(logName);
        }

        const weeks = mockEnv();
        await seedRoster(weeks, [
            { id: '47275', name: 'Jannik Sinner', rank: 2 },
            { id: '68074', name: 'Carlos Alcaraz', rank: 3 },
        ]);
        await weeks.TENNIS_CACHE.put('tw:matches:v1:ATP:47275', JSON.stringify([
            {
                matchKey: 'week-1',
                date: '2026-04-06',
                tournamentName: 'Estoril',
                surface: 'clay',
                round: 'F',
                opponentKey: '68074',
                won: true,
                score: '6-4 6-4',
            },
            {
                matchKey: 'week-2',
                date: '2026-04-13',
                tournamentName: 'Munich',
                surface: 'clay',
                round: 'F',
                opponentKey: '68074',
                won: true,
                score: '6-4 6-4',
            },
        ]));
        const weekData = (await (await worker.fetch(get('/api/matchup?a=47275&b=68074'), weeks)).json()).data;
        expect(weekData.meetings).toHaveLength(2);

        const finals = mockEnv();
        await seedRoster(finals, [
            { id: '47275', name: 'Jannik Sinner', rank: 2 },
            { id: '68074', name: 'Carlos Alcaraz', rank: 3 },
        ]);
        await finals.TENNIS_CACHE.put('tw:matches:v1:ATP:47275', JSON.stringify([
            {
                matchKey: 'rr-1',
                date: '2025-11-09',
                tournamentName: 'Tour Finals',
                surface: 'hard',
                round: 'RR',
                opponentKey: '68074',
                won: true,
                score: '6-4 6-4',
            },
            {
                matchKey: 'final-1',
                date: '2025-11-09',
                tournamentName: 'Tour Finals',
                surface: 'hard',
                round: 'F',
                opponentKey: '68074',
                won: false,
                score: '6-3 6-3',
            },
        ]));
        const finalData = (await (await worker.fetch(get('/api/matchup?a=47275&b=68074'), finals)).json()).data;
        expect(finalData.meetings).toHaveLength(2);
        expect(finalData.record.a + finalData.record.b).toBe(2);
        expect(fetchCalls).toEqual([]);
        expect(pastSpy).not.toHaveBeenCalled();
    });

    it('joins Sunday-start finals seven days later, and the other listed event dates', async () => {
        const cases = [
            ['Tour Finals', '2025-11-09', '2025-11-16', 'hard', 'F'],
            ['Monte Carlo Masters', '2026-04-05', '2026-04-12', 'clay', 'F'],
            ['Beijing', '2024-09-26', '2024-10-02', 'hard', 'F'],
            ['Beijing', '2023-09-27', '2023-10-03', 'hard', 'SF'],
            ['Rome Masters', '2025-05-07', '2025-05-18', 'clay', 'F'],
            ['Cincinnati Masters', '2025-08-07', '2025-08-18', 'hard', 'F'],
            ['Us Open', '2025-08-25', '2025-09-07', 'hard', 'F'],
        ];
        for (const [index, [event, start, played, surface, round]] of cases.entries()) {
            const env = mockEnv();
            const left = String(52001 + index * 2);
            const right = String(52002 + index * 2);
            await seedRoster(env, [
                { id: left, name: 'Jannik Sinner', rank: 2 },
                { id: right, name: 'Carlos Alcaraz', rank: 3 },
            ]);
            await env.TENNIS_CACHE.put(`tw:matches:v1:ATP:${left}`, JSON.stringify([{
                matchKey: `log-${index}`,
                date: start,
                tournamentName: event,
                surface,
                round,
                opponentKey: right,
                won: true,
                score: '6-4 6-3',
            }]));
            await seedH2H(env, left, right, [{
                matchKey: `feed-${index}`,
                date: played,
                tournamentName: event,
                surface,
                round,
                winner: 'First Player',
                player1Key: left,
                player2Key: right,
                finalResult: '6-4 6-3',
                setScores: [{ p1: 6, p2: 4 }, { p1: 6, p2: 3 }],
            }]);
            const data = (await (await worker.fetch(get(`/api/matchup?a=${left}&b=${right}`), env)).json()).data;
            expect(data.meetings, event).toHaveLength(1);
            expect(data.record, event).toMatchObject({ a: 1, b: 0 });
        }
    });

    it('leaves walkovers out of the record and keeps retirements', async () => {
        const pairs = [
            { a: '5992', b: '6001', aWins: 27, bWins: 23, walkoverWinner: 'a' },
            { a: '6002', b: '6001', aWins: 24, bWins: 16, walkoverWinner: 'b' },
            { a: '6101', b: '6102', aWins: 19, bWins: 12, walkoverWinner: 'a' },
            { a: '47275', b: '68074', aWins: 7, bWins: 10, walkoverWinner: null },
        ];
        for (const pair of pairs) {
            const env = mockEnv();
            await seedRoster(env, [
                { id: pair.a, name: 'Player A', rank: 1 },
                { id: pair.b, name: 'Player B', rank: 2 },
            ]);
            const rows = [];
            for (let i = 0; i < pair.aWins; i++) {
                rows.push({
                    matchKey: `${pair.a}-w-${i}`,
                    date: new Date(Date.UTC(2005, 0, 1 + i * 10)).toISOString().slice(0, 10),
                    tournamentName: `Event A ${i}`,
                    surface: 'hard',
                    round: 'F',
                    opponentKey: pair.b,
                    won: true,
                    score: '6-4 6-4',
                });
            }
            for (let i = 0; i < pair.bWins; i++) {
                rows.push({
                    matchKey: `${pair.b}-w-${i}`,
                    date: new Date(Date.UTC(2010, 0, 1 + i * 10)).toISOString().slice(0, 10),
                    tournamentName: `Event B ${i}`,
                    surface: 'clay',
                    round: 'SF',
                    opponentKey: pair.b,
                    won: false,
                    score: i === 0 && pair.a === '47275' ? '5-0 RET' : '6-3 6-3',
                });
            }
            if (pair.walkoverWinner) {
                rows.push({
                    matchKey: `${pair.a}-wo`,
                    date: '2020-03-01',
                    tournamentName: 'Walkover Event',
                    surface: 'hard',
                    round: 'F',
                    opponentKey: pair.b,
                    won: pair.walkoverWinner === 'a',
                    score: pair.a === '6002' ? ' W/O' : (pair.a === '6101' ? 'Walkover' : 'W/O'),
                });
            }
            await env.TENNIS_CACHE.put(`tw:matches:v1:ATP:${pair.a}`, JSON.stringify(rows));
            const data = (await (await worker.fetch(get(`/api/matchup?a=${pair.a}&b=${pair.b}`), env)).json()).data;
            const [lo] = [pair.a, pair.b].sort((x, y) => Number(x) - Number(y));
            const aIsLo = lo === pair.a;
            expect(data.record.a, pair.a).toBe(aIsLo ? pair.aWins : pair.bWins);
            expect(data.record.b, pair.a).toBe(aIsLo ? pair.bWins : pair.aWins);
            if (pair.walkoverWinner) {
                const walkover = data.meetings.find(meeting => meeting.walkover);
                expect(walkover.counted).toBe(false);
                expect(data.meetings).toHaveLength(pair.aWins + pair.bWins + 1);
            }
            if (pair.a === '47275') {
                expect(data.meetings.some(meeting => meeting.score === '5-0 RET')).toBe(true);
                expect(data.record.a + data.record.b).toBe(17);
            }
        }

        const env = mockEnv();
        await seedRoster(env, [
            { id: '100', name: 'Listed One', rank: 5 },
            { id: '200', name: 'Listed Two', rank: 8 },
        ]);
        await env.TENNIS_CACHE.put('tw:matches:v1:ATP:100', JSON.stringify([{
            matchKey: 'wo-log',
            date: '2024-05-01',
            tournamentName: 'Madrid',
            surface: 'clay',
            round: 'QF',
            opponentKey: '200',
            won: true,
            score: 'W/O',
        }]));
        await seedH2H(env, '100', '200', [{
            matchKey: 'wo-feed',
            date: '2024-05-04',
            tournamentName: 'Madrid',
            surface: 'Clay',
            round: 'Quarterfinal',
            winner: 'First Player',
            player1Key: '100',
            player2Key: '200',
            finalResult: '6-4 6-4',
            setScores: [{ p1: 6, p2: 4 }, { p1: 6, p2: 4 }],
        }]);
        const merged = (await (await worker.fetch(get('/api/matchup?a=100&b=200'), env)).json()).data;
        expect(merged.meetings).toHaveLength(1);
        expect(merged.meetings[0]).toMatchObject({ walkover: true, counted: false });
        expect(merged.record).toMatchObject({ a: 0, b: 0 });
        expect(fetchCalls).toEqual([]);
    });

    it('keeps nearby events apart when a walkover and a scored win share a round', async () => {
        const cibulkova = '68001';
        const azarenka = '68002';
        const rome = {
            date: '2012-05-14',
            dateKind: 'eventStart',
            event: 'Rome',
            surface: 'clay',
            round: 'R16',
            score: 'W/O',
            winnerId: cibulkova,
            matchKey: '2012-rome-wo',
            fromLog: true,
        };
        const rolandGarros = {
            date: '2012-05-28',
            dateKind: 'eventStart',
            event: 'Roland Garros',
            surface: 'clay',
            round: 'R16',
            score: '6-2 7-6(4)',
            winnerId: cibulkova,
            matchKey: '2012-rg-r16',
            fromLog: true,
        };
        for (const [left, right] of [[rome, rolandGarros], [rolandGarros, rome]]) {
            const merged = appendDistinctMeetings([left], [right]);
            expect(merged).toHaveLength(2);
            expect(countedMeetings(merged)).toHaveLength(1);
            const rg = merged.find(meeting => meeting.event === 'Roland Garros');
            expect(rg.score).toBe('6-2 7-6(4)');
            expect(rg.walkover).not.toBe(true);
            expect(sameMeeting(left, right)).toBe(false);
        }

        const feedRg = {
            date: '2012-05-28',
            event: 'Roland Garros',
            surface: 'clay',
            round: 'R16',
            score: '6-2 7-6(4)',
            winnerId: cibulkova,
            matchKey: 'feed-rg-r16',
        };
        const mixed = appendDistinctMeetings([rome], [feedRg]);
        expect(mixed).toHaveLength(2);
        expect(countedMeetings(mixed)).toHaveLength(1);
        expect(mixed.find(meeting => meeting.event === 'Roland Garros').score).toBe('6-2 7-6(4)');

        const env = mockEnv();
        await seedRoster(env, [
            { id: azarenka, name: 'Victoria Azarenka', rank: 1 },
            { id: cibulkova, name: 'Dominika Cibulkova', rank: 16 },
        ]);
        await env.TENNIS_CACHE.put(`tw:matches:v1:ATP:${cibulkova}`, JSON.stringify([
            {
                matchKey: rome.matchKey,
                date: rome.date,
                tournamentName: 'Rome',
                surface: 'clay',
                round: 'R16',
                opponentKey: azarenka,
                won: true,
                score: 'W/O',
            },
            {
                matchKey: rolandGarros.matchKey,
                date: rolandGarros.date,
                tournamentName: 'Roland Garros',
                surface: 'clay',
                round: 'R16',
                opponentKey: azarenka,
                won: true,
                score: '6-2 7-6(4)',
            },
        ]));
        const data = (await (await worker.fetch(get(`/api/matchup?a=${azarenka}&b=${cibulkova}`), env)).json()).data;
        expect(data.meetings).toHaveLength(2);
        expect(data.record.a + data.record.b).toBe(1);
        const rgRow = data.meetings.find(meeting => meeting.event === 'Roland Garros');
        expect(rgRow.score).toBe('6-2 7-6(4)');
        expect(rgRow.walkover).not.toBe(true);
        expect(fetchCalls).toEqual([]);
    });

    it('keeps same-round clay meetings a fortnight apart as two counted wins', async () => {
        const pairs = [
            {
                a: '68011',
                b: '68012',
                winner: '68011',
                rows: [
                    { matchKey: '1990-rome', date: '1990-05-07', event: 'Rome', round: 'R16', score: '6-4 6-4' },
                    { matchKey: '1990-rg', date: '1990-05-28', event: 'Roland Garros', round: 'R16', score: '7-5 6-3' },
                ],
            },
            {
                a: '68021',
                b: '68022',
                winner: '68021',
                rows: [
                    { matchKey: '1979-eastbourne', date: '1979-06-18', event: 'Eastbourne', round: 'SF', score: '6-4 6-7 6-2' },
                    { matchKey: '1979-wim', date: '1979-06-25', event: 'Wimbledon', round: 'SF', score: '6-4 6-7 6-2' },
                ],
            },
        ];
        for (const pair of pairs) {
            const meetings = pair.rows.map(row => ({
                date: row.date,
                dateKind: 'eventStart',
                event: row.event,
                surface: row.event === 'Wimbledon' || row.event === 'Eastbourne' ? 'grass' : 'clay',
                round: row.round,
                score: row.score,
                winnerId: pair.winner,
                matchKey: row.matchKey,
                fromLog: true,
            }));
            for (const ordered of [meetings, [...meetings].reverse()]) {
                const merged = appendDistinctMeetings([ordered[0]], [ordered[1]]);
                expect(merged, pair.rows[0].event).toHaveLength(2);
                expect(countedMeetings(merged), pair.rows[0].event).toHaveLength(2);
            }
        }
    });

    it('keeps the same score at two events as two meetings', async () => {
        const cases = [
            {
                a: '68031',
                b: '68032',
                rows: [
                    { matchKey: '2006-404-76', date: '2006-03-06', event: 'Indian Wells Masters', score: '6-3 6-4' },
                    { matchKey: '2006-403-69', date: '2006-03-20', event: 'Miami Masters', score: '6-3 6-4' },
                ],
            },
            {
                a: '68041',
                b: '68042',
                rows: [
                    { matchKey: '2006-canada', date: '2006-08-07', event: 'Canada', score: '6-4 6-3' },
                    { matchKey: '2006-cincinnati', date: '2006-08-14', event: 'Cincinnati', score: '6-4 6-3' },
                ],
            },
        ];
        for (const item of cases) {
            const meetings = item.rows.map(row => ({
                date: row.date,
                dateKind: 'eventStart',
                event: row.event,
                surface: 'hard',
                round: 'R32',
                score: row.score,
                winnerId: item.a,
                matchKey: row.matchKey,
                fromLog: true,
            }));
            expect(sameMeeting(meetings[0], meetings[1])).toBe(false);
            const merged = appendDistinctMeetings([meetings[0]], [meetings[1]]);
            expect(merged).toHaveLength(2);
            expect(countedMeetings(merged)).toHaveLength(2);

            const env = mockEnv();
            await seedRoster(env, [
                { id: item.a, name: 'Player A', rank: 1 },
                { id: item.b, name: 'Player B', rank: 2 },
            ]);
            await env.TENNIS_CACHE.put(`tw:matches:v1:ATP:${item.a}`, JSON.stringify(item.rows.map(row => ({
                matchKey: row.matchKey,
                date: row.date,
                tournamentName: row.event,
                surface: 'hard',
                round: 'R32',
                opponentKey: item.b,
                won: true,
                score: row.score,
            }))));
            const data = (await (await worker.fetch(get(`/api/matchup?a=${item.a}&b=${item.b}`), env)).json()).data;
            expect(data.meetings).toHaveLength(2);
            expect(data.record).toMatchObject({ a: 2, b: 0 });
        }
    });

    it('still merges a log row with the feed row for the same final', () => {
        const base = { winnerId: '68074', round: 'F', score: '6-3 6-4' };
        expect(sameMeeting(
            { ...base, date: '2026-05-24', event: 'Roland Garros', dateKind: 'eventStart' },
            { ...base, date: '2026-06-07', event: 'French Open' },
        )).toBe(true);
    });

    it('reads names, ranks, and logs for the tour that owns the pair', async () => {
        const env = mockEnv();
        const puts = [];
        const put = env.TENNIS_CACHE.put.bind(env.TENNIS_CACHE);
        env.TENNIS_CACHE.put = async (key, value) => {
            puts.push(String(key));
            return put(key, value);
        };
        await seedRosterTour(env, 'WTA', [
            { id: '36558', name: 'Elena Rybakina', rank: 5 },
            { id: '38911', name: 'Kaja Juvan', rank: 80 },
            { id: '14609', name: 'Harriet Dart', rank: 90 },
        ]);
        await seedRosterTour(env, 'ATP', [
            { id: '24008', name: 'Alexander Zverev', rank: 3 },
            { id: '38911', name: 'Ugo Humbert', rank: 16 },
            { id: '14609', name: 'Thiago Monteiro', rank: 70 },
        ]);
        await env.TENNIS_CACHE.put('tw:matches:v1:WTA:36558', JSON.stringify([{
            matchKey: 'wta-ryba-juvan',
            date: '2024-06-01',
            tournamentName: 'Berlin',
            surface: 'grass',
            round: 'QF',
            opponentKey: '38911',
            won: true,
            score: '6-3 6-4',
        }]));
        await env.TENNIS_CACHE.put('tw:matches:v1:ATP:24008', JSON.stringify([{
            matchKey: 'atp-zverev-humbert',
            date: '2024-05-01',
            tournamentName: 'Munich',
            surface: 'clay',
            round: 'SF',
            opponentKey: '38911',
            won: true,
            score: '6-4 6-4',
        }, {
            matchKey: 'atp-zverev-monteiro',
            date: '2023-02-01',
            tournamentName: 'Cordoba',
            surface: 'clay',
            round: 'R16',
            opponentKey: '14609',
            won: false,
            score: '3-6 4-6',
        }]));
        await env.TENNIS_CACHE.put('tw:matches:v1:WTA:14609', JSON.stringify([{
            matchKey: 'wta-should-not-mix',
            date: '2023-02-01',
            tournamentName: 'Other Tour',
            surface: 'hard',
            round: 'F',
            opponentKey: '24008',
            won: true,
            score: '6-0 6-0',
        }]));
        puts.length = 0;

        const wta = (await (await worker.fetch(get('/api/matchup?a=36558&b=38911'), env)).json()).data;
        expect(wta.tour).toBe('WTA');
        expect(wta.path).toBe('/matchup/wta/36558-38911');
        expect(wta.players).toEqual([
            { id: '36558', name: 'Elena Rybakina', rank: 5 },
            { id: '38911', name: 'Kaja Juvan', rank: 80 },
        ]);
        expect(wta.record).toMatchObject({ a: 1, b: 0 });

        const atp = (await (await worker.fetch(get('/api/matchup?a=24008&b=38911'), env)).json()).data;
        expect(atp.tour).toBe('ATP');
        expect(atp.path).toBe('/matchup/atp/24008-38911');
        expect(atp.players).toEqual([
            { id: '24008', name: 'Alexander Zverev', rank: 3 },
            { id: '38911', name: 'Ugo Humbert', rank: 16 },
        ]);
        expect(atp.record).toMatchObject({ a: 1, b: 0 });

        const monteiro = (await (await worker.fetch(get('/api/matchup?a=14609&b=24008'), env)).json()).data;
        expect(monteiro.tour).toBe('ATP');
        expect(monteiro.players.map(player => player.name).sort()).toEqual(['Alexander Zverev', 'Thiago Monteiro']);
        expect(monteiro.players.map(player => player.name)).not.toContain('Harriet Dart');
        expect(monteiro.record.a + monteiro.record.b).toBe(1);

        const flipped = (await (await worker.fetch(get('/api/matchup?a=38911&b=36558'), env)).json()).data;
        expect(flipped.record).toEqual(wta.record);
        expect(flipped.players).toEqual(wta.players);

        const missing = await worker.fetch(get('/api/matchup?a=24008&b=36558'), env);
        const missingText = await missing.text();
        expect(missing.status).toBe(404);
        expect(JSON.parse(missingText).error).toBe("We couldn't find this matchup.");
        expect(missingText).not.toContain('24008');
        expect(missingText).not.toContain('36558');

        const explicit = (await (await worker.fetch(get('/api/matchup?a=38911&b=14609&tour=WTA'), env)).json()).data;
        expect(explicit.players.map(player => player.name).sort()).toEqual(['Harriet Dart', 'Kaja Juvan']);

        expect(puts).toEqual([]);
        expect(fetchCalls).toEqual([]);
        expect(pastSpy).not.toHaveBeenCalled();
    });

    it('does not let the same numeric player key cross from ATP into WTA', async () => {
        const env = mockEnv();
        await seedRosterTour(env, 'ATP', [
            { id: '38911', name: 'Ugo Humbert', rank: 16 },
            { id: '73956', name: 'Matteo Arnaldi', rank: 37 },
        ]);
        await seedRosterTour(env, 'WTA', [
            { id: '38911', name: 'Kaja Juvan', rank: 80 },
            { id: '73956', name: 'Ranah Akua Stoiber', rank: 90 },
        ]);
        const atp = (await (await worker.fetch(get('/api/matchup?a=38911&b=73956&tour=ATP'), env)).json()).data;
        const wta = (await (await worker.fetch(get('/api/matchup?a=38911&b=73956&tour=WTA'), env)).json()).data;
        expect(atp.players).toEqual([
            { id: '38911', name: 'Ugo Humbert', rank: 16 },
            { id: '73956', name: 'Matteo Arnaldi', rank: 37 },
        ]);
        expect(wta.players).toEqual([
            { id: '38911', name: 'Kaja Juvan', rank: 80 },
            { id: '73956', name: 'Ranah Akua Stoiber', rank: 90 },
        ]);
        expect(atp.players.map(player => player.name)).not.toContain('Kaja Juvan');
        expect(wta.players.map(player => player.name)).not.toContain('Ugo Humbert');
        expect(fetchCalls).toEqual([]);
    });

    it('returns choice data when both ids are shared, and keeps old unique-tour links working', async () => {
        const env = mockEnv();
        await seedRosterTour(env, 'ATP', [
            { id: '14609', name: 'Thiago Monteiro', rank: 70 },
            { id: '38911', name: 'Ugo Humbert', rank: 16 },
            { id: '100', name: 'Listed One', rank: 5 },
            { id: '200', name: 'Listed Two', rank: 8 },
        ]);
        await seedRosterTour(env, 'WTA', [
            { id: '14609', name: 'Harriet Dart', rank: 90 },
            { id: '38911', name: 'Kaja Juvan', rank: 80 },
        ]);
        const choice = await worker.fetch(get('/api/matchup?a=38911&b=14609'), env);
        const body = await choice.json();
        expect(choice.status).toBe(409);
        expect(body).toMatchObject({
            ok: false,
            error: 'ambiguous_tour',
            heading: 'Which matchup?',
        });
        expect(body.tours).toEqual([
            {
                tour: 'ATP',
                players: [
                    { id: '14609', name: 'Thiago Monteiro', rank: 70 },
                    { id: '38911', name: 'Ugo Humbert', rank: 16 },
                ],
            },
            {
                tour: 'WTA',
                players: [
                    { id: '14609', name: 'Harriet Dart', rank: 90 },
                    { id: '38911', name: 'Kaja Juvan', rank: 80 },
                ],
            },
        ]);
        expect(choice.headers.get('Cache-Control')).toBe('no-store');

        const old = await worker.fetch(get('/api/matchup?a=200&b=100'), env);
        expect(old.status).toBe(200);
        expect((await old.json()).data.players.map(player => player.id)).toEqual(['100', '200']);
        expect(fetchCalls).toEqual([]);
    });
});

describe('POST /api/admin/import-matchup', () => {
    it('rejects a missing secret without echoing it', async () => {
        const env = mockEnv();
        const res = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches: [],
        }, { secret: 'SENTINEL_SECRET_VALUE' }), env);
        const text = await res.text();
        expect(res.status).toBe(401);
        expect(JSON.parse(text)).toEqual({ ok: false, error: 'Unauthorized' });
        expect(text).not.toContain('SENTINEL_SECRET_VALUE');
    });

    it('caps the chunk, upserts matches, and never moves statsThrough backwards', async () => {
        const env = mockEnv({ D1_BACKFILL_BATCH: '2' });
        const tooMany = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches: [
                matchBody({ matchKey: 'a-1', event: 'EVENT_SENTINEL_XYZ' }),
                matchBody({ matchKey: 'a-2' }),
                matchBody({ matchKey: 'a-3' }),
            ],
        }), env);
        const tooManyText = await tooMany.text();
        expect(tooMany.status).toBe(400);
        expect(tooManyText).toContain('at most 2');
        expect(tooManyText).not.toContain('EVENT_SENTINEL_XYZ');
        expect(env.DB._tables.matchup_matches).toHaveLength(0);

        const first = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches: [
                matchBody({ matchKey: 'pair-1', date: '2024-01-01', score: '6-0 6-0' }),
                matchBody({ matchKey: 'pair-2', date: '2026-05-25', hasStats: true }),
            ],
        }), env);
        expect((await first.json()).data.written).toBe(2);

        const again = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches: [matchBody({ matchKey: 'pair-1', date: '2024-01-01', score: '7-5 6-3' })],
        }), env);
        expect((await again.json()).data.written).toBe(1);
        expect(env.DB._tables.matchup_matches).toHaveLength(2);
        expect(env.DB._tables.matchup_matches.find(row => row.match_key === 'pair-1').score).toBe('7-5 6-3');

        const older = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches: [matchBody({ matchKey: 'pair-3', date: '2020-06-01' })],
        }), env);
        expect((await older.json()).data.written).toBe(1);
        const dateless = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'matches',
            matches: [matchBody({ matchKey: 'pair-4', date: '2026-12-01', hasStats: false })],
        }), env);
        expect((await dateless.json()).data.written).toBe(1);
        const through = env.DB._tables.matchup_meta.find(row => row.key === 'stats_through');
        expect(through.value).toBe('2026-05-25');
    });

    it('replaces a month summary instead of adding it, and returns the top-200 log', async () => {
        const env = mockEnv({ D1_BACKFILL_BATCH: '1' });
        const month = {
            playerId: '100',
            surface: 'hard',
            year: 2026,
            month: 5,
            matches: 10,
            svpt: 100, firstIn: 60, firstWon: 40, secondWon: 20, svGms: 20,
            ace: 10, df: 4, bpSaved: 8, bpFaced: 10,
            oppSvpt: 90, oppFirstWon: 30, oppSecondWon: 20, oppSvGms: 18,
            oppBpSaved: 4, oppBpFaced: 9,
        };
        await worker.fetch(post('/api/admin/import-matchup', { kind: 'summaries', rows: [month] }), env);
        await worker.fetch(post('/api/admin/import-matchup', { kind: 'summaries', rows: [month] }), env);
        expect(env.DB._tables.matchup_player_year).toHaveLength(1);
        expect(env.DB._tables.matchup_player_year[0].matches).toBe(10);

        const roster = [
            { playerId: '100', name: 'Jannik Sinner', rank: 1 },
            { playerId: '500', name: 'Carlos Alcaraz', rank: 2 },
            { playerId: '200', name: 'Alex Smith', rank: 4 },
            { playerId: '300', name: 'Nobody Known', rank: 12 },
            { playerId: '400', name: 'Deep Cut', rank: 250 },
        ];
        const byName = {
            'jannik sinner': ['206173'],
            'carlos alcaraz': ['207989'],
            'alex smith': ['111', '222'],
        };
        const first = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'id-map',
            tour: 'ATP',
            roster,
            byName,
            offset: 0,
        }), env);
        const page = (await first.json()).data;
        expect(page.written).toBe(1);
        expect(page.mapped).toBe(2);
        expect(page.nextOffset).toBe(1);
        expect(page.unmatchedTop200.map(row => row.playerId)).toEqual(['300']);
        expect(page.ambiguousTop200.map(row => row.playerId)).toEqual(['200']);
        expect(page.unmatchedTop200.some(row => row.rank === 250)).toBe(false);

        const second = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'id-map',
            tour: 'ATP',
            roster,
            byName,
            offset: page.nextOffset,
        }), env);
        expect((await second.json()).data.nextOffset).toBeNull();
        expect(env.DB._tables.matchup_id_map).toHaveLength(2);

        const again = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'id-map',
            tour: 'ATP',
            roster,
            byName,
        }), env);
        expect((await again.json()).data.written).toBe(1);
        expect(env.DB._tables.matchup_id_map).toHaveLength(2);

        const unknown = await worker.fetch(get('/api/matchup?a=100&b=300'), env);
        const unknownText = await unknown.text();
        expect(unknown.status).toBe(404);
        expect(unknownText).not.toContain('300');
        const linked = await worker.fetch(get('/api/matchup?a=500&b=100'), env);
        const linkedBody = await linked.json();
        expect(linked.status).toBe(200);
        expect(linkedBody.data.players).toEqual([
            { id: '100', name: 'Jannik Sinner', rank: null },
            { id: '500', name: 'Carlos Alcaraz', rank: null },
        ]);
        expect(linkedBody.data.stats['career-all'].n).toBe(0);
        expect(linkedBody.data.tourAvg['career-hard'].a.n).toBe(10);
        expect(linkedBody.data.tourAvg['12m-hard'].a.n).toBe(0);
    });

    it('still returns the top-200 log when the daily write budget is closed', async () => {
        const env = mockEnv({ D1_DAILY_WRITE_BUDGET: '0' });
        const res = await worker.fetch(post('/api/admin/import-matchup', {
            kind: 'id-map',
            tour: 'ATP',
            roster: [
                { playerId: '16', name: 'Linked Ace', rank: 1 },
                { playerId: '15', name: 'Unmatched Ace', rank: 3 },
            ],
            byName: { 'linked ace': ['999'] },
        }), env);
        const data = (await res.json()).data;
        expect(res.status).toBe(200);
        expect(data.written).toBe(0);
        expect(data.budget).toBe(true);
        expect(data.unmatchedTop200).toEqual([
            { name: 'Unmatched Ace', rank: 3, playerId: '15' },
        ]);
        expect(env.DB._tables.matchup_id_map).toHaveLength(0);
    });
});

describe('matchup migration', () => {
    it('creates the pair, summary, and id-map tables and does not add a carpet surface', () => {
        const sql = readFileSync(new URL('../../migrations/0004_matchup.sql', import.meta.url), 'utf8');
        expect(sql).toContain('CREATE TABLE IF NOT EXISTS matchup_matches');
        expect(sql).toContain('CREATE TABLE IF NOT EXISTS matchup_player_year');
        expect(sql).toContain('CREATE TABLE IF NOT EXISTS matchup_id_map');
        expect(sql).toContain('Carpet is stored as hard');
        expect(sql).not.toContain("'carpet'");
    });
});
