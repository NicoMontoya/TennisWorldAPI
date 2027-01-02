import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryD1 } from './d1Memory.js';
import { rememberDraw } from './d1Store.js';
import { cache } from './cache.js';
import { decideGrade } from './picksGrade.js';
import { readFixtureBoard } from './routes/fixtures.js';

const NOW = new Date('2027-01-02T12:00:00.000Z');

function mockEnv() {
    const store = new Map();
    return {
        CORS_ORIGIN: '*',
        D1_DAILY_WRITE_BUDGET: '20000',
        DB: createMemoryD1(),
        TENNIS_CACHE: {
            async get(k, t) {
                const r = store.get(k);
                if (r === undefined) return null;
                if (t === 'json' || t?.type === 'json') {
                    try { return JSON.parse(r); } catch { return r; }
                }
                return r;
            },
            async put(k, v) { store.set(k, String(v)); },
            async delete(k) { store.delete(k); },
        },
    };
}

const STATES = {
    none: null,
    notStarted: { status: 'Not Started', winner: '', setScores: [] },
    live: { status: 'Live', winner: '', setScores: ['6-4', '2-1'] },
    finP1: { status: 'Finished', winner: 'player1', setScores: ['6-4', '6-3'] },
    finP2: { status: 'Finished', winner: 'player2', setScores: ['4-6', '3-6'] },
    retP1: { status: 'Retired', winner: 'player1', setScores: ['6-4', '2-0'], finalResult: '6-4 2-0 ret.' },
    walkover: { status: 'Walkover', winner: 'player1', setScores: [], finalResult: 'W/O' },
    cancelled: { status: 'Cancelled', winner: '', setScores: [] },
};

function draw(state) {
    return {
        tournamentKey: '22340',
        name: 'United Cup',
        rounds: [{
            round: 'Round Robin',
            roundId: 8,
            matches: [{ matchKey: '9001', player1Key: '11', player2Key: '22', tournamentKey: '22340', ...state }],
        }],
    };
}

const schedule = {
    matchKey: '9001',
    tournamentKey: '22340',
    tournamentName: 'United Cup - Australia',
    date: '2027-01-01',
    startsAtUtc: '2027-01-01T02:00:00.000Z',
    status: 'Not Started',
    round: 'Round Robin',
    roundId: 8,
    eventType: 'ATP Singles',
    tier: 'tour',
    player1Key: '11',
    player1Name: 'Ada',
    player2Key: '22',
    player2Name: 'Bea',
    winner: '',
    setScores: [],
    finalResult: '',
};

const pick = { picked_player_key: '11', player1_key: '11', player2_key: '22', result: 'pending', void_reason: '' };

const CACHE_AT = '2027-01-02T03:00:00.000Z';
const D1_OLDER = '2027-01-02T02:00:00.000Z';
const D1_NEWER = '2027-01-02T04:00:00.000Z';

async function grade(c, d, d1At = D1_OLDER) {
    const env = mockEnv();
    globalThis.caches = { default: { async match() {}, async put() {}, async delete() { return true; } } };
    if (STATES[c]) await cache.set(env, 3600, [{ matchKey: '9001', player1Key: '11', player2Key: '22', tournamentKey: '22340', ...STATES[c] }], 'livescore3', 'ATP', 'all', 'last', { fetchedAt: CACHE_AT });
    if (STATES[d]) await rememberDraw(env, 'ATP', '22340', draw(STATES[d]), d1At);
    const board = await readFixtureBoard(env, { tour: 'ATP', tournamentKey: '22340' }, [{ ...schedule }], NOW);
    const g = decideGrade(board.rows[0], pick, NOW.getTime());
    return `${g.result}${g.voidReason ? '/' + g.voidReason : ''}`;
}

const terminal = g => !g.startsWith('pending');
const OPEN = new Set(['none', 'notStarted', 'live']);
const D1_FINAL = new Set(['finP1', 'finP2', 'retP1', 'cancelled']);

async function runGrid(d1At, newer) {
    const lines = [];
    let changed = 0, conflicts = 0, filled = 0;
    for (const c of Object.keys(STATES)) {
        for (const d of Object.keys(STATES)) {
            const gc = await grade(c, 'none', d1At); const gd = await grade('none', d, d1At); const both = await grade(c, d, d1At);
            const today = c === 'none' ? gd : gc;
            const expected = newer && OPEN.has(c) && D1_FINAL.has(d) ? gd : today;
            let tag = 'ok';
            if (both !== expected) { tag = terminal(gc) && terminal(gd) ? 'CONFLICT' : 'CHANGED'; if (tag === 'CHANGED') changed++; else conflicts++; }
            else if (!terminal(gc) && terminal(both)) filled++;
            lines.push(`${tag.padEnd(8)} cache=${c.padEnd(10)} d1=${d.padEnd(10)} cacheOnly=${gc.padEnd(16)} d1Only=${gd.padEnd(16)} both=${both}`);
        }
    }
    process.stderr.write(lines.join('\n') + `\nSUMMARY grid=livescore d1=${newer ? 'newer' : 'olderOrEqual'} combos=${lines.length} changed=${changed} conflicts=${conflicts} filledByD1=${filled}\n`);
    expect(changed).toBe(0);
    expect(conflicts).toBe(0);
    expect(lines).toHaveLength(64);
}

describe('livescore cache vs D1 grid', () => {
    afterEach(() => { delete globalThis.caches; });
    it('grid d1 older or equal', async () => { await runGrid(D1_OLDER, false); await runGrid(CACHE_AT, false); });
    it('grid d1 newer', async () => { await runGrid(D1_NEWER, true); });
    it('a newer finished draw replaces a live cached row', async () => {
        expect(await grade('live', 'finP1', D1_NEWER)).toBe('correct');
    });
});
