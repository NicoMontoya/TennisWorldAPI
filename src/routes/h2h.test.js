import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cache } from '../cache.js';
import { H2H_CACHE_VERSION, handleH2H } from './h2h.js';
import { handleImportMatches } from './adminBackfill.js';
import { writeMatchLog } from './playerMatches.js';

const playerPastMatches = vi.fn();
const calendar = vi.fn();

vi.mock('../apiClient.js', async (importOriginal) => {
    const orig = await importOriginal();
    return {
        ...orig,
        rapidAPI: {
            ...orig.rapidAPI,
            playerPastMatches: (...args) => playerPastMatches(...args),
            calendar: (...args) => calendar(...args),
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
                return new Response(entry);
            },
            async put(req, res) {
                store.set(typeof req === 'string' ? req : req.url, await res.clone().text());
            },
            async delete(req) {
                return store.delete(typeof req === 'string' ? req : req.url);
            },
        },
    };
}

async function seedStandings(env, tour, players) {
    await cache.set(env, 300, players, 'standings2', tour);
}

function mockEnv() {
    const store = new Map();
    return {
        ADMIN_SECRET: 'test-admin-secret',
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
                store.set(key, value);
            },
            async delete(key) {
                store.delete(key);
            },
            async list({ prefix, cursor, limit = 1000 } = {}) {
                const keys = [...store.keys()]
                    .filter(k => !prefix || k.startsWith(prefix))
                    .sort();
                const start = cursor ? Number(cursor) : 0;
                const slice = keys.slice(start, start + limit);
                const next = start + slice.length;
                return {
                    keys: slice.map(name => ({ name })),
                    list_complete: next >= keys.length,
                    cursor: next < keys.length ? String(next) : undefined,
                };
            },
            _store: store,
        },
    };
}

function h2hReq(a, b) {
    return new Request(`https://example.test/api/h2h?playerKeyA=${a}&playerKeyB=${b}&tour=ATP`);
}

function importReq(logs, { secret } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (secret) headers['x-admin-secret'] = secret;
    return new Request('https://example.test/api/admin/import-matches', {
        method: 'POST',
        headers,
        body: JSON.stringify({ tour: 'ATP', logs }),
    });
}

const ALCARAZ = '68074';
const SINNER  = '47275';

function meeting({ matchKey, date, won, opponentKey, opponentName = 'Opp' }) {
    return {
        matchKey, date, tournamentName: 'Test Open', surface: 'hard', round: 'F',
        opponentKey, opponentName, won, score: '6-4 6-4',
    };
}

describe('H2H cache version + ordered-pair import invalidate', () => {
    let env;
    beforeEach(() => {
        env = mockEnv();
        playerPastMatches.mockResolvedValue({ data: [] });
        calendar.mockResolvedValue({ data: [] });
        installCaches();
    });
    afterEach(() => {
        delete globalThis.caches;
        playerPastMatches.mockReset();
        calendar.mockReset();
    });

    it('uses h2h-v13 so earlier head-to-head entries miss after deploy', () => {
        expect(H2H_CACHE_VERSION).toBe('h2h-v13');
    });

    it('rejects import-matches without the admin secret', async () => {
        await expect(handleImportMatches(importReq({ [SINNER]: [] }), env))
            .rejects.toMatchObject({ status: 401 });
    });

    it('unions B\'s log when A\'s match log is empty', async () => {
        await seedStandings(env, 'ATP', [
            { playerKey: SINNER, name: 'Sinner', rank: 1 },
            { playerKey: ALCARAZ, name: 'Alcaraz', rank: 2 },
        ]);
        await writeMatchLog(env, 'ATP', ALCARAZ, [
            meeting({ matchKey: '1-1', date: '2022-01-01', won: true, opponentKey: SINNER, opponentName: 'Sinner' }),
            meeting({ matchKey: '1-2', date: '2023-01-01', won: false, opponentKey: SINNER, opponentName: 'Sinner' }),
        ]);

        const data = await handleH2H(h2hReq(SINNER, ALCARAZ), env);
        expect(data.h2hMatches).toHaveLength(2);
        expect(data.h2hMatches.map(m => m.matchKey).sort()).toEqual(['1-1', '1-2']);
        expect(data.surfaceSplits.all).toEqual({ p1wins: 1, p2wins: 1 });
        expect(data.h2hMatches.find(m => m.matchKey === '1-1').winner).toBe('Second Player');
        expect(data.h2hMatches.find(m => m.matchKey === '1-2').winner).toBe('First Player');
        expect(playerPastMatches).not.toHaveBeenCalled();
        expect(calendar).not.toHaveBeenCalled();
    });

    it('invalidates A→opponents H2H cache after a successful match-log import', async () => {
        await cache.set(env, 300, { h2hMatches: Array(10).fill({}) }, H2H_CACHE_VERSION, 'ATP', SINNER, ALCARAZ);
        await cache.set(env, 300, { h2hMatches: Array(17).fill({}) }, H2H_CACHE_VERSION, 'ATP', ALCARAZ, SINNER);

        const imported = await handleImportMatches(importReq({
            [SINNER]: [
                meeting({ matchKey: '1-1', date: '2022-01-01', won: false, opponentKey: ALCARAZ, opponentName: 'Alcaraz' }),
            ],
        }, { secret: env.ADMIN_SECRET }), env);

        expect(imported).toMatchObject({ ok: true, written: 1, errors: 0 });
        expect(await cache.get(env, H2H_CACHE_VERSION, 'ATP', SINNER, ALCARAZ)).toBeNull();
        expect((await cache.get(env, H2H_CACHE_VERSION, 'ATP', ALCARAZ, SINNER)).data.h2hMatches).toHaveLength(17);
    });

    it('counts a log row and a feed row once and leaves a walkover out of the split', async () => {
        await seedStandings(env, 'ATP', [
            { playerKey: SINNER, name: 'Sinner', rank: 1 },
            { playerKey: ALCARAZ, name: 'Alcaraz', rank: 2 },
        ]);
        await writeMatchLog(env, 'ATP', SINNER, [
            {
                matchKey: '2026-0410-373',
                date: '2026-04-05',
                tournamentName: 'Monte Carlo Masters',
                surface: 'clay',
                round: 'F',
                opponentKey: ALCARAZ,
                opponentName: 'Alcaraz',
                won: true,
                score: '7-6(5) 6-3',
            },
            {
                matchKey: 'wo-1',
                date: '2014-11-09',
                tournamentName: 'Tour Finals',
                surface: 'hard',
                round: 'RR',
                opponentKey: ALCARAZ,
                opponentName: 'Alcaraz',
                won: true,
                score: 'W/O',
            },
        ]);
        await cache.set(env, 300, [{
            id: 991,
            date: '2026-04-12',
            player1Id: 47275,
            player2Id: 68074,
            match_winner: 47275,
            result: '7-6 6-3',
            tournamentId: 410,
            roundId: 12,
        }], 'player-past-matches-200', 'ATP', SINNER);
        await cache.set(env, 300, {
            410: { name: 'Monte Carlo Masters', court: { name: 'Clay' } },
        }, 'tournament-map-v6', 'ATP');

        const data = await handleH2H(h2hReq(SINNER, ALCARAZ), env);
        expect(data.h2hMatches).toHaveLength(2);
        expect(data.h2hMatches.filter(match => match.matchKey === '2026-0410-373')).toHaveLength(1);
        expect(data.surfaceSplits.all).toEqual({ p1wins: 1, p2wins: 0 });
        expect(data.h2hMatches.some(match => match.walkover === true)).toBe(true);
    });
});
