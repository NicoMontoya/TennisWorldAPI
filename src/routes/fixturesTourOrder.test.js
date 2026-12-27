import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../index.js';
import { createMemoryD1 } from '../d1Memory.js';
import { rememberFixtures, rememberTournaments } from '../d1Store.js';
import { resetQuotaStopStateForTests } from '../quotaStop.js';

const FINALS_ID = '501';
const PAGE_SIZE = 100;

function envFor() {
    const store = new Map();
    return {
        CORS_ORIGIN: '*',
        RAPIDAPI_KEY: 'super-secret-rapid-key',
        DEMO_MODE: 'false',
        RAPIDAPI_HARD_STOP: 'on',
        RAPIDAPI_DAILY_CALL_CAP: '20',
        D1_DAILY_WRITE_BUDGET: '20000',
        DB: createMemoryD1(),
        TENNIS_CACHE: {
            async get(key, type) {
                const raw = store.get(key);
                if (raw == null) return null;
                if (type === 'json' || type?.type === 'json') {
                    try { return JSON.parse(raw); } catch { return raw; }
                }
                return raw;
            },
            async put(key, value) { store.set(key, value); },
            async delete(key) { store.delete(key); },
        },
    };
}

function row(id, name, rankId) {
    return {
        id,
        date: '2026-11-16T18:00:00.000Z',
        roundId: 8,
        tournament: {
            id: name.includes('Finals') ? Number(FINALS_ID) : 800,
            name,
            rankId,
        },
        player1Id: id,
        player2Id: id + 5000,
        player1: { id, name: `A ${id}` },
        player2: { id: id + 5000, name: `B ${id}` },
    };
}

function jsonRes(body) {
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: {
            'Content-Type': 'application/json',
            'x-ratelimit-requests-remaining': '100',
        },
    });
}

// Page 1 is a full singles page: challengers, one ITF row, and a copy of a
// Finals id that the tournament endpoint also returns. Page 2 is the next
// ITF page the old two-page walk would have requested.
function saturatedFeed() {
    const finals = [11, 12, 13].map(id => row(id, 'Nitto ATP Finals', 7));
    const page1 = [];
    for (let i = 0; i < PAGE_SIZE - 2; i++) page1.push(row(1000 + i, `Challenger ${i}`, 1));
    page1.push(row(11, 'Challenger duplicate', 1));
    page1.push(row(9001, 'ITF Monastir', 0));
    const page2 = [];
    for (let i = 0; i < PAGE_SIZE; i++) page2.push(row(2000 + i, `ITF ${i}`, 0));
    return { finals, page1, page2 };
}

function installFetch(feed) {
    const calls = [];
    globalThis.fetch = vi.fn(async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.includes('/tournament/calendar')) {
            throw new Error('calendar fetch is not in the fixtures budget');
        }
        if (u.includes(`/fixtures/tournament/${FINALS_ID}`)) {
            return jsonRes({ data: feed.finals, hasNextPage: false });
        }
        if (/[?&]pageNo=2(?:&|$)/.test(u)) {
            return jsonRes({ data: feed.page2, hasNextPage: true });
        }
        return jsonRes({ data: feed.page1, hasNextPage: true });
    });
    return calls;
}

function rapidCount(env) {
    return (env.DB._tables.call_tally || []).find(row => row.provider === 'rapidapi')?.count ?? 0;
}

describe('fixtures tour events inside the two-call budget', () => {
    beforeEach(() => {
        resetQuotaStopStateForTests();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        delete globalThis.fetch;
        delete globalThis.caches;
        vi.restoreAllMocks();
    });

    it('keeps ATP Finals when the general feed is saturated, without an extra upstream call', async () => {
        const feed = saturatedFeed();
        const bare = envFor();
        const bareCalls = installFetch(feed);
        const saturated = await worker.fetch(new Request('https://example.test/api/fixtures?tour=ATP'), bare);
        const saturatedBody = await saturated.json();
        expect(saturated.status).toBe(200);
        expect(saturatedBody.ok).toBe(true);
        expect(bareCalls).toHaveLength(0);
        expect(bareCalls.every(url => url.includes('/atp/fixtures?') || url.includes('/atp/fixtures/'))).toBe(true);
        expect(bareCalls.some(url => /pageNo=1/.test(url))).toBe(false);
        expect(bareCalls.some(url => /pageNo=2/.test(url))).toBe(false);
        expect(bareCalls.some(url => url.includes('/fixtures/tournament/'))).toBe(false);
        expect(bareCalls.some(url => url.includes('/tournament/calendar'))).toBe(false);
        expect(saturatedBody.data.some(row => row.tournamentName === 'Nitto ATP Finals')).toBe(false);
        expect(saturatedBody.data.some(row => row.matchKey === '12' || row.matchKey === '13')).toBe(false);
        expect(rapidCount(bare)).toBe(0);

        const stored = envFor();
        const now = new Date().toISOString();
        await rememberTournaments(stored, 'ATP', [
            { id: 42, name: 'Test Open', tier: 'ATP 250', date: now },
            { id: 77, name: 'Lyon Challenger', tier: 'Challenger 75', date: now },
            { id: Number(FINALS_ID), name: 'Nitto ATP Finals', tier: 'Finals', date: now },
        ]);
        await rememberFixtures(stored, 'ATP', [
            { matchKey: '11', tournamentKey: FINALS_ID, tournamentName: 'Nitto ATP Finals', tier: 'tour', date: '2026-11-16', startsAtUtc: '2026-11-16T18:00:00.000Z', status: 'Not Started' },
            { matchKey: '12', tournamentKey: FINALS_ID, tournamentName: 'Nitto ATP Finals', tier: 'tour', date: '2026-11-16', startsAtUtc: '2026-11-16T18:00:00.000Z', status: 'Not Started' },
            { matchKey: '13', tournamentKey: FINALS_ID, tournamentName: 'Nitto ATP Finals', tier: 'tour', date: '2026-11-16', startsAtUtc: '2026-11-16T18:00:00.000Z', status: 'Not Started' },
            { matchKey: '21', tournamentKey: '77', tournamentName: 'Lyon Challenger', tier: 'challenger', date: '2026-11-16', startsAtUtc: '2026-11-16T18:00:00.000Z', status: 'Not Started' },
            { matchKey: '31', tournamentKey: '88', tournamentName: 'ITF', tier: 'itf', date: '2026-11-16', startsAtUtc: '2026-11-16T18:00:00.000Z', status: 'Not Started' },
        ]);
        const calls = installFetch(feed);
        const res = await worker.fetch(new Request('https://example.test/api/fixtures?tour=ATP'), stored);
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.ok).toBe(true);
        expect(body.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T/);

        expect(Array.isArray(body.data)).toBe(true);

        expect(calls).toHaveLength(0);
        expect(rapidCount(stored)).toBe(0);
        expect(calls.filter(url => url.includes(`/fixtures/tournament/${FINALS_ID}`))).toHaveLength(0);
        expect(calls.filter(url => /pageNo=1/.test(url))).toHaveLength(0);
        expect(calls.some(url => /pageNo=2/.test(url))).toBe(false);
        expect(calls.some(url => url.includes('/fixtures/tournament/42'))).toBe(false);
        expect(calls.some(url => url.includes('/tournament/calendar'))).toBe(false);
    });

    async function expectBothGeneralPages(env) {
        const calls = installFetch(saturatedFeed());
        const res = await worker.fetch(new Request('https://example.test/api/fixtures?tour=ATP'), env);
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.ok).toBe(true);
        expect(calls).toHaveLength(0);
        expect(rapidCount(env)).toBe(0);
        expect(calls.filter(url => /pageNo=1/.test(url))).toHaveLength(0);
        expect(calls.filter(url => /pageNo=2/.test(url))).toHaveLength(0);
        expect(calls.some(url => url.includes('/fixtures/tournament/'))).toBe(false);
        expect(calls.some(url => url.includes('/tournament/calendar'))).toBe(false);
        expect(body.data.some(row => row.matchKey === '12' || row.matchKey === '13')).toBe(false);
    }

    function utcDaysAgo(days) {
        const when = new Date();
        when.setUTCHours(0, 0, 0, 0);
        when.setUTCDate(when.getUTCDate() - days);
        return when.toISOString();
    }

    it('does not spend a call on an event the calendar marks finished', async () => {
        const env = envFor();
        await rememberTournaments(env, 'ATP', [
            { id: 42, name: 'Paris', tier: 'ATP Masters 1000', date: new Date().toISOString(), finished: 1, status: 'completed' },
            { id: 43, name: 'Stockholm', tier: 'ATP 250', date: utcDaysAgo(6), status: 'finished' },
        ]);
        await expectBothGeneralPages(env);
    });

    it('does not target a non-Slam that started more than 8 days ago', async () => {
        const env = envFor();
        await rememberTournaments(env, 'ATP', [
            { id: 42, name: 'Paris', tier: 'ATP Masters 1000', date: utcDaysAgo(13) },
            { id: 43, name: 'Stockholm', tier: 'ATP 250', date: utcDaysAgo(9) },
        ]);
        await expectBothGeneralPages(env);
    });

    it('keeps a Slam inside 14 days on the first call and still stops at two', async () => {
        const env = envFor();
        await rememberTournaments(env, 'ATP', [
            { id: 9, name: 'US Open', tier: 'Grand Slam', rankId: 4, date: utcDaysAgo(12) },
        ]);
        const calls = installFetch(saturatedFeed());
        const res = await worker.fetch(new Request('https://example.test/api/fixtures?tour=ATP'), env);
        expect(res.status).toBe(200);
        expect(calls).toHaveLength(0);
        expect(rapidCount(env)).toBe(0);
        expect(calls.filter(url => url.includes('/fixtures/tournament/9'))).toHaveLength(0);
        expect(calls.filter(url => /pageNo=1/.test(url))).toHaveLength(0);
        expect(calls.some(url => /pageNo=2/.test(url))).toBe(false);
        expect(calls.some(url => url.includes('/tournament/calendar'))).toBe(false);
    });

    it('ignores a calendar copy older than 48h and uses both general pages', async () => {
        const env = envFor();
        await rememberTournaments(env, 'ATP', [
            { id: Number(FINALS_ID), name: 'Nitto ATP Finals', tier: 'Finals', date: new Date().toISOString() },
        ]);
        const stale = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
        for (const row of env.DB._tables.tournaments) row.fetched_at = stale;
        const year = new Date().getUTCFullYear();
        await env.TENNIS_CACHE.put(`tw:calendar-year:ATP:${year}`, JSON.stringify({
            data: { data: [{ id: Number(FINALS_ID), name: 'Nitto ATP Finals', tier: 'Finals', date: new Date().toISOString() }] },
            cachedAt: stale,
            stale: true,
        }));
        await expectBothGeneralPages(env);
    });
});
