import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createSqliteD1 } from '../d1Sqlite.js';
import { rememberFixtures } from '../d1Store.js';
import { resetFixtureStatusMemoryForTests, refreshFixturesSchedule } from './fixtures.js';
import { setPicksNowForTests } from '../picksClock.js';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { upsertPick } from '../picksStore.js';
import { decideGrade } from '../picksGrade.js';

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

describe('pick confidence', () => {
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


    const at = (iso) => setPicksNowForTests(() => Date.parse(iso));
    let cookie;
    beforeEach(async () => {
        cookie = await member(env, 'confidence@example.test', 'Ada', '203.0.113.60');
        await rememberFixtures(env, 'ATP', [fixture()]);
        at('2026-11-18T12:00:00Z');
    });

    async function post(extra = {}, who = cookie) {
        const res = await worker.fetch(call('/api/picks', {
            method: 'POST', cookie: who, body: { matchKey: 'm1', tour: 'ATP', playerKey: '10', ...extra },
        }), env);
        return [res.status, await res.json()];
    }
    async function mine(who = cookie) {
        const res = await worker.fetch(call('/api/picks/mine', { cookie: who }), env);
        expect(res.status).toBe(200);
        return (await res.json()).data.picks;
    }
    const stored = () => env.DB._raw.prepare('SELECT * FROM picks').all().map(r => ({ ...r }));

    it.each([0, 49, 100, 50.5, 99.9, '70', '', true, false, [], [70], {}])('refuses invalid confidence %j and changes nothing', async (confidence) => {
        let [status, json] = await post({ confidence });
        expect(status).toBe(400);
        expect(json.error).toBe('confidence must be an integer from 50 to 99 or null.');
        expect(json.code).toBe('bad_confidence');
        expect(stored()).toEqual([]);

        expect((await post({ confidence: 70 }))[0]).toBe(200);
        const before = stored();
        [status, json] = await post({ playerKey: '11', confidence });
        expect(status).toBe(400);
        expect(json.error).toBe('confidence must be an integer from 50 to 99 or null.');
        expect(stored()).toEqual(before);
    });

    it('saves the bounds 50 and 99, including confidence-only changes, and reads them back', async () => {
        expect((await post())[0]).toBe(200);
        expect((await mine())[0].confidence).toBeNull();

        for (const confidence of [50, 99]) {
            const [status, json] = await post({ confidence });
            expect(status).toBe(200);
            expect(json.data.confidence).toBe(confidence);
            expect((await mine())[0]).toMatchObject({ pickedPlayerKey: '10', confidence });
        }
        const other = await member(env, 'other-confidence@example.test', 'Other', '203.0.113.61');
        expect(await mine(other)).toEqual([]);
    });

    it('keeps confidence when omitted on the same side, clears it with null or a side change', async () => {
        expect((await post({ confidence: null }))[0]).toBe(200);
        expect((await mine())[0].confidence).toBeNull();

        expect((await post({ confidence: 50 }))[0]).toBe(200);
        expect((await post())[0]).toBe(200);
        expect((await mine())[0].confidence).toBe(50);

        expect((await post({ confidence: null }))[0]).toBe(200);
        expect((await mine())[0]).toMatchObject({ pickedPlayerKey: '10', confidence: null });

        expect((await post({ confidence: 80 }))[0]).toBe(200);
        expect((await post({ playerKey: '11' }))[0]).toBe(200);
        expect((await mine())[0]).toMatchObject({ pickedPlayerKey: '11', confidence: null });

        expect((await post({ playerKey: '10', confidence: 65 }))[0]).toBe(200);
        expect((await mine())[0]).toMatchObject({ pickedPlayerKey: '10', confidence: 65 });
    });

    it('clears omitted confidence when the opponent changes, even for the same player', async () => {
        expect((await post({ confidence: 85 }))[0]).toBe(200);
        expect(stored()[0]).toMatchObject({ pick_player_lo: '10', pick_player_hi: '11', confidence: 85 });
        await rememberFixtures(env, 'ATP', [fixture({ player2Key: '12', player2Name: 'Zverev' })]);
        const [status] = await post();
        expect(status).toBe(200);
        expect(stored()[0]).toMatchObject({ picked_player_key: '10', pick_player_lo: '10', pick_player_hi: '12', confidence: null });
        expect((await mine())[0].confidence).toBeNull();

        expect((await post({ confidence: 60 }))[0]).toBe(200);
        expect((await post())[0]).toBe(200);
        expect((await mine())[0].confidence).toBe(60);
    });

    it.each(['99', 'Alcaraz', '', null, 10])('refuses a side that is not one of the match players: %j', async (playerKey) => {
        expect((await post({ confidence: 60 }))[0]).toBe(200);
        const before = stored();
        expect((await post({ playerKey }))[0]).toBe(400);
        expect((await post({ playerKey, confidence: 90 }))[0]).toBe(400);
        expect(stored()).toEqual(before);
    });

    it('refuses writes without a signed-in member', async () => {
        expect((await post({ confidence: 70 }, ''))[0]).toBe(401);
        expect(stored()).toEqual([]);
    });

    it('refuses setting, changing and clearing confidence after the lock', async () => {
        expect((await post({ confidence: 70 }))[0]).toBe(200);
        const other = await member(env, 'late-confidence@example.test', 'Late', '203.0.113.62');
        at('2026-11-18T17:45:00Z');
        for (const extra of [{ confidence: 90 }, { confidence: null }, { playerKey: '11', confidence: 80 }, { playerKey: '11' }]) {
            const [status, json] = await post(extra);
            expect(status).toBe(409);
            expect(json.code).toBe('locked');
        }
        expect((await post({ confidence: 70 }, other))[0]).toBe(409);
        expect(stored()).toHaveLength(1);
        expect(stored()[0]).toMatchObject({ picked_player_key: '10', confidence: 70 });
        expect((await mine())[0].confidence).toBe(70);
    });

    it('the database write itself refuses confidence if the match locks after the route check', async () => {
        expect((await post())[0]).toBe(200);
        const prepare = env.DB.prepare;
        env.DB.prepare = (sql) => {
            if (sql.startsWith('INSERT INTO picks')) {
                env.DB._raw.prepare("UPDATE pick_matches SET locked_at = ? WHERE match_key = 'm1'").run(Date.parse('2026-11-18T12:00:00Z'));
            }
            return prepare(sql);
        };
        const [status, json] = await post({ confidence: 95 });
        env.DB.prepare = prepare;
        expect(status).toBe(409);
        expect(json.code).toBe('locked');
        expect(stored()[0].confidence).toBeNull();
    });

    it('confidence does not change the result or the points board', async () => {
        const other = await member(env, 'plain-confidence@example.test', 'Plain', '203.0.113.63');
        expect((await post({ confidence: 50 }))[0]).toBe(200);
        expect((await post({}, other))[0]).toBe(200);
        const now = Date.parse('2026-11-18T21:00:00Z');
        const finished = fixture({ status: 'Finished', winner: '10', setScores: [{ p1: 6, p2: 2 }] });
        const rows = stored();
        expect(decideGrade(finished, rows[0], now)).toEqual(decideGrade(finished, rows[1], now));
        expect(decideGrade(finished, rows[0], now).result).toBe('correct');

        env.PICKS_COUNT_PAUSED_FROM = 'off';
        at('2026-11-18T21:00:00Z');
        await rememberFixtures(env, 'ATP', [finished]);
        // Make both picks eligible so the board compares like with like.
        env.DB._raw.prepare("UPDATE pick_matches SET locked_at = ? WHERE match_key = 'm1' AND locked_at IS NULL").run(now);
        env.DB._raw.prepare('UPDATE picks SET count_eligible = 1').run();
        const res = await worker.fetch(call('/api/leaderboard', { cookie }), env);
        expect(res.status).toBe(200);
        const board = (await res.json()).data;
        expect(board.map(r => [r.displayName, r.points, r.graded]).sort()).toEqual([['Ada', 1, 1], ['Plain', 1, 1]]);
        for (const row of board) expect(row).not.toHaveProperty('confidence');
        expect((await mine())[0]).toMatchObject({ result: 'correct', confidence: 50 });
    });

    it('migration leaves existing picks blank and the database rejects invalid values', () => {
        const db = new DatabaseSync(':memory:');
        db.exec(readFileSync(new URL('../../migrations/0003_picks.sql', import.meta.url), 'utf8'));
        db.exec("INSERT INTO picks (member_id, match_key, picked_player_key, created_at, updated_at, lock_at) VALUES ('a', 'm1', '10', 1, 1, 2)");
        db.exec(readFileSync(new URL('../../migrations/0009_picks_confidence.sql', import.meta.url), 'utf8'));
        expect(db.prepare('SELECT confidence FROM picks').get().confidence).toBeNull();
        for (const value of [50, 99, null]) {
            db.prepare('UPDATE picks SET confidence = ?').run(value);
            expect(db.prepare('SELECT confidence FROM picks').get().confidence).toBe(value);
        }
        for (const value of [49, 100, 60.5, 'high']) {
            expect(() => db.prepare('UPDATE picks SET confidence = ?').run(value)).toThrow(/CHECK/);
        }
        db.close();
    });

    it('storage rejects invalid confidence from other callers', async () => {
        const now = Date.parse('2026-11-18T12:00:00Z');
        await expect(upsertPick(env, {
            memberId: 'a', matchKey: 'm1', playerKey: '10', createdAt: now, updatedAt: now,
            lockAt: now + 1000, tour: 'ATP', confidence: 100,
        }, now)).rejects.toThrow('Invalid stored confidence');
    });
});
