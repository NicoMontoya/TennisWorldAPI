import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createMemoryD1 } from '../d1Memory.js';
import { rememberApiTennisList, rememberTournaments } from '../d1Store.js';
import { resetApiTennisStopStateForTests } from '../apiTennisStop.js';
import { resetQuotaStopStateForTests } from '../quotaStop.js';
import { transformTournaments } from '../transforms/index.js';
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
        const calls = installFetch(() => {
            throw new Error('fetch must not be called');
        });

        const body = await getTournaments(env, tour);
        assertUsable(body.data);
        expect(body.data.some(row => row.name === stored.name)).toBe(true);
        expect(body.data).not.toEqual([BLANK_ROW]);
        expect(calls).toHaveLength(0);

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
        const calls = installFetch(() => {
            throw new Error('fetch must not be called');
        });

        const body = await getTournaments(env, tour);
        assertUsable(body.data);
        expect(body.data.some(row => row.tournamentKey === String(stored.id) && row.name === stored.name)).toBe(true);
        expect(calls).toHaveLength(0);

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
        const calls = installFetch(() => {
            throw new Error('fetch must not be called');
        });

        const body = await getTournaments(env, tour);
        expect(calls).toHaveLength(0);
        expect(body.data).toEqual([]);
        expect(body.data).not.toEqual([BLANK_ROW]);
    });
});

describe('/api/tournaments stored reads and tour allowlist', () => {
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

    it.each(['ATP', 'WTA'])('repeated %s visits read stored tournaments and make no API-Tennis call', async (tour) => {
        const env = cacheEnv();
        await seedCalendar(env, tour, [calendarRow(tour === 'ATP' ? 22333 : 16755, 'Stored Open', 'Hard')]);
        const calls = installFetch(() => {
            throw new Error('fetch must not be called');
        });

        for (let i = 0; i < 4; i++) {
            const body = await getTournaments(env, tour);
            assertUsable(body.data);
            expect(body.data.some(row => row.name === 'Stored Open')).toBe(true);
        }
        expect(calls).toHaveLength(0);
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
