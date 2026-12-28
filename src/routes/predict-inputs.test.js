import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cache } from '../cache.js';
import { sameMeeting } from '../matchupStats.js';
import { readStoredH2H } from './h2h.js';
import { handlePredict } from './predict.js';
import { writeMatchLog } from './playerMatches.js';

const A = '38911';
const B = '73956';
const PLAYERS = {
    ATP: [[A, 'Ugo Humbert', 38], [B, 'Matteo Arnaldi', 37]],
    WTA: [[A, 'Kaja Juvan', 462], [B, 'Ranah Akua Stoiber', 867]],
};
const IMPORTED = {
    match_key: '2025-x-1', player_lo: A, player_hi: B, winner_id: A, match_date: '2025-02-01',
    event: 'Test', surface: 'hard', round: 'R32', score: '6-3 6-4', has_stats: 0, level: 'tour',
};

function installEdge() {
    const store = new Map();
    const url = req => (typeof req === 'string' ? req : req.url);
    globalThis.caches = {
        default: {
            async match(req) { return store.get(url(req))?.clone(); },
            async put(req, res) { store.set(url(req), res.clone()); },
            async delete(req) { return store.delete(url(req)); },
        },
    };
}

async function makeEnv(matchupRows = []) {
    const kv = new Map();
    const env = {
        TENNIS_CACHE: {
            async get(key, type) {
                const raw = kv.get(key);
                if (raw === undefined) return null;
                return type === 'json' || type?.type === 'json' ? JSON.parse(raw) : raw;
            },
            async put(key, value) { kv.set(key, value); },
        },
        DB: {
            prepare: sql => {
                const results = /matchup_matches/.test(sql) ? matchupRows : [];
                const stmt = {
                    bind: () => stmt, all: async () => ({ results }), first: async () => null, run: async () => ({}),
                };
                return stmt;
            },
        },
    };
    for (const tour of ['ATP', 'WTA']) {
        const rows = PLAYERS[tour].map(([playerKey, name, rank]) => ({ playerKey, name, rank }));
        await cache.set(env, 300, rows, 'standings2', tour);
    }
    return env;
}

const ask = (env, tour) => handlePredict(new Request(
    `https://x/api/predict?tour=${tour}&playerKeyA=${A}&playerKeyB=${B}&surface=hard`,
), env);

const past = (id, won, result) => ({
    id, date: '2026-06-01', player1Id: Number(A), player2Id: 900 + id,
    match_winner: won ? Number(A) : 900 + id, result, tournament: { court: { name: 'Hard' } },
});

describe('prediction inputs', () => {
    beforeEach(() => {
        installEdge();
        vi.stubGlobal('fetch', async (url) => { throw new Error(`feed call: ${url}`); });
    });

    it.each([['ATP', 'WTA'], ['WTA', 'ATP']])('keeps tours apart when %s is asked first', async (first, second) => {
        const env = await makeEnv();
        const alone = {
            ATP: await ask(await makeEnv(), 'ATP'),
            WTA: await ask(await makeEnv(), 'WTA'),
        };
        installEdge();
        const one = await ask(env, first);
        const two = await ask(env, second);
        expect(one.probA).toBe(alone[first].probA);
        expect(two.probA).toBe(alone[second].probA);
        expect(one.modelVersion).toBe('v0.1.1');
        expect(two.modelVersion).toBe('v0.1.1');
        const byTour = { [first]: one, [second]: two };
        expect(byTour.WTA.probA).toBeCloseTo(0.6751, 3);
        expect(byTour.ATP.probA).toBeCloseTo(0.4920, 3);
        expect(alone.ATP.probA).toBeCloseTo(0.4920, 3);
        expect(alone.WTA.probA).toBeCloseTo(0.6751, 3);
    });

    it.each([['ATP', 'WTA'], ['WTA', 'ATP']])('ignores an imported %s row for a %s pair', async (rowTour, tour) => {
        const env = await makeEnv([{ ...IMPORTED, tour: rowTour }]);
        expect((await readStoredH2H(env, tour, A, B)).surfaceSplits.all).toEqual({ p1wins: 0, p2wins: 0 });
        expect((await readStoredH2H(env, rowTour, A, B)).surfaceSplits.all).toEqual({ p1wins: 1, p2wins: 0 });
    });

    it('leaves walkovers out of surface form and the record, and still counts retirements', async () => {
        const base = [past(1, true, '6-3 6-3'), past(2, false, '6-3 6-3')];
        const run = async (extra) => {
            installEdge();
            const env = await makeEnv();
            await cache.set(env, 300, [...base, ...extra], 'player-past-matches-200', 'ATP', A);
            await cache.set(env, 300, [past(3, true, '6-3 6-3'), past(4, false, '6-3 6-3')]
                .map(m => ({ ...m, match_winner: m.match_winner === Number(A) ? Number(B) : m.match_winner })),
            'player-past-matches-200', 'ATP', B);
            return (await ask(env, 'ATP')).probA;
        };
        const plain = await run([]);
        expect(await run([past(5, true, 'W/O')])).toBe(plain);
        expect(await run([past(5, true, '6-3 2-0 RET')])).toBeGreaterThan(plain);

        installEdge();
        const env = await makeEnv();
        await writeMatchLog(env, 'ATP', A, [
            {
                matchKey: 'ret-1', date: '2024-05-01', tournamentName: 'Madrid',
                surface: 'clay', round: 'QF', opponentKey: B, opponentName: '', won: true, score: '6-3 2-0 RET',
            },
            {
                matchKey: 'wo-1', date: '2024-06-01', tournamentName: 'Rome',
                surface: 'clay', round: 'R16', opponentKey: B, opponentName: '', won: true, score: 'W/O',
            },
        ]);
        const h2h = await readStoredH2H(env, 'ATP', A, B);
        expect(h2h.h2hMatches).toHaveLength(2);
        expect(h2h.h2hMatches.some(match => match.walkover === true || /w\s*\/\s*o/i.test(match.finalResult))).toBe(true);
        expect(h2h.surfaceSplits.all).toEqual({ p1wins: 1, p2wins: 0 });
        expect(h2h.surfaceSplits.clay).toEqual({ p1wins: 1, p2wins: 0 });
    });

    it('keeps meetings at different events when the round and score repeat', async () => {
        const env = await makeEnv();
        const row = (matchKey, date, tournamentName, score) => ({
            matchKey, date, tournamentName, surface: 'hard', round: 'R32',
            opponentKey: B, opponentName: '', won: true, score,
        });
        await writeMatchLog(env, 'ATP', A, [
            row('2006-404-76', '2006-03-06', 'Indian Wells Masters', '6-3 6-4'),
            row('2006-403-69', '2006-03-20', 'Miami Masters', '6-3 6-4'),
            row('w', '2012-05-14', 'Rome', 'W/O'),
            row('p', '2012-05-28', 'Roland Garros', '6-2 7-6(4)'),
        ]);
        const data = await readStoredH2H(env, 'ATP', A, B);
        expect(data.h2hMatches).toHaveLength(4);
        expect(data.surfaceSplits.all).toEqual({ p1wins: 3, p2wins: 0 });
    });

    it('still merges a log row with the feed row for the same final', () => {
        const base = { winnerId: A, round: 'F', score: '6-3 6-4' };
        expect(sameMeeting(
            { ...base, date: '2026-05-24', event: 'Roland Garros', dateKind: 'eventStart' },
            { ...base, date: '2026-06-07', event: 'French Open' },
        )).toBe(true);
    });

    it('does not let one ATP imported row change the WTA answer', async () => {
        const empty = await makeEnv();
        const wtaAlone = await readStoredH2H(empty, 'WTA', A, B);
        const withAtp = await makeEnv([{ ...IMPORTED, tour: 'ATP' }]);
        const wtaAfter = await readStoredH2H(withAtp, 'WTA', A, B);
        expect(wtaAfter.surfaceSplits.all).toEqual(wtaAlone.surfaceSplits.all);
        expect(wtaAfter.h2hMatches).toHaveLength(wtaAlone.h2hMatches.length);
        const atp = await readStoredH2H(withAtp, 'ATP', A, B);
        expect(atp.surfaceSplits.all).toEqual({ p1wins: 1, p2wins: 0 });
    });
});
