import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createSqliteD1 } from '../d1Sqlite.js';
import { rememberFixtures } from '../d1Store.js';
import { resetFixtureStatusMemoryForTests, refreshFixturesSchedule } from './fixtures.js';
import { setPicksNowForTests } from '../picksClock.js';
import { SCHEDULE_MAX_AGE_MS } from '../pickMatches.js';
import { positionState } from '../picksPositions.js';

const ORIGIN = 'https://example.test';
const SECRET = 'test-admin-secret';
const START = Date.parse('2026-11-18T18:00:00.000Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function mockEnv() {
    const store = new Map();
    return {
        CORS_ORIGIN: ORIGIN,
        ADMIN_SECRET: SECRET,
        RAPIDAPI_KEY: 'test-rapid-key',
        RAPIDAPI_HARD_STOP: 'off',
        DB: createSqliteD1(),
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

function installMockCaches() {
    const store = new Map();
    globalThis.caches = {
        default: {
            async match(req) {
                const url = typeof req === 'string' ? req : req.url;
                const entry = store.get(url);
                if (!entry) return undefined;
                return new Response(entry.body, { status: 200, headers: entry.headers });
            },
            async put(req, response) {
                const url = typeof req === 'string' ? req : req.url;
                const headers = {};
                response.headers.forEach((value, key) => { headers[key] = value; });
                store.set(url, { body: await response.clone().text(), headers });
            },
        },
    };
}

function call(path, { method = 'GET', body, cookie, ip, secret } = {}) {
    const headers = {};
    if (method === 'POST') {
        headers.Origin = ORIGIN;
        headers['Content-Type'] = 'application/json';
    }
    if (cookie) headers.Cookie = cookie;
    if (ip) headers['CF-Connecting-IP'] = ip;
    if (secret) headers['x-admin-secret'] = SECRET;
    return new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(body === undefined ? {} : body) : undefined,
    });
}

function cookiePair(response) {
    const lines = typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [response.headers.get('set-cookie')].filter(Boolean);
    const line = lines.find(value => value && value.startsWith('__Host-tw_session=')) || '';
    return line.split(';')[0];
}

async function member(env, email, displayName, ip) {
    const issued = await worker.fetch(call('/api/admin/invites', { method: 'POST', secret: true, body: {} }), env);
    const inviteCode = (await issued.json()).data.code;
    const res = await worker.fetch(call('/api/auth/register', {
        method: 'POST', ip,
        body: { firstName: 'Ada', lastName: 'Lovelace', password: 'secret1', email, displayName, inviteCode },
    }), env);
    expect(res.status).toBe(200);
    return cookiePair(res);
}

function fixture(overrides = {}) {
    return {
        matchKey: 'm1', tournamentKey: '900', tournamentName: 'Nitto ATP Finals',
        tier: 'tour', eventType: 'ATP Singles', date: '2026-11-18', time: '19:00',
        startsAtUtc: '2026-11-18T18:00:00.000Z', status: 'Not Started', round: 'Round Robin',
        roundId: 1, player1Key: '10', player1Name: 'Alcaraz', player2Key: '11', player2Name: 'Sinner',
        winner: '', setScores: [], ...overrides,
    };
}

describe('my positions', () => {
    let env;
    beforeEach(() => {
        env = mockEnv();
        installMockCaches();
        resetFixtureStatusMemoryForTests();
    });
    afterEach(() => {
        setPicksNowForTests();
        resetFixtureStatusMemoryForTests();
        delete globalThis.caches;
        delete globalThis.fetch;
        vi.restoreAllMocks();
    });


    let cookie;
    const at = (iso) => {
        const ms = Date.parse(iso);
        setPicksNowForTests(() => ms);
        env.DB._raw.prepare('UPDATE fixtures SET fetched_at = ?').run(new Date(ms).toISOString());
    };
    const morning = '2026-11-18T12:00:00Z';
    const after = '2026-11-18T21:00:00Z';
    const won = { status: 'Finished', winner: '10', setScores: [{ p1: 6, p2: 2 }] };
    const lost = { status: 'Finished', winner: '11', setScores: [{ p1: 2, p2: 6 }] };

    beforeEach(async () => {
        cookie = await member(env, 'positions@example.test', 'Ada', '203.0.113.70');
        env.PICKS_COUNT_PAUSED_FROM = 'off';
    });

    async function save(ids = ['m1']) {
        await rememberFixtures(env, 'ATP', ids.map(matchKey => fixture({ matchKey })));
        at(morning);
        for (const matchKey of ids) {
            const res = await worker.fetch(call('/api/picks', {
                method: 'POST', cookie, body: { matchKey, tour: 'ATP', playerKey: '10' },
            }), env);
            expect(res.status).toBe(200);
        }
    }
    async function update(changes) {
        await rememberFixtures(env, 'ATP', Object.entries(changes).map(([matchKey, extra]) => fixture({ matchKey, ...extra })));
    }
    async function mine(who = cookie) {
        const res = await worker.fetch(call('/api/picks/mine', { cookie: who }), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('Cache-Control')).toBe('private, no-store');
        return (await res.json()).data;
    }
    const eligible = () => env.DB._raw.prepare('UPDATE picks SET count_eligible = 1').run();
    const states = data => Object.fromEntries(data.picks.map(p => [p.matchKey, p.state]));

    it('returns an empty summary with no picks', async () => {
        expect(await mine()).toEqual({
            picks: [],
            summary: { open: 0, locked: 0, settled: 0, void: 0, paused: 0, provisional: 0, notCounted: 0, points: 0 },
        });
    });

    it('open: a fresh schedule before the lock, with schedule and lock times', async () => {
        await save();
        const data = await mine();
        expect(data.picks[0]).toMatchObject({
            state: 'open', provisionalResult: null, pickPoints: 0,
            startsAtUtc: '2026-11-18T18:00:00.000Z', locksAtUtc: '2026-11-18T17:45:00.000Z',
        });
        expect(data.summary.open).toBe(1);
    });

    it('paused: a schedule older than 7 hours; exactly 7 hours is still open', async () => {
        await save();
        const now = Date.parse(morning);
        const age = ms => env.DB._raw.prepare('UPDATE fixtures SET fetched_at = ?').run(new Date(now - ms).toISOString());
        age(SCHEDULE_MAX_AGE_MS);
        expect((await mine()).picks[0].state).toBe('open');
        age(SCHEDULE_MAX_AGE_MS + 1);
        const data = await mine();
        expect(data.picks[0].state).toBe('paused');
        expect(data.summary).toMatchObject({ open: 1, paused: 1, points: 0 });

        // Locking wins over an old schedule.
        at('2026-11-18T17:45:00Z');
        age(SCHEDULE_MAX_AGE_MS + HOUR);
        expect((await mine()).picks[0].state).toBe('locked');
    });

    it('paused: a missing match is not offered as open', async () => {
        await save();
        env.DB._raw.prepare('DELETE FROM fixtures').run();
        expect((await mine()).picks[0].state).toBe('paused');
    });

    it('locked: at 15 minutes before start, and when the match starts early', async () => {
        await save(['m1', 'm2']);
        await update({ m2: { status: 'Live' } });
        at(morning);
        expect(states(await mine())).toEqual({ m1: 'open', m2: 'locked' });
        at('2026-11-18T17:45:00Z');
        const data = await mine();
        expect(states(data)).toEqual({ m1: 'locked', m2: 'locked' });
        expect(data.summary).toMatchObject({ open: 0, locked: 2 });
    });

    it('provisional: a scoreless walkover awaiting confirmation earns nothing', async () => {
        await save();
        await update({ m1: { status: 'Walkover', statusAsOf: '2026-11-18T20:00:00Z' } });
        at(after);
        const data = await mine();
        expect(data.picks[0]).toMatchObject({ state: 'provisional', result: 'pending', provisionalResult: 'void', pickPoints: 0, voidReason: null });
        expect(data.summary).toMatchObject({ locked: 1, provisional: 1, settled: 0, void: 0, points: 0 });

        await update({ m1: { status: 'Walkover', score: 'W/O', statusAsOf: '2026-11-18T21:10:00Z' } });
        at('2026-11-18T21:15:00Z');
        expect((await mine()).picks[0]).toMatchObject({ state: 'void', provisionalResult: null, voidReason: 'walkover' });
    });

    it('provisional: a decided result not yet stored gives no points', () => {
        const pick = { result: 'pending', locked_at: START, picked_player_key: '10', pick_player_lo: '10', pick_player_hi: '11' };
        for (const [result, winner] of [['correct', '10'], ['wrong', '11']]) {
            const row = fixture({ status: 'Finished', winner, setScores: [{ p1: 6, p2: 2 }] });
            expect(positionState(pick, null, row, row, false, START + 3 * HOUR))
                .toEqual({ state: 'provisional', provisionalResult: result, pickPoints: 0 });
        }
    });

    it('settled and void: counts every pick and gives one point per counted win', async () => {
        await save(['win', 'loss', 'cancel', 'walk', 'swap', 'retired', 'open', 'locked']);
        // Keep one match open by moving its start later.
        await update({
            win: won, loss: lost,
            cancel: { status: 'Cancelled' },
            walk: { status: 'Finished', score: 'W/O' },
            swap: { player1Key: '12', player1Name: 'Other' },
            retired: { status: 'Finished', winner: '10', score: '6-4 3-1 RET' },
            open: { status: 'Not Started' },
        });
        at(morning);
        await mine();
        at(after);
        await rememberFixtures(env, 'ATP', [fixture({
            matchKey: 'later', startsAtUtc: '2026-11-19T18:00:00.000Z', date: '2026-11-19',
        })]);
        at(after);
        const res = await worker.fetch(call('/api/picks', {
            method: 'POST', cookie, body: { matchKey: 'later', tour: 'ATP', playerKey: '10' },
        }), env);
        expect(res.status).toBe(200);
        eligible();
        const data = await mine();
        expect(states(data)).toEqual({
            win: 'settled_won', loss: 'settled_lost', cancel: 'void', walk: 'void',
            swap: 'void', retired: 'settled_won', open: 'locked', later: 'open', locked: 'locked',
        });
        const reasons = Object.fromEntries(data.picks.filter(p => p.state === 'void').map(p => [p.matchKey, p.voidReason]));
        expect(reasons).toEqual({ cancel: 'cancelled', walk: 'walkover', swap: 'player_changed' });
        expect(data.summary).toEqual({
            open: 1, locked: 2, settled: 3, void: 3,
            paused: 0, provisional: 0, notCounted: 0, points: 2,
        });
    });

    it('not_counted: counting pause and ineligible picks earn no points', async () => {
        await save(['win', 'loss']);
        await update({ win: won, loss: lost });
        at(after);
        eligible();
        env.PICKS_COUNT_PAUSED_FROM = '2026-11-01T00:00:00Z';
        let data = await mine();
        expect(states(data)).toEqual({ win: 'not_counted', loss: 'not_counted' });
        expect(data.picks.every(p => p.counts === false && p.pickPoints === 0)).toBe(true);
        expect(data.summary).toMatchObject({ settled: 2, notCounted: 2, points: 0 });

        env.PICKS_COUNT_PAUSED_FROM = 'off';
        env.DB._raw.prepare("UPDATE picks SET count_eligible = 0 WHERE match_key = 'win'").run();
        data = await mine();
        expect(states(data)).toEqual({ win: 'not_counted', loss: 'settled_lost' });
        expect(data.summary).toMatchObject({ settled: 2, notCounted: 1, points: 0 });

        env.DB._raw.prepare("UPDATE picks SET count_eligible = 1 WHERE match_key = 'win'").run();
        data = await mine();
        expect(data.summary).toMatchObject({ settled: 2, notCounted: 0, points: 1 });
    });

    it('returns only the session member, without KV writes or feed calls', async () => {
        await save();
        const other = await member(env, 'other-positions@example.test', 'Other', '203.0.113.71');
        const put = vi.spyOn(env.TENNIS_CACHE, 'put');
        const remove = vi.spyOn(env.TENNIS_CACHE, 'delete');
        const fetchSpy = vi.fn(() => { throw new Error('feed call'); });
        globalThis.fetch = fetchSpy;

        const res = await worker.fetch(call('/api/picks/mine?email=positions@example.test', { cookie: other }), env);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.picks).toEqual([]);
        expect(body.data.summary.open).toBe(0);
        const own = await mine();
        expect(own.summary.open).toBe(1);
        expect(JSON.stringify(own)).not.toContain('@example.test');
        expect(put).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();

        const anon = await worker.fetch(call('/api/picks/mine'), env);
        expect(anon.status).toBe(401);
    });
});
