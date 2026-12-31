import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createSqliteD1 } from '../d1Sqlite.js';
import { rememberFixtures, rememberTournaments } from '../d1Store.js';
import { resetFixtureStatusMemoryForTests, refreshFixturesSchedule } from './fixtures.js';
import { setPicksNowForTests } from '../picksClock.js';

const ORIGIN = 'https://example.test';
const SECRET = 'test-admin-secret';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function mockEnv() {
    const store = new Map();
    return {
        CORS_ORIGIN: ORIGIN,
        ADMIN_SECRET: SECRET,
        RAPIDAPI_KEY: 'test-rapid-key',
        RAPIDAPI_HARD_STOP: 'off',
        RAPIDAPI_DAILY_CALL_CAP: '50',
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
        startsAtUtc: '2026-11-18T18:00:00.000Z', status: 'Not Started', round: 'Round 1',
        roundId: 1, player1Key: '10', player1Name: 'Alcaraz', player2Key: '11', player2Name: 'Sinner',
        winner: '', setScores: [], ...overrides,
    };
}

const iso = ms => new Date(ms).toISOString();
const card = (overrides, startMs) => fixture({
    startsAtUtc: iso(startMs),
    date: iso(startMs).slice(0, 10),
    time: iso(startMs).slice(11, 16),
    ...overrides,
});

describe('per-match schedule age', () => {
    let env;
    let calls;
    beforeEach(() => {
        env = mockEnv();
        installMockCaches();
        resetFixtureStatusMemoryForTests();
        setPicksNowForTests(() => Date.now());
    });
    afterEach(() => {
        setPicksNowForTests();
        resetFixtureStatusMemoryForTests();
        delete globalThis.caches;
        delete globalThis.fetch;
        vi.restoreAllMocks();
    });

    async function post(cookie, matchKey, playerKey, tour) {
        const body = { matchKey, playerKey };
        if (tour) body.tour = tour;
        const res = await worker.fetch(call('/api/picks', { method: 'POST', cookie, body }), env);
        return [res.status, await res.json()];
    }
    async function openData(cookie) {
        return (await (await worker.fetch(call('/api/picks/open', { cookie }), env)).json()).data;
    }
    const keysOf = data => data.matches.map(match => `${match.tour}:${match.matchKey}`).sort();
    const ageAll = ms => env.DB._raw.prepare('UPDATE fixtures SET fetched_at = ?').run(iso(ms));
    const otherRow = {
        id: 777777, date: '2027-02-01T10:00:00.000Z', roundId: 4,
        tournament: { id: 5, name: 'Somewhere Open' },
        player1: { id: 501, name: 'X' }, player2: { id: 502, name: 'Y' },
    };
    function feed(answer) {
        calls = [];
        globalThis.fetch = async (url) => {
            const path = new URL(String(url)).pathname.replace(/^.*\/(atp|wta)\//, '$1/');
            calls.push(path);
            const data = answer(path);
            return data
                ? new Response(JSON.stringify({ data, hasNextPage: false }), { status: 200, headers: { 'Content-Type': 'application/json' } })
                : new Response('no', { status: 500 });
        };
    }

    it('picks pages load with more than 100 matches stored, finished ones included', async () => {
        const cookie = await member(env, 'a@example.com', 'Ada', '203.0.113.9');
        const rows = (from, count, start, extra) => Array.from({ length: count }, (_, i) => card({
            matchKey: `m${from + i}`, player1Key: String(1000 + i), player2Key: String(5000 + i), ...extra,
        }, start));
        await rememberFixtures(env, 'ATP', rows(0, 130, Date.now() - 9 * DAY, { status: 'Finished', winner: '1' }));
        await rememberFixtures(env, 'WTA', rows(200, 128, Date.now() + 20 * HOUR, { eventType: 'WTA Singles' }));
        expect((await openData(cookie)).matches).toHaveLength(128);
        for (const path of ['/api/picks/mine', '/api/leaderboard']) {
            expect((await worker.fetch(call(path, { cookie }), env)).status).toBe(200);
        }
    });

    it('a date query that returns another match does not refresh an old match', async () => {
        const cookie = await member(env, 'age-a@example.test', 'Ada', '203.0.113.70');
        const now = Date.now();
        await rememberFixtures(env, 'ATP', [card({}, now + 5 * HOUR)]);
        ageAll(now - 30 * HOUR);
        feed(() => [otherRow]);
        expect((await post(cookie, 'm1', '10'))[0]).toBe(503);
        const res = await worker.fetch(call('/api/fixtures?tour=ATP&dateStart=2027-02-01&dateStop=2027-02-02', { ip: '203.0.113.70' }), env);
        expect(res.status).toBe(200);
        expect((await post(cookie, 'm1', '10'))[0]).toBe(503);
        expect(keysOf(await openData(cookie))).not.toContain('ATP:m1');
    });

    it('a refresh that misses the match leaves it closed, and a refresh that returns it opens it', async () => {
        const cookie = await member(env, 'age-b@example.test', 'Bea', '203.0.113.71');
        const now = Date.now();
        await rememberFixtures(env, 'ATP', [card({ matchKey: '900001' }, now + 5 * HOUR)]);
        ageAll(now - 30 * HOUR);
        feed(() => [otherRow]);
        await refreshFixturesSchedule(env);
        expect((await post(cookie, '900001', '10'))[0]).toBe(503);
        feed(path => path.startsWith('wta') ? [otherRow] : [{
            id: 900001, date: iso(now + 5 * HOUR), roundId: 4,
            tournament: { id: 900, name: 'Nitto ATP Finals' },
            player1: { id: 10, name: 'A' }, player2: { id: 11, name: 'B' },
        }]);
        await refreshFixturesSchedule(env);
        expect((await post(cookie, '900001', '10'))[0]).toBe(200);
    });

    it('6 h 59 min is accepted and 7 h 1 min is refused beside a fresher match', async () => {
        const cookie = await member(env, 'age-c@example.test', 'Cy', '203.0.113.72');
        const now = Date.now();
        await rememberFixtures(env, 'ATP', [
            card({}, now + 5 * HOUR),
            card({ matchKey: 'm2', player1Key: '20', player2Key: '21' }, now + 5 * HOUR),
        ]);
        const age = ms => env.DB._raw.prepare("UPDATE fixtures SET fetched_at = ? WHERE match_key = 'm1'").run(iso(now - ms));
        age(7 * HOUR + MIN);
        expect((await post(cookie, 'm1', '10'))[0]).toBe(503);
        expect((await post(cookie, 'm2', '20'))[0]).toBe(200);
        age(7 * HOUR - MIN);
        expect((await post(cookie, 'm1', '10'))[0]).toBe(200);
    });

    it('a match held only in KV uses that entry time', async () => {
        const cookie = await member(env, 'age-d@example.test', 'Di', '203.0.113.73');
        const now = Date.now();
        await rememberFixtures(env, 'ATP', [card({ matchKey: 'm2', player1Key: '20', player2Key: '21' }, now + 5 * HOUR)]);
        const put = (age) => {
            for (const key of [...env.TENNIS_CACHE._store.keys()]) {
                if (key.includes('fixtures5')) env.TENNIS_CACHE._store.delete(key);
            }
            env.TENNIS_CACHE._store.set('tw:fixtures5:ATP:all::', JSON.stringify({
                data: [card({}, now + 5 * HOUR)],
                cachedAt: iso(now - age),
            }));
        };
        put(8 * HOUR);
        expect((await post(cookie, 'm1', '10'))[0]).toBe(503);
        put(HOUR);
        expect((await post(cookie, 'm1', '10'))[0]).toBe(200);
    });

    it('a locked match with an old row answers locked', async () => {
        const cookie = await member(env, 'age-e@example.test', 'Ed', '203.0.113.74');
        const now = Date.now();
        await rememberFixtures(env, 'ATP', [card({}, now + 5 * MIN)]);
        ageAll(now - 30 * HOUR);
        const [status, body] = await post(cookie, 'm1', '10');
        expect(status).toBe(409);
        expect(body.code).toBe('locked');
    });

    it('someHidden is true only when an open match is hidden and its tour is not paused', async () => {
        const cookie = await member(env, 'age-f@example.test', 'Fi', '203.0.113.75');
        const now = Date.now();
        await rememberFixtures(env, 'ATP', [
            card({}, now + 5 * HOUR),
            card({ matchKey: 'm2', player1Key: '20', player2Key: '21' }, now + 5 * HOUR),
        ]);
        await rememberFixtures(env, 'WTA', [card({
            matchKey: 'c1', tier: 'itf', tournamentName: 'W15 Somewhere', eventType: 'WTA Singles',
        }, now + 5 * HOUR)]);
        expect((await openData(cookie)).pausedTours).toEqual([]);
        expect((await openData(cookie)).someHidden).toBe(false);
        env.DB._raw.prepare("UPDATE fixtures SET fetched_at = ? WHERE match_key = 'm1'").run(iso(now - 30 * HOUR));
        let data = await openData(cookie);
        expect(data.pausedTours).toEqual([]);
        expect(keysOf(data)).toEqual(['ATP:m2']);
        expect(data.someHidden).toBe(true);
        env.DB._raw.prepare("UPDATE fixtures SET fetched_at = ? WHERE match_key = 'm2'").run(iso(now - 30 * HOUR));
        data = await openData(cookie);
        expect(data.someHidden).toBe(false);
        expect(data.pausedTours).toEqual(['ATP']);
    });

    it('a locked match with an old row does not set someHidden', async () => {
        const cookie = await member(env, 'age-g@example.test', 'Gi', '203.0.113.76');
        const now = Date.now();
        await rememberFixtures(env, 'ATP', [
            card({}, now + 5 * MIN),
            card({ matchKey: 'm2', player1Key: '20', player2Key: '21' }, now + 5 * HOUR),
        ]);
        env.DB._raw.prepare("UPDATE fixtures SET fetched_at = ? WHERE match_key = 'm1'").run(iso(now - 30 * HOUR));
        const data = await openData(cookie);
        expect(keysOf(data)).toEqual(['ATP:m2']);
        expect(data.someHidden).toBe(false);
    });

    const EVENTS = [
        ['ATP', 101, 'United Cup'], ['WTA', 201, 'United Cup'],
        ['ATP', 102, 'Brisbane International'], ['WTA', 202, 'Brisbane International'],
        ['ATP', 103, 'Hong Kong Open'], ['WTA', 203, 'ASB Classic'],
    ];

    async function week(count) {
        const now = Date.now();
        const events = EVENTS.slice(0, count);
        const raw = {};
        for (const tour of ['ATP', 'WTA']) {
            await rememberTournaments(env, tour, events.filter(event => event[0] === tour).map(([, id, name]) => ({
                id, name, date: iso(now - DAY), rank: { id: 2, name: 'Main tour' }, rankId: 2,
            })));
            const rows = [];
            events.forEach(([eventTour, id, name], index) => {
                if (eventTour !== tour) return;
                raw[id] = [0, 1].map(slot => ({
                    id: id * 10 + slot, date: iso(now + (5 + index) * HOUR), roundId: 4,
                    tournament: { id, name, rankId: 2 },
                    player1: { id: id * 100 + slot * 2, name: 'P' },
                    player2: { id: id * 100 + slot * 2 + 1, name: 'Q' },
                }));
                raw[id].forEach(row => rows.push(card({
                    matchKey: String(row.id), tournamentKey: String(id), tournamentName: name,
                    eventType: `${tour} Singles`, player1Key: String(row.player1.id), player2Key: String(row.player2.id),
                }, now + (5 + index) * HOUR)));
            });
            if (rows.length) await rememberFixtures(env, tour, rows);
        }
        ageAll(now - 30 * HOUR);
        feed(path => {
            const match = path.match(/tournament\/(\d+)/);
            return match ? raw[match[1]] : [otherRow];
        });
        return events;
    }

    for (const count of [2, 4, 6]) {
        it(`${count} tour events refresh every open match`, async () => {
            const cookie = await member(env, `age-w${count}@example.test`, 'Wes', '203.0.113.77');
            const events = await week(count);
            expect((await openData(cookie)).matches).toEqual([]);
            await refreshFixturesSchedule(env);
            const want = events.flatMap(([tour, id]) => [`${tour}:${id * 10}`, `${tour}:${id * 10 + 1}`]).sort();
            expect(keysOf(await openData(cookie))).toEqual(want);
            expect(calls.length).toBeLessThanOrEqual(count > 4 ? 6 : 4);
        });
    }

    it('an event that started 4 days ago with no stored match is still asked for', async () => {
        const now = Date.now();
        await rememberTournaments(env, 'ATP', [{
            id: 101, name: 'Hong Kong Open', date: iso(now - 4 * DAY),
            rank: { id: 2, name: 'Main tour' }, rankId: 2,
        }]);
        feed(() => [otherRow]);
        await refreshFixturesSchedule(env);
        expect(calls).toContain('atp/fixtures/tournament/101');
    });

    it('a weekend changeover stays at 4 calls and takes the soonest matches first', async () => {
        const now = Date.now();
        const events = [
            ['ATP', 101, -6, 3], ['WTA', 201, -6, 4],
            ['ATP', 102, 1, 26], ['WTA', 202, 1, 27],
            ['ATP', 103, 2, 50], ['WTA', 203, 2, 51],
        ];
        for (const tour of ['ATP', 'WTA']) {
            const mine = events.filter(event => event[0] === tour);
            await rememberTournaments(env, tour, mine.map(([, id, day]) => ({
                id, name: `Event ${id}`, date: iso(now + day * DAY), rank: { id: 2, name: 'Main tour' }, rankId: 2,
            })));
            await rememberFixtures(env, tour, mine.map(([, id, , hour]) => card({
                matchKey: String(id * 10), tournamentKey: String(id), tournamentName: `Event ${id}`,
                eventType: `${tour} Singles`, player1Key: String(id * 100), player2Key: String(id * 100 + 1),
            }, now + hour * HOUR)));
        }
        feed(() => [otherRow]);
        await refreshFixturesSchedule(env);
        expect(calls).toEqual([
            'atp/fixtures/tournament/101',
            'wta/fixtures/tournament/201',
            'atp/fixtures/tournament/102',
            'wta/fixtures/tournament/202',
        ]);
    });

        const ageCalendar = days => env.DB._raw.prepare('UPDATE tournaments SET fetched_at = ?').run(iso(Date.now() - days * DAY));
        const store = (id, startDays, extra = {}) => rememberTournaments(env, 'ATP', [{
            id, name: `Event ${id}`, date: iso(Date.now() + startDays * DAY), rank: { id: 2, name: 'Main tour' }, rankId: 2, ...extra,
        }]);

        it('an event between rounds is still asked for its next round when the stored calendar is 3 days old', async () => {
            await store(101, -4);
            ageCalendar(3);
            feed(() => [otherRow]);
            await refreshFixturesSchedule(env);
            expect(calls).toContain('atp/fixtures/tournament/101');
        });

        it('an old calendar row for an event past its start plus lookback is not refreshed', async () => {
            await store(101, -4);
            await store(102, -10); // tour lookback is 8 days
            ageCalendar(3);
            feed(() => [otherRow]);
            await refreshFixturesSchedule(env);
            expect(calls).toContain('atp/fixtures/tournament/101');
            expect(calls).not.toContain('atp/fixtures/tournament/102');
        });

        it('an old calendar row for an event marked finished is not refreshed', async () => {
            await store(101, -4);
            await store(103, -3, { status: 'Finished' });
            ageCalendar(3);
            feed(() => [otherRow]);
            await refreshFixturesSchedule(env);
            expect(calls).toContain('atp/fixtures/tournament/101');
            expect(calls).not.toContain('atp/fixtures/tournament/103');
        });

    it.each([1, 2, 3, 4, 5])('tours stored %i ms apart refresh interleaved by soonest match', async delta => {
        const now = Date.parse('2027-01-17T00:30:00.000Z');
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            // Alternate which tour was saved first.
            const events = [
                ['WTA', 203, -6, 3], ['ATP', 103, -6, 4],
                ['WTA', 202, 1, 26], ['ATP', 102, 1, 27],
                ['WTA', 201, 2, 50], ['ATP', 101, 2, 51],
            ];
            for (const tour of ['ATP', 'WTA']) {
                const saved = now - 8 * HOUR + ((tour === 'ATP') === (delta % 2 === 1) ? 0 : delta);
                vi.setSystemTime(saved);
                const mine = events.filter(event => event[0] === tour);
                await rememberTournaments(env, tour, mine.map(([, id, day]) => ({
                    id, name: 'Event ' + id, date: iso(now + day * DAY), rank: { id: 2, name: 'Main tour' }, rankId: 2,
                })));
                await rememberFixtures(env, tour, mine.map(([, id, , hour]) => card({
                    matchKey: String(id * 10), tournamentKey: String(id), tournamentName: 'Event ' + id,
                    eventType: tour + ' Singles', player1Key: String(id * 100), player2Key: String(id * 100 + 1),
                }, now + hour * HOUR)));
            }
            const times = env.DB._raw.prepare('SELECT DISTINCT tour, fetched_at FROM fixtures').all();
            expect(Math.abs(Date.parse(times[0].fetched_at) - Date.parse(times[1].fetched_at))).toBe(delta);

            vi.setSystemTime(now);
            feed(() => [otherRow]);
            await refreshFixturesSchedule(env);
            expect(calls).toEqual([
                'wta/fixtures/tournament/203',
                'atp/fixtures/tournament/103',
                'wta/fixtures/tournament/202',
                'atp/fixtures/tournament/102',
            ]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('equally stored events with the same next match sort by tour and event ID', async () => {
        const now = Date.parse('2027-01-17T00:30:00.000Z');
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(now);
            for (const tour of ['WTA', 'ATP']) {
                const ids = tour === 'ATP' ? [103, 102, 101] : [101];
                await rememberTournaments(env, tour, ids.map(id => ({
                    id, name: 'Event ' + id, date: iso(now - 6 * DAY), rank: { id: 2, name: 'Main tour' }, rankId: 2,
                })));
                await rememberFixtures(env, tour, ids.map(id => card({
                    matchKey: String(id * 10), tournamentKey: String(id), tournamentName: 'Event ' + id,
                    eventType: tour + ' Singles', player1Key: String(id * 100), player2Key: String(id * 100 + 1),
                }, now + 3 * HOUR)));
            }
            for (const tours of [['WTA', 'ATP'], ['ATP', 'WTA']]) {
                env.DB._raw.prepare("UPDATE fixtures SET fetched_at = ? WHERE tour = 'ATP'").run(iso(now - 8 * HOUR + 5));
                env.DB._raw.prepare("UPDATE fixtures SET fetched_at = ? WHERE tour = 'WTA'").run(iso(now - 8 * HOUR));
                feed(() => [otherRow]);
                await refreshFixturesSchedule(env, tours, new Date(now));
                expect(calls).toEqual([
                    'atp/fixtures/tournament/101',
                    'atp/fixtures/tournament/102',
                    'atp/fixtures/tournament/103',
                    'wta/fixtures/tournament/101',
                ]);
            }
        } finally {
            vi.useRealTimers();
        }
    });

    // Nine tour events, all starting tomorrow.
    const NINE = [['ATP', 501], ['ATP', 502], ['ATP', 503], ['ATP', 504], ['ATP', 505], ['WTA', 601], ['WTA', 602], ['WTA', 603], ['WTA', 604]];
    async function listTomorrow(events) {
        const now = Date.now();
        for (const tour of ['ATP', 'WTA']) {
            const mine = events.filter(event => event[0] === tour);
            if (mine.length) await rememberTournaments(env, tour, mine.map(([, id]) => ({
                id, name: `Event ${id} 250`, date: iso(now + DAY), rank: { id: 2, name: 'Main tour' }, rankId: 2,
            })));
        }
    }
    it('the day before 9 events start, the schedule refresh gets 6 calls a run', async () => {
        await listTomorrow(NINE);
        feed(() => [otherRow]);
        await refreshFixturesSchedule(env);
        expect(calls.filter(call => call.includes('/tournament/')).length).toBe(6);
    });
    it('cold start: 9 events with nothing stored all get data within 2 runs', async () => {
        let now = Date.parse('2027-01-17T00:00:00.000Z');
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(now);
            for (const tour of ['ATP', 'WTA']) {
                const mine = NINE.filter(event => event[0] === tour);
                await rememberTournaments(env, tour, mine.slice().reverse().map(([, id]) => ({
                    id, name: `Event ${id} 250`,
                    date: iso(now + DAY + (id === 604 ? -2 * HOUR : 0)),
                    rank: { id: 2, name: 'Main tour' }, rankId: 2,
                })));
            }
            expect(env.DB._raw.prepare('SELECT count(*) AS n FROM fixtures').get().n).toBe(0);
            feed(path => {
                const match = path.match(/tournament\/(\d+)/);
                if (!match) return [];
                const id = Number(match[1]);
                return [{
                    id: id * 10, date: iso(Date.parse('2027-01-18T12:00:00.000Z')), roundId: 4,
                    tournament: { id, name: `Event ${id} 250`, rankId: 2 },
                    player1: { id: id * 100, name: 'P' }, player2: { id: id * 100 + 1, name: 'Q' },
                }];
            });
            const storedEvents = () => env.DB._raw.prepare('SELECT DISTINCT tournament_key FROM fixtures ORDER BY tournament_key')
                .all().map(row => String(row.tournament_key));

            await refreshFixturesSchedule(env, ['ATP', 'WTA'], new Date(now));
            expect(calls).toHaveLength(6);
            // The earliest-starting event goes first.
            expect(calls[0]).toBe('wta/fixtures/tournament/604');
            expect(storedEvents()).toHaveLength(6);

            now += 6 * HOUR;
            vi.setSystemTime(now);
            calls = [];
            await refreshFixturesSchedule(env, ['ATP', 'WTA'], new Date(now));
            expect(calls).toHaveLength(6);
            expect(storedEvents()).toEqual(NINE.map(([, id]) => String(id)).sort());
        } finally {
            vi.useRealTimers();
        }
    });

    it('an empty event leaves the reserved slots and rejoins the oldest-first rotation', async () => {
        const begin = Date.parse('2027-01-17T00:00:00.000Z');
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            const setHour = h => vi.setSystemTime(begin + h * HOUR);
            setHour(0);
            const list = async events => {
                for (const tour of ['ATP', 'WTA']) {
                    const mine = events.filter(event => event[0] === tour);
                    if (mine.length) await rememberTournaments(env, tour, mine.map(([, id]) => ({
                        id, name: 'Event '+id+' 250',
                        // Empty and new events start first, so they would win reserved slots.
                        date: iso(begin + DAY - (id === 501 || id === 701 ? 2 * HOUR : 0)),
                        rank: { id: 2, name: 'Main tour' }, rankId: 2,
                    })));
                }
            };
            await list(NINE);
            feed(path => {
                const match = path.match(/tournament\/(\d+)/);
                if (!match || match[1] === '501') return [];
                const id = Number(match[1]);
                return [{
                    id: id * 10, date: iso(begin + 3 * DAY - 2 * HOUR), roundId: 4,
                    tournament: { id, name: 'Event '+id+' 250', rankId: 2 },
                    player1: { id: id * 100, name: 'P' }, player2: { id: id * 100 + 1, name: 'Q' },
                }];
            });
            const run = async h => {
                setHour(h);
                calls = [];
                await refreshFixturesSchedule(env, ['ATP', 'WTA'], new Date(Date.now()));
                expect(calls.length).toBeLessThanOrEqual(6);
                return calls.map(c => Number(c.split('/').pop()));
            };

            const first = await run(0);
            expect(first[0]).toBe(501);
            expect(env.DB._raw.prepare("SELECT count(*) AS n FROM fixtures WHERE tournament_key = '501'").get().n).toBe(0);

            // The stored events are now older than the empty event's last attempt.
            env.DB._raw.prepare('UPDATE fixtures SET fetched_at = ?').run(iso(begin - HOUR));
            const second = await run(6);
            // Three genuinely new events take the reserved slots; older stored
            // events fill the rest.
            expect(second.slice(0, 3).sort()).toEqual(NINE.map(([, id]) => id).filter(id => !first.includes(id)).sort());
            expect(second).not.toContain(501);

            // A genuinely new event still gets a reserved slot.
            await list([['ATP', 701]]);
            const third = await run(12);
            expect(third[0]).toBe(701);
            // The empty event is the oldest attempted event, so it is retried.
            expect(third).toContain(501);
            expect(third.indexOf(501)).toBeGreaterThan(0);

            const attempts = [];
            for (const h of [12, 18, 24, 30, 36]) {
                const fetched = h === 12 ? third : await run(h);
                if (fetched.includes(501)) attempts.push(h);
            }
            expect(attempts.length).toBeGreaterThanOrEqual(2);
            expect(attempts.length).toBeLessThan(5);
        } finally {
            vi.useRealTimers();
        }
    });

    it('the day before 4 events start, the schedule refresh stays at 4 calls a run', async () => {
        await listTomorrow(NINE.slice(0, 4));
        feed(() => [otherRow]);
        await refreshFixturesSchedule(env);
        expect(calls.filter(call => call.includes('/tournament/')).length).toBeLessThanOrEqual(4);
    });
});
