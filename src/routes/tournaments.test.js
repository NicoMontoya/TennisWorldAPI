import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createMemoryD1 } from '../d1Memory.js';
import { rememberApiTennisList, rememberTournaments } from '../d1Store.js';
import { resetApiTennisStopStateForTests } from '../apiTennisStop.js';
import { resetQuotaStopStateForTests } from '../quotaStop.js';
import { transformTournaments } from '../transforms/index.js';
import { TTL } from '../config.js';
import blankUpstream from '../fixtures/tournaments/blank-upstream.json';

const TENNIS_KEY = 'super-secret-tennis-key';
const RAPID_KEY = 'super-secret-rapid-key';
const BLANK_ROW = {
    tournamentKey: '',
    name: '',
    eventTypeKey: '',
    eventType: '',
    surface: '',
};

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
                store.set(urlOf(req), {
                    body: await response.clone().text(),
                    headers,
                });
            },
            async delete(req) { store.delete(urlOf(req)); },
            _store: store,
        },
    };
}

function cacheEnv(extra = {}) {
    const store = new Map();
    const kvOps = { puts: [], deletes: [] };
    return {
        CORS_ORIGIN: '*',
        TENNIS_API_KEY: TENNIS_KEY,
        RAPIDAPI_KEY: RAPID_KEY,
        DEMO_MODE: 'false',
        RAPIDAPI_HARD_STOP: 'on',
        API_TENNIS_HARD_STOP: 'on',
        API_TENNIS_DAILY_CAP: '50',
        D1_DAILY_WRITE_BUDGET: '20000',
        DB: createMemoryD1(),
        TENNIS_CACHE: {
            async get(key, type) {
                const entry = store.get(key);
                if (entry === undefined) return null;
                const raw = entry && typeof entry === 'object' && 'value' in entry ? entry.value : entry;
                if (type === 'json' || type?.type === 'json') {
                    try { return JSON.parse(raw); } catch { return raw; }
                }
                return raw;
            },
            async put(key, value, opts) {
                kvOps.puts.push(key);
                store.set(key, { value, opts: opts || null });
            },
            async delete(key) {
                kvOps.deletes.push(key);
                store.delete(key);
            },
            _store: store,
            _kvOps: kvOps,
        },
        ...extra,
    };
}

function resetKvOps(env) {
    env.TENNIS_CACHE._kvOps.puts.length = 0;
    env.TENNIS_CACHE._kvOps.deletes.length = 0;
}

function expiringKv(nowFn) {
    const store = new Map();
    const puts = [];
    const deletes = [];
    return {
        store,
        puts,
        deletes,
        _store: store,
        _kvOps: { puts, deletes },
        async get(key, type) {
            const entry = store.get(key);
            if (!entry) return null;
            if (entry.expiresAt != null && nowFn() >= entry.expiresAt) {
                store.delete(key);
                return null;
            }
            const raw = entry.value;
            if (type === 'json' || type?.type === 'json') {
                try { return JSON.parse(raw); } catch { return raw; }
            }
            return raw;
        },
        async put(key, value, opts) {
            puts.push(key);
            const ttl = opts?.expirationTtl;
            store.set(key, {
                value,
                opts: opts || null,
                expiresAt: Number.isFinite(ttl) ? nowFn() + ttl * 1000 : null,
            });
        },
        async delete(key) {
            deletes.push(key);
            store.delete(key);
        },
    };
}

function installExpiringCaches(nowFn) {
    const store = new Map();
    globalThis.caches = {
        default: {
            async match(req) {
                const key = urlOf(req);
                const entry = store.get(key);
                if (!entry) return undefined;
                if (entry.expiresAt != null && nowFn() >= entry.expiresAt) {
                    store.delete(key);
                    return undefined;
                }
                return new Response(entry.body, { status: 200, headers: entry.headers });
            },
            async put(req, response) {
                const headers = {};
                response.headers.forEach((v, k) => { headers[k] = v; });
                const maxAge = Number((headers['cache-control'] || headers['Cache-Control'] || '').match(/max-age=(\d+)/)?.[1]);
                store.set(urlOf(req), {
                    body: await response.clone().text(),
                    headers,
                    expiresAt: Number.isFinite(maxAge) ? nowFn() + maxAge * 1000 : null,
                });
            },
            async delete(req) { store.delete(urlOf(req)); },
            _store: store,
        },
    };
}

function installFetch(handler) {
    const calls = [];
    globalThis.fetch = vi.fn(async (url, init) => {
        calls.push(String(url));
        return handler(String(url), init);
    });
    return calls;
}

function jsonRes(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function calendarRow(id, name, surface) {
    return {
        id,
        name,
        tier: 'ATP 250',
        date: '2026-12-07T00:00:00.000Z',
        court: { name: surface },
        coutry: { name: 'Italy', acronym: 'ITA' },
    };
}

async function seedCalendar(env, tour, rows) {
    await rememberTournaments(env, tour, rows, { replace: true });
}

function poisonKv(env, tour, rows = [BLANK_ROW]) {
    const envelope = JSON.stringify({
        data: rows,
        cachedAt: '2026-12-24T12:00:00.000Z',
        stale: false,
    });
    env.TENNIS_CACHE._store.set(`tw:tournaments:${tour}`, { value: envelope });
    env.TENNIS_CACHE._store.set(`tw:tournaments:${tour}:stale`, {
        value: JSON.stringify({
            data: rows,
            cachedAt: '2026-12-24T12:00:00.000Z',
            stale: true,
        }),
    });
}

function poisonLastGood(env, tour) {
    env.DB._tables.api_tennis_lists.push({
        resource: 'tournaments',
        tour,
        natural_key: '',
        payload: JSON.stringify(BLANK_ROW),
        fetched_at: '2026-12-24T12:00:00.000Z',
    });
}

function kvValue(env, key) {
    const entry = env.TENNIS_CACHE._store.get(key);
    if (entry === undefined) return null;
    return entry && typeof entry === 'object' && 'value' in entry ? entry.value : entry;
}

function cachedTournamentRows(env, tour) {
    const raw = kvValue(env, `tw:tournaments:${tour}`);
    if (!raw) return null;
    try { return JSON.parse(raw).data; } catch { return null; }
}

function holdEntry(env, tour) {
    const raw = kvValue(env, `tw:tournaments-hold:${tour}`);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
}

function tennisCalls(calls) {
    return calls.filter(url => url.includes('api.api-tennis.com'));
}

function storedListRows(env, tour) {
    return env.DB._tables.api_tennis_lists
        .filter(row => row.resource === 'tournaments' && row.tour === tour)
        .map(row => JSON.parse(row.payload));
}

function assertUsable(rows) {
    expect(Array.isArray(rows)).toBe(true);
    for (const row of rows) {
        expect(String(row.tournamentKey || '').trim()).not.toBe('');
        expect(String(row.name || '').trim()).not.toBe('');
        expect(row).toEqual(expect.objectContaining({
            tournamentKey: expect.any(String),
            name: expect.any(String),
            eventTypeKey: expect.any(String),
            eventType: expect.any(String),
            surface: expect.any(String),
        }));
    }
}

async function getTournaments(env, tour) {
    const res = await worker.fetch(
        new Request(`https://example.test/api/tournaments?tour=${tour}`),
        env,
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    return body;
}

describe('transformTournaments blank upstream shape', () => {
    it('does not emit the live blank row for an empty upstream object', () => {
        expect(transformTournaments(blankUpstream.result)).toEqual([]);
        expect(transformTournaments([{}])).not.toEqual([BLANK_ROW]);
    });
});

describe('/api/tournaments blank rows', () => {
    beforeEach(() => {
        resetApiTennisStopStateForTests();
        resetQuotaStopStateForTests();
        installCaches();
    });
    afterEach(() => {
        delete globalThis.caches;
        delete globalThis.fetch;
        vi.restoreAllMocks();
    });

    it.each(['ATP', 'WTA'])('does not serve or store a blank row when %s upstream returns the blank shape', async (tour) => {
        const env = cacheEnv();
        const stored = tour === 'ATP'
            ? calendarRow(22333, 'Next Gen ATP Finals - Reggio Calabria', 'Hard')
            : calendarRow(16755, 'Chennai Open - Chennai', 'Hard');
        await seedCalendar(env, tour, [stored]);
        const calls = installFetch((url) => {
            expect(url).toContain('api.api-tennis.com');
            expect(url).not.toContain('rapidapi');
            return jsonRes(blankUpstream);
        });

        const body = await getTournaments(env, tour);
        assertUsable(body.data);
        expect(body.data.some(row => row.name === stored.name)).toBe(true);
        expect(body.data).not.toEqual([BLANK_ROW]);
        expect(calls.every(url => !url.includes('rapidapi'))).toBe(true);

        const cached = cachedTournamentRows(env, tour);
        if (cached) assertUsable(cached);
        for (const row of storedListRows(env, tour)) {
            expect(String(row.tournamentKey || '').trim()).not.toBe('');
            expect(String(row.name || '').trim()).not.toBe('');
        }
    });

    it.each(['ATP', 'WTA'])('ignores an already-poisoned %s KV cache entry and serves stored tournaments', async (tour) => {
        const env = cacheEnv();
        const stored = tour === 'ATP'
            ? calendarRow(21325, 'Mutua Madrid Open - Madrid', 'Clay')
            : calendarRow(16721, 'Mutua Madrid Open - Madrid', 'Clay');
        await seedCalendar(env, tour, [stored]);
        poisonKv(env, tour);
        const calls = installFetch(() => jsonRes(blankUpstream));

        const body = await getTournaments(env, tour);
        assertUsable(body.data);
        expect(body.data.some(row => row.tournamentKey === String(stored.id) && row.name === stored.name)).toBe(true);
        expect(calls.every(url => !url.includes('rapidapi'))).toBe(true);

        expect(body.data).not.toEqual([BLANK_ROW]);
    });

    it.each(['ATP', 'WTA'])('ignores a poisoned %s last-good D1 row and serves stored calendar tournaments', async (tour) => {
        const env = cacheEnv({ API_TENNIS_HARD_STOP: 'force' });
        const stored = tour === 'ATP'
            ? calendarRow(21364, 'Nitto ATP Finals - Turin', 'Hard')
            : calendarRow(16743, 'U.S. Open - New York', 'Hard');
        await seedCalendar(env, tour, [stored]);
        poisonLastGood(env, tour);
        await rememberApiTennisList(env, 'tournaments', tour, [BLANK_ROW]);
        const calls = installFetch(() => {
            throw new Error('fetch must not be called');
        });

        const body = await getTournaments(env, tour);
        expect(calls).toHaveLength(0);
        assertUsable(body.data);
        expect(body.data.some(row => row.tournamentKey === String(stored.id) && row.name === stored.name)).toBe(true);
        expect(body.data).not.toEqual([BLANK_ROW]);
    });

    it.each(['ATP', 'WTA'])('returns an honest empty list for %s when upstream is blank and nothing usable is stored', async (tour) => {
        const env = cacheEnv();
        poisonKv(env, tour);
        poisonLastGood(env, tour);
        installFetch(() => jsonRes(blankUpstream));

        const body = await getTournaments(env, tour);
        expect(body.data).toEqual([]);
        expect(body.data).not.toEqual([BLANK_ROW]);
    });
});

describe('/api/tournaments call cost and tour allowlist', () => {
    beforeEach(() => {
        resetApiTennisStopStateForTests();
        resetQuotaStopStateForTests();
        installCaches();
    });
    afterEach(() => {
        delete globalThis.caches;
        delete globalThis.fetch;
        vi.restoreAllMocks();
    });

    it.each(['ATP', 'WTA'])('a blank %s answer costs one upstream call across repeated requests', async (tour) => {
        const env = cacheEnv();
        await seedCalendar(env, tour, [calendarRow(tour === 'ATP' ? 22333 : 16755, 'Stored Open', 'Hard')]);
        const calls = installFetch(() => jsonRes(blankUpstream));

        for (let i = 0; i < 4; i++) {
            const body = await getTournaments(env, tour);
            assertUsable(body.data);
        }

        expect(tennisCalls(calls)).toHaveLength(1);
        expect(calls.every(url => !url.includes('rapidapi'))).toBe(true);
        expect(holdEntry(env, tour)?.data).toEqual({ hold: 'blank' });
        expect(env.TENNIS_CACHE._store.get(`tw:tournaments-hold:${tour}`)?.opts?.expirationTtl).toBe(TTL.tournaments);
        const cached = cachedTournamentRows(env, tour);
        if (cached) assertUsable(cached);
    });

    it('a blank answer is held in shared KV so a second location does not call upstream again', async () => {
        const sharedKv = cacheEnv().TENNIS_CACHE;
        const db = createMemoryD1();
        const locationA = cacheEnv({ TENNIS_CACHE: sharedKv, DB: db });
        const locationB = cacheEnv({ TENNIS_CACHE: sharedKv, DB: db });
        await seedCalendar(locationA, 'ATP', [calendarRow(22333, 'Next Gen ATP Finals - Reggio Calabria', 'Hard')]);
        const calls = installFetch(() => jsonRes(blankUpstream));

        const first = await getTournaments(locationA, 'ATP');
        assertUsable(first.data);
        expect(tennisCalls(calls)).toHaveLength(1);

        installCaches();
        const second = await getTournaments(locationB, 'ATP');
        assertUsable(second.data);
        expect(tennisCalls(calls)).toHaveLength(1);
        expect(second.data.some(row => row.name === 'Next Gen ATP Finals - Reggio Calabria')).toBe(true);
    });

    it('a later good answer replaces a blank hold and is then served from cache', async () => {
        const env = cacheEnv();
        await seedCalendar(env, 'WTA', [calendarRow(16755, 'Chennai Open - Chennai', 'Hard')]);
        const calls = installFetch(() => jsonRes(blankUpstream));

        const blank = await getTournaments(env, 'WTA');
        expect(blank.data.some(row => row.name === 'Chennai Open - Chennai')).toBe(true);
        expect(tennisCalls(calls)).toHaveLength(1);

        env.TENNIS_CACHE._store.delete('tw:tournaments-hold:WTA');
        installCaches();
        const goodCalls = installFetch(() => jsonRes({
            success: 1,
            result: [{
                tournament_key: '9001',
                tournament_name: 'WTA Finals',
                event_type_key: '2',
                event_type_type: 'WTA',
                tournament_sourface: 'Hard',
            }],
        }));

        const good = await getTournaments(env, 'WTA');
        expect(good.data).toEqual([expect.objectContaining({
            tournamentKey: '9001',
            name: 'WTA Finals',
        })]);
        expect(cachedTournamentRows(env, 'WTA')).toEqual([expect.objectContaining({
            tournamentKey: '9001',
            name: 'WTA Finals',
        })]);

        const again = await getTournaments(env, 'WTA');
        expect(again.data[0].tournamentKey).toBe('9001');
    });

    it('a temporary upstream error is held for less time than a blank answer, and retries stay bounded', async () => {
        const env = cacheEnv();
        await seedCalendar(env, 'ATP', [calendarRow(21325, 'Mutua Madrid Open - Madrid', 'Clay')]);
        const calls = installFetch(() => {
            throw new TypeError('Failed to fetch');
        });

        const first = await getTournaments(env, 'ATP');
        assertUsable(first.data);
        const afterFirst = tennisCalls(calls).length;
        expect(afterFirst).toBeGreaterThan(0);

        await getTournaments(env, 'ATP');
        await getTournaments(env, 'ATP');
        expect(tennisCalls(calls)).toHaveLength(afterFirst);
        expect(holdEntry(env, 'ATP')).toBeNull();
        const edge = await caches.default.match('https://tennisworld-cache.internal/tw:tournaments-hold:ATP');
        expect(edge).toBeTruthy();
        expect((await edge.json()).data).toEqual({ hold: 'error' });
        expect(TTL.tournamentsError).toBeLessThan(TTL.tournaments);
    });

    it.each(['blank', 'error'])('repeat visits during a %s hold spend no KV puts or deletes', async (kind) => {
        const env = cacheEnv();
        await seedCalendar(env, 'ATP', [calendarRow(22333, 'Next Gen ATP Finals - Reggio Calabria', 'Hard')]);
        poisonKv(env, 'ATP');
        installFetch(() => {
            if (kind === 'error') throw new TypeError('Failed to fetch');
            return jsonRes(blankUpstream);
        });

        const first = await getTournaments(env, 'ATP');
        assertUsable(first.data);
        if (kind === 'blank') expect(holdEntry(env, 'ATP')?.data).toEqual({ hold: 'blank' });
        else {
            expect(holdEntry(env, 'ATP')).toBeNull();
            const edge = await caches.default.match('https://tennisworld-cache.internal/tw:tournaments-hold:ATP');
            expect((await edge.json()).data).toEqual({ hold: 'error' });
        }

        resetKvOps(env);
        for (let i = 0; i < 4; i++) {
            const body = await getTournaments(env, 'ATP');
            assertUsable(body.data);
            expect(body.data.some(row => row.name === 'Next Gen ATP Finals - Reggio Calabria')).toBe(true);
        }
        expect(env.TENNIS_CACHE._kvOps.puts).toEqual([]);
        expect(env.TENNIS_CACHE._kvOps.deletes).toEqual([]);
    });

    it.each(['down', 'blank', 'good', 'stopped'])('one day of visits with feed %s stays within the daily call cap', async (state) => {
        const start = Date.parse('2026-12-24T00:00:00.000Z');
        let now = start;
        const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => now);
        const realTimeout = globalThis.setTimeout;
        globalThis.setTimeout = (fn, _ms, ...args) => realTimeout(fn, 0, ...args);

        const kv = expiringKv(() => now);
        const env = cacheEnv({
            TENNIS_CACHE: kv,
            API_TENNIS_DAILY_CAP: '100',
            API_TENNIS_HARD_STOP: state === 'stopped' ? 'force' : 'on',
        });
        installExpiringCaches(() => now);
        await seedCalendar(env, 'ATP', [calendarRow(22333, 'Next Gen ATP Finals - Reggio Calabria', 'Hard')]);
        await seedCalendar(env, 'WTA', [calendarRow(16755, 'Chennai Open - Chennai', 'Hard')]);
        if (state === 'stopped') {
            await rememberApiTennisList(env, 'tournaments', 'ATP', [{
                tournamentKey: '2004', name: 'Madrid', eventTypeKey: '1', eventType: 'ATP', surface: 'Clay',
            }]);
            await rememberApiTennisList(env, 'tournaments', 'WTA', [{
                tournamentKey: '2005', name: 'Rome', eventTypeKey: '2', eventType: 'WTA', surface: 'Clay',
            }]);
        }

        const calls = installFetch(() => {
            if (state === 'down' || state === 'stopped') throw new TypeError('Failed to fetch');
            if (state === 'blank') return jsonRes(blankUpstream);
            return jsonRes({
                success: 1,
                result: [{
                    tournament_key: '9001',
                    tournament_name: 'Open',
                    event_type_key: '1',
                    event_type_type: 'ATP',
                    tournament_sourface: 'Hard',
                }],
            });
        });

        try {
            for (let minute = 0; minute < 24 * 60; minute += 10) {
                now = start + minute * 60_000;
                for (const tour of ['ATP', 'WTA']) {
                    const body = await getTournaments(env, tour);
                    if (state === 'good') {
                        expect(body.data[0]).toEqual(expect.objectContaining({
                            tournamentKey: '9001',
                            name: 'Open',
                        }));
                    } else {
                        assertUsable(body.data);
                    }
                }
            }

            const markerPuts = kv.puts.filter(key => String(key).includes('tournaments-hold') && String(kv.store.get(key)?.value || '').includes('"error"'));
            expect(markerPuts).toEqual([]);
            expect(tennisCalls(calls).length).toBeLessThanOrEqual(100);
            if (state === 'good') {
                expect(cachedTournamentRows(env, 'ATP')?.[0]?.name).toBe('Open');
                expect(cachedTournamentRows(env, 'WTA')?.[0]?.name).toBe('Open');
            }
            if (state === 'stopped') expect(tennisCalls(calls)).toHaveLength(0);
        } finally {
            dateNow.mockRestore();
            globalThis.setTimeout = realTimeout;
        }
    });

    it.each(['ITF', 'CHALLENGER', 'foo', 'ATP WTA', '../ATP'])('rejects tour=%s with no upstream call or cache write', async (tour) => {
        const env = cacheEnv();
        const calls = installFetch(() => {
            throw new Error('fetch must not be called');
        });

        const res = await worker.fetch(
            new Request(`https://example.test/api/tournaments?tour=${encodeURIComponent(tour)}`),
            env,
        );
        const body = await res.json();
        expect(res.status).toBe(400);
        expect(body.ok).toBe(false);
        expect(body.error).toBe('Invalid tour. Expected ATP or WTA.');
        expect(calls).toHaveLength(0);
        expect([...env.TENNIS_CACHE._store.keys()].filter(key => String(key).includes('tournaments'))).toEqual([]);
    });
});
