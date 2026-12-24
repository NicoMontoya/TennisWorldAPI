import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { cache } from '../cache.js';
import { createMemoryD1 } from '../d1Memory.js';
import { rememberStandings } from '../d1Store.js';
import { writeMatchLog } from './playerMatches.js';
import { H2H_CACHE_VERSION } from './h2h.js';
import { RL_PER_MINUTE, rateLimitCacheUrl } from '../security.js';

const SINNER = '47275';
const ALCARAZ = '68074';
const SWIATEK = '434762';
const SABALENKA = '421515';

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

function mockEnv() {
    const store = new Map();
    const puts = [];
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

function get(path, ip = '9.9.9.9') {
    return new Request(`https://example.test${path}`, {
        headers: { 'CF-Connecting-IP': ip },
    });
}

async function seedRoster(env, tour, players) {
    await rememberStandings(env, tour, players.map(player => ({
        playerKey: player.id,
        name: player.name,
        rank: player.rank,
        tour,
    })));
    await cache.set(env, 300, players.map(player => ({
        playerKey: player.id,
        name: player.name,
        rank: player.rank,
        tour,
    })), 'standings2', tour);
}

function meeting({ matchKey, date, won, opponentKey, opponentName = 'Opp' }) {
    return {
        matchKey, date, tournamentName: 'Test Open', surface: 'hard', round: 'F',
        opponentKey, opponentName, won, score: '6-4 6-4',
    };
}

let fetchCalls;

beforeEach(() => {
    installCaches();
    fetchCalls = [];
    globalThis.fetch = vi.fn(async (url) => {
        fetchCalls.push(String(url));
        return new Response(JSON.stringify({ data: [] }), {
            status: 200,
            headers: {
                'content-type': 'application/json',
                'x-ratelimit-requests-limit': '10000',
                'x-ratelimit-requests-remaining': '9000',
                'x-ratelimit-requests-reset': '600000',
            },
        });
    });
});

afterEach(() => {
    delete globalThis.caches;
    delete globalThis.fetch;
    vi.restoreAllMocks();
});

describe('public h2h and predict stored reads', () => {
    it('does not call upstream for varied unknown pairs on an empty cache', async () => {
        for (const path of [
            i => `/api/h2h?tour=ATP&playerKeyA=${1000 + i}&playerKeyB=${5000 + i}`,
            i => `/api/predict?tour=ATP&playerKeyA=${1000 + i}&playerKeyB=${5000 + i}`,
        ]) {
            const env = mockEnv();
            const statuses = {};
            for (let i = 0; i < 60; i++) {
                const res = await worker.fetch(get(path(i), `8.8.8.${i + 1}`), env);
                statuses[res.status] = (statuses[res.status] || 0) + 1;
            }
            expect(fetchCalls).toEqual([]);
            expect(statuses[200] || 0).toBe(0);
            expect((statuses[404] || 0) + (statuses[400] || 0)).toBe(60);
            fetchCalls.length = 0;
        }
    });

    it('returns 429 with Retry-After on both routes and spends no feed budget', async () => {
        const env = mockEnv();
        await seedRoster(env, 'ATP', [
            { id: SINNER, name: 'Sinner', rank: 1 },
            { id: ALCARAZ, name: 'Alcaraz', rank: 2 },
        ]);
        for (const [bucket, path] of [
            ['h2h', `/api/h2h?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}`],
            ['predict', `/api/predict?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}`],
        ]) {
            const ip = bucket === 'h2h' ? '203.0.113.10' : '203.0.113.11';
            await caches.default.put(rateLimitCacheUrl(bucket, ip), new Response(
                JSON.stringify({ count: RL_PER_MINUTE.max, windowStart: Date.now() }),
                { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60' } },
            ));
            const res = await worker.fetch(get(path, ip), env);
            expect(res.status).toBe(429);
            expect(res.headers.get('Retry-After')).toMatch(/^\d+$/);
            expect(await res.json()).toEqual({
                ok: false,
                error: expect.stringMatching(/too many requests/i),
            });
        }
        expect(fetchCalls).toEqual([]);
    });

    it('returns 400 for invalid ids, tour, surface, and round without writing cache keys', async () => {
        const env = mockEnv();
        const bad = [
            '/api/h2h?tour=ATP&playerKeyA=abc&playerKeyB=68074',
            '/api/h2h?tour=ATP&playerKeyA=s103819&playerKeyB=68074',
            '/api/h2h?tour=ITF&playerKeyA=47275&playerKeyB=68074',
            '/api/h2h?tour=ATP&playerKeyA=47275&playerKeyB=47275',
            '/api/predict?tour=ATP&playerKeyA=47275&playerKeyB=68074&surface=carpet',
            '/api/predict?tour=ATP&playerKeyA=47275&playerKeyB=68074&round=not-a-round',
            '/api/predict?tour=WTA&playerKeyA=&playerKeyB=434762',
        ];
        for (const path of bad) {
            const res = await worker.fetch(get(path), env);
            expect(res.status, path).toBe(400);
            const body = await res.json();
            expect(body.ok).toBe(false);
        }
        expect(fetchCalls).toEqual([]);
        expect([...env.TENNIS_CACHE._store.keys()].filter(k => k.includes('h2h-v13') || k.includes('predict-v3'))).toEqual([]);
    });

    it('returns 404 for unknown digit ids on both tours and both routes', async () => {
        const env = mockEnv();
        await seedRoster(env, 'ATP', [
            { id: SINNER, name: 'Sinner', rank: 1 },
            { id: ALCARAZ, name: 'Alcaraz', rank: 2 },
        ]);
        await seedRoster(env, 'WTA', [
            { id: SWIATEK, name: 'Swiatek', rank: 1 },
            { id: SABALENKA, name: 'Sabalenka', rank: 2 },
        ]);
        for (const path of [
            `/api/h2h?tour=ATP&playerKeyA=${SINNER}&playerKeyB=999001`,
            `/api/predict?tour=ATP&playerKeyA=${SINNER}&playerKeyB=999001`,
            `/api/h2h?tour=WTA&playerKeyA=${SWIATEK}&playerKeyB=999002`,
            `/api/predict?tour=WTA&playerKeyA=${SWIATEK}&playerKeyB=999002`,
        ]) {
            const res = await worker.fetch(get(path), env);
            const text = await res.text();
            expect(res.status, path).toBe(404);
            expect(text).not.toContain('999001');
            expect(text).not.toContain('999002');
        }
        expect(fetchCalls).toEqual([]);
    });

    it('serves cached and stored H2H hits for ATP and WTA without upstream calls', async () => {
        const env = mockEnv();
        await seedRoster(env, 'ATP', [
            { id: SINNER, name: 'Sinner', rank: 1 },
            { id: ALCARAZ, name: 'Alcaraz', rank: 2 },
        ]);
        await seedRoster(env, 'WTA', [
            { id: SWIATEK, name: 'Swiatek', rank: 1 },
            { id: SABALENKA, name: 'Sabalenka', rank: 2 },
        ]);

        await cache.setEdge(300, {
            h2hMatches: [{ matchKey: 'cached-1', player1Key: SINNER, player2Key: ALCARAZ, winner: 'First Player', surface: 'hard' }],
            surfaceSplits: { all: { p1wins: 1, p2wins: 0 } },
        }, H2H_CACHE_VERSION, 'ATP', SINNER, ALCARAZ);

        const cached = await worker.fetch(get(`/api/h2h?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}`), env);
        expect(cached.status).toBe(200);
        expect((await cached.json()).data.h2hMatches).toHaveLength(1);

        await writeMatchLog(env, 'WTA', SWIATEK, [
            meeting({ matchKey: 'wta-1', date: '2024-01-01', won: true, opponentKey: SABALENKA, opponentName: 'Sabalenka' }),
        ]);
        const stored = await worker.fetch(get(`/api/h2h?tour=WTA&playerKeyA=${SWIATEK}&playerKeyB=${SABALENKA}`), env);
        expect(stored.status).toBe(200);
        const storedBody = await stored.json();
        expect(storedBody.data.h2hMatches).toHaveLength(1);
        expect(storedBody.data.surfaceSplits.all).toEqual({ p1wins: 1, p2wins: 0 });
        expect(storedBody.data.noData).toBe(false);
        expect(fetchCalls).toEqual([]);
    });

    it('returns an explicit no-data state when known players have no stored answer', async () => {
        const env = mockEnv();
        await seedRoster(env, 'ATP', [
            { id: SINNER, name: 'Sinner', rank: 1 },
            { id: ALCARAZ, name: 'Alcaraz', rank: 2 },
        ]);
        await seedRoster(env, 'WTA', [
            { id: SWIATEK, name: 'Swiatek', rank: 1 },
            { id: SABALENKA, name: 'Sabalenka', rank: 2 },
        ]);

        const h2h = await worker.fetch(get(`/api/h2h?tour=WTA&playerKeyA=${SWIATEK}&playerKeyB=${SABALENKA}`), env);
        expect(h2h.status).toBe(200);
        const h2hBody = await h2h.json();
        expect(h2hBody.data.h2hMatches).toEqual([]);
        expect(h2hBody.data.surfaceSplits.all).toEqual({ p1wins: 0, p2wins: 0 });
        expect(h2hBody.data.noData).toBe(true);

        // Ranked players still have a stored rank signal, so predict can answer.
        const ranked = await worker.fetch(get(`/api/predict?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}&surface=hard&round=R32`), env);
        expect(ranked.status).toBe(200);
        const rankedBody = await ranked.json();
        expect(typeof rankedBody.data.probA).toBe('number');
        expect(rankedBody.data.probA + rankedBody.data.probB).toBeCloseTo(1);
        expect(rankedBody.data.modelVersion).toBe('v0.1.1');
        expect(rankedBody.data.noData).toBe(false);

        // Known only through a match log, with no rank, stats, or meetings.
        await writeMatchLog(env, 'ATP', '111', []);
        await writeMatchLog(env, 'ATP', '222', []);
        const blank = await worker.fetch(get('/api/predict?tour=ATP&playerKeyA=111&playerKeyB=222'), env);
        expect(blank.status).toBe(200);
        const blankBody = await blank.json();
        expect(blankBody.data).toMatchObject({
            probA: null,
            probB: null,
            confidence: 'low',
            drivers: [],
            modelVersion: 'v0.1.1',
            partial: true,
            noData: true,
        });
        expect(fetchCalls).toEqual([]);
    });

    it('serves a stored prediction from rank and cached past matches on both tours', async () => {
        const env = mockEnv();
        await seedRoster(env, 'ATP', [
            { id: SINNER, name: 'Sinner', rank: 1 },
            { id: ALCARAZ, name: 'Alcaraz', rank: 2 },
        ]);
        await seedRoster(env, 'WTA', [
            { id: SWIATEK, name: 'Swiatek', rank: 1 },
            { id: SABALENKA, name: 'Sabalenka', rank: 2 },
        ]);
        const year = new Date().getFullYear();
        await cache.set(env, 300, [
            { date: `${year}-06-01`, match_winner: Number(SINNER), tournamentId: 1, tournament: { court: { name: 'Hard' } } },
        ], 'player-past-matches-200', 'ATP', SINNER);
        await cache.set(env, 300, [
            { date: `${year}-06-01`, match_winner: 1, tournamentId: 1, tournament: { court: { name: 'Hard' } } },
        ], 'player-past-matches-200', 'ATP', ALCARAZ);

        const first = await worker.fetch(get(`/api/predict?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}&surface=hard&round=Quarter-finals`), env);
        expect(first.status).toBe(200);
        const firstBody = await first.json();
        expect(firstBody.data.probA).toBeGreaterThan(0.5);
        expect(firstBody.data.drivers.length).toBeGreaterThan(0);

        const again = await worker.fetch(get(`/api/predict?tour=ATP&playerKeyA=${ALCARAZ}&playerKeyB=${SINNER}&surface=hard&round=Quarter-finals`), env);
        expect(again.status).toBe(200);
        const flipped = await again.json();
        expect(flipped.data.probA).toBeCloseTo(firstBody.data.probB);
        expect(flipped.data.probB).toBeCloseTo(firstBody.data.probA);

        const wta = await worker.fetch(get(`/api/predict?tour=WTA&playerKeyA=${SWIATEK}&playerKeyB=${SABALENKA}&surface=clay&round=Final`), env);
        expect(wta.status).toBe(200);
        expect(typeof (await wta.json()).data.probA).toBe('number');
        expect(fetchCalls).toEqual([]);
    });

    it('does not count an unknown stored-match surface as hard, clay, or grass', async () => {
        const env = mockEnv();
        await seedRoster(env, 'ATP', [
            { id: SINNER, name: 'Sinner', rank: 1 },
            { id: ALCARAZ, name: 'Alcaraz', rank: 2 },
        ]);
        await cache.set(env, 300, [
            {
                id: 91,
                date: '2026-06-01',
                match_winner: Number(SINNER),
                player1Id: Number(SINNER),
                player2Id: Number(ALCARAZ),
                result: '6-4 6-4',
                tournament: { id: 9, name: 'Unknown Court Open', court: { name: 'Carpet' } },
            },
            {
                id: 92,
                date: '2026-06-08',
                match_winner: Number(ALCARAZ),
                player1Id: Number(SINNER),
                player2Id: Number(ALCARAZ),
                result: '6-3 6-3',
                tournament: { id: 10, name: 'Clay Open', court: { name: 'Clay' } },
            },
        ], 'player-past-matches-200', 'ATP', SINNER);

        const res = await worker.fetch(get(`/api/h2h?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}`), env);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.h2hMatches).toHaveLength(2);
        expect(body.data.surfaceSplits.all).toEqual({ p1wins: 1, p2wins: 1 });
        expect(body.data.surfaceSplits.hard).toBeUndefined();
        expect(body.data.surfaceSplits.clay).toEqual({ p1wins: 0, p2wins: 1 });
        expect(body.data.surfaceSplits.grass).toBeUndefined();
        expect(fetchCalls).toEqual([]);
    });

    it('treats missing stats as unknown and does not report high confidence', async () => {
        const env = mockEnv();
        await seedRoster(env, 'ATP', [
            { id: SINNER, name: 'Sinner', rank: 10 },
            { id: ALCARAZ, name: 'Alcaraz', rank: 10 },
        ]);
        const year = new Date().getFullYear();
        await cache.set(env, 300, [
            { date: `${year}-06-01`, match_winner: Number(SINNER), tournamentId: 1, tournament: { court: { name: 'Hard' } } },
            { date: `${year}-06-02`, match_winner: Number(SINNER), tournamentId: 1, tournament: { court: { name: 'Hard' } } },
            { date: `${year}-06-03`, match_winner: 1, tournamentId: 1, tournament: { court: { name: 'Hard' } } },
            { date: `${year}-06-04`, match_winner: 1, tournamentId: 1, tournament: { court: { name: 'Hard' } } },
            { date: `${year}-06-05`, match_winner: Number(SINNER), tournamentId: 1, tournament: { court: { name: 'Hard' } } },
        ], 'player-past-matches-200', 'ATP', SINNER);
        await writeMatchLog(env, 'ATP', SINNER, [
            meeting({ matchKey: 'm1', date: '2024-01-01', won: true, opponentKey: ALCARAZ, opponentName: 'Alcaraz' }),
            meeting({ matchKey: 'm2', date: '2024-02-01', won: true, opponentKey: ALCARAZ, opponentName: 'Alcaraz' }),
            meeting({ matchKey: 'm3', date: '2024-03-01', won: false, opponentKey: ALCARAZ, opponentName: 'Alcaraz' }),
        ]);

        const res = await worker.fetch(get(`/api/predict?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}&surface=hard`), env);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.confidence).not.toBe('high');
        expect(body.data.partial).toBe(true);
        expect(body.data.probA).toBeGreaterThan(0.5);
        expect(body.data.probA).toBeLessThan(0.7);
        expect(fetchCalls).toEqual([]);
    });

    it('still spends zero upstream calls when the per-IP limiter is bypassed by rotating IPs', async () => {
        const env = mockEnv();
        await seedRoster(env, 'ATP', [
            { id: SINNER, name: 'Sinner', rank: 1 },
            { id: ALCARAZ, name: 'Alcaraz', rank: 2 },
        ]);
        const jobs = [];
        for (let i = 0; i < 20; i++) {
            jobs.push(worker.fetch(get(`/api/h2h?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}`, `198.51.100.${i + 1}`), env));
            jobs.push(worker.fetch(get(`/api/predict?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}`, `198.51.100.${i + 1}`), env));
        }
        const results = await Promise.all(jobs);
        expect(results.every(res => res.status === 200)).toBe(true);
        expect(fetchCalls).toEqual([]);
    });

    it('makes zero KV writes and zero feed calls for many real pairs, surfaces, and rounds', async () => {
        const env = mockEnv();
        const atp = Array.from({ length: 12 }, (_, i) => ({
            id: String(47000 + i),
            name: `ATP ${i + 1}`,
            rank: i + 1,
        }));
        const wta = Array.from({ length: 8 }, (_, i) => ({
            id: String(430000 + i),
            name: `WTA ${i + 1}`,
            rank: i + 1,
        }));
        await seedRoster(env, 'ATP', atp);
        await seedRoster(env, 'WTA', wta);
        const writesAfterSeed = env.TENNIS_CACHE._puts.length;

        const surfaces = ['hard', 'clay', 'grass', ''];
        const rounds = [
            'Final', 'Semi-finals', 'Semifinal', 'Quarter-finals', 'Quarterfinal',
            'Round of 16', 'Round of 32', 'Round of 64', 'Round of 128', 'Round Robin',
            'Bronze Play-off', 'Bronze Medal', 'Pre-Qualifying', 'Q1', 'Q2', 'Q3',
            'R1', 'R2', 'R3', 'R4',
        ];

        let n = 0;
        for (let i = 0; i < atp.length; i++) {
            for (let j = i + 1; j < atp.length; j++) {
                const h2h = await worker.fetch(get(
                    `/api/h2h?tour=ATP&playerKeyA=${atp[i].id}&playerKeyB=${atp[j].id}`,
                    `198.51.100.${(n % 200) + 1}`,
                ), env);
                expect(h2h.status).toBe(200);
                n++;
            }
        }
        for (let i = 0; i < wta.length; i++) {
            for (let j = i + 1; j < wta.length; j++) {
                const h2h = await worker.fetch(get(
                    `/api/h2h?tour=WTA&playerKeyA=${wta[i].id}&playerKeyB=${wta[j].id}`,
                    `203.0.113.${(n % 200) + 1}`,
                ), env);
                expect(h2h.status).toBe(200);
                n++;
            }
        }

        for (const surface of surfaces) {
            for (const round of rounds) {
                const surfaceQ = surface ? `&surface=${surface}` : '';
                const predict = await worker.fetch(get(
                    `/api/predict?tour=ATP&playerKeyA=${atp[0].id}&playerKeyB=${atp[1].id}${surfaceQ}&round=${encodeURIComponent(round)}`,
                    `192.0.2.${(n % 200) + 1}`,
                ), env);
                expect(predict.status).toBe(200);
                n++;
            }
        }
        for (let i = 0; i < wta.length - 1; i++) {
            const predict = await worker.fetch(get(
                `/api/predict?tour=WTA&playerKeyA=${wta[i].id}&playerKeyB=${wta[i + 1].id}&surface=clay&round=Final`,
                `192.0.2.${(n % 200) + 1}`,
            ), env);
            expect(predict.status).toBe(200);
            n++;
        }

        expect(env.TENNIS_CACHE._puts.length).toBe(writesAfterSeed);
        expect([...env.TENNIS_CACHE._store.keys()].filter(k => k.includes('h2h-v13') || k.includes('predict-v3'))).toEqual([]);
        expect(fetchCalls).toEqual([]);

        await writeMatchLog(env, 'ATP', atp[0].id, [
            meeting({ matchKey: 'edge-1', date: '2024-01-01', won: true, opponentKey: atp[1].id, opponentName: atp[1].name }),
        ]);
        const writesAfterLog = env.TENNIS_CACHE._puts.length;
        const pairPath = `/api/h2h?tour=ATP&playerKeyA=${atp[0].id}&playerKeyB=${atp[1].id}`;
        const first = await worker.fetch(get(pairPath, '192.0.2.10'), env);
        const firstBody = await first.json();
        expect(firstBody.data.h2hMatches).toHaveLength(1);
        const edgeH2H = [...caches.default._store.entries()].find(([url]) => String(url).includes(`h2h-v13:ATP:${atp[0].id}:${atp[1].id}`));
        expect(edgeH2H?.[1].headers['cache-control']).toBe(`public, max-age=${48 * 60 * 60}`);

        await writeMatchLog(env, 'ATP', atp[0].id, [
            meeting({ matchKey: 'edge-1', date: '2024-01-01', won: true, opponentKey: atp[1].id, opponentName: atp[1].name }),
            meeting({ matchKey: 'edge-2', date: '2024-02-01', won: false, opponentKey: atp[1].id, opponentName: atp[1].name }),
        ]);
        const writesAfterRewrite = env.TENNIS_CACHE._puts.length;
        const again = await worker.fetch(get(pairPath, '192.0.2.11'), env);
        expect(again.status).toBe(200);
        expect((await again.json()).data).toEqual(firstBody.data);
        expect(env.TENNIS_CACHE._puts.length).toBe(writesAfterRewrite);

        const predictPath = `/api/predict?tour=ATP&playerKeyA=${atp[0].id}&playerKeyB=${atp[1].id}&surface=hard&round=Final`;
        const predicted = await worker.fetch(get(predictPath, '192.0.2.12'), env);
        const predictedBody = await predicted.json();
        const edgePredict = [...caches.default._store.entries()].find(([url]) => String(url).includes('predict-v3:v0.1.1:'));
        expect(edgePredict?.[1].headers['cache-control']).toBe(`public, max-age=${6 * 60 * 60}`);
        await seedRoster(env, 'ATP', atp.map((player, i) => ({ ...player, rank: atp.length - i })));
        const writesAfterRankFlip = env.TENNIS_CACHE._puts.length;
        const predictedAgain = await worker.fetch(get(predictPath, '192.0.2.13'), env);
        expect(predictedAgain.status).toBe(200);
        expect((await predictedAgain.json()).data).toEqual(predictedBody.data);
        expect(env.TENNIS_CACHE._puts.length).toBe(writesAfterRankFlip);
        expect(writesAfterLog).toBeGreaterThan(writesAfterSeed);
        expect(fetchCalls).toEqual([]);
    });

    it('keeps rate-limit counters on the Cache API and writes nothing to KV', async () => {
        const env = mockEnv();
        await seedRoster(env, 'ATP', [
            { id: SINNER, name: 'Sinner', rank: 1 },
            { id: ALCARAZ, name: 'Alcaraz', rank: 2 },
        ]);
        const writesAfterSeed = env.TENNIS_CACHE._puts.length;
        for (const [bucket, path] of [
            ['h2h', `/api/h2h?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}`],
            ['predict', `/api/predict?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}`],
        ]) {
            const ip = bucket === 'h2h' ? '203.0.113.30' : '203.0.113.31';
            const ok = await worker.fetch(get(path, ip), env);
            expect(ok.status).toBe(200);
            const counter = caches.default._store.get(rateLimitCacheUrl(bucket, ip));
            expect(counter).toBeTruthy();
            await caches.default.put(rateLimitCacheUrl(bucket, ip), new Response(
                JSON.stringify({ count: RL_PER_MINUTE.max, windowStart: Date.now() }),
                { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60' } },
            ));
            const limited = await worker.fetch(get(path, ip), env);
            expect(limited.status).toBe(429);
            expect(limited.headers.get('Retry-After')).toMatch(/^\d+$/);
        }
        expect(env.TENNIS_CACHE._puts.length).toBe(writesAfterSeed);
        expect(fetchCalls).toEqual([]);
    });

    it('does not serve a cached prediction from the previous model version', async () => {
        const env = mockEnv();
        await seedRoster(env, 'ATP', [
            { id: SINNER, name: 'Sinner', rank: 1 },
            { id: ALCARAZ, name: 'Alcaraz', rank: 2 },
        ]);
        const [lo, hi] = [SINNER, ALCARAZ].sort();
        await cache.setEdge(6 * 60 * 60, {
            probA: 0.11,
            probB: 0.89,
            confidence: 'high',
            drivers: ['stale'],
            modelVersion: 'v0.1',
            partial: false,
            noData: false,
        }, 'predict-v3', 'ATP', lo, hi, 'hard', 'Round of 32');

        const res = await worker.fetch(get(`/api/predict?tour=ATP&playerKeyA=${SINNER}&playerKeyB=${ALCARAZ}&surface=hard&round=R32`), env);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.modelVersion).toBe('v0.1.1');
        expect(body.data.probA).not.toBe(0.11);
        expect(body.data.drivers).not.toEqual(['stale']);
        expect(fetchCalls).toEqual([]);
    });
});
