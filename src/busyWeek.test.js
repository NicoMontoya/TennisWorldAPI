import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryD1 } from './d1Memory.js';
import { rememberDraw, rememberTournaments } from './d1Store.js';
import {
    BUSY_LIMITS,
    FEED_LIMITS,
    GROUP_EVENTS,
    GROUP_LIVE,
    GROUP_RANKINGS,
    GROUP_SCHEDULE,
    activeGroupCap,
    tourEventsInPlay,
} from './feedBudget.js';
import { claimRapidSlot } from './upstreamClass.js';
import { planLiveSlots } from './liveRefresh.js';

function installCaches() {
    globalThis.caches = {
        default: {
            async match() { return undefined; },
            async put() {},
            async delete() { return true; },
        },
    };
}

function mockEnv() {
    const store = new Map();
    return {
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
            async put(key, value) { store.set(key, String(value)); },
            async delete(key) { store.delete(key); },
        },
    };
}

function event(id, date) {
    return { id, name: `Tour ${id}`, tier: 'ATP 250', date };
}

beforeEach(() => {
    installCaches();
});

afterEach(() => {
    delete globalThis.caches;
    vi.restoreAllMocks();
});

describe('busy week feed limits', () => {
    it('keeps the normal split when four or fewer tour events are in play', async () => {
        const env = mockEnv();
        const now = new Date('2026-01-20T12:00:00.000Z');
        await rememberTournaments(env, 'ATP', [
            event(1, '2026-01-19T00:00:00.000Z'),
            event(2, '2026-01-19T00:00:00.000Z'),
            event(3, '2026-01-25T00:00:00.000Z'),
        ], { replace: true });
        await rememberTournaments(env, 'WTA', [
            event(11, '2026-01-19T00:00:00.000Z'),
            event(12, '2026-01-19T00:00:00.000Z'),
        ], { replace: true });
        expect(await tourEventsInPlay(env, now)).toBe(4);
        expect(await activeGroupCap(env, GROUP_SCHEDULE, now)).toBe(FEED_LIMITS.matchSchedule);
        expect(await activeGroupCap(env, GROUP_LIVE, now)).toBe(13);
        expect(await activeGroupCap(env, GROUP_EVENTS, now)).toBe(9);
        expect(await activeGroupCap(env, GROUP_RANKINGS, now)).toBe(10);
    });

    it('switches the split while more than four tour events are in play', async () => {
        const env = mockEnv();
        const now = new Date('2026-01-20T12:00:00.000Z');
        await rememberTournaments(env, 'ATP', [
            event(1, '2026-01-19T00:00:00.000Z'),
            event(2, '2026-01-19T00:00:00.000Z'),
            event(3, '2026-01-19T00:00:00.000Z'),
        ], { replace: true });
        await rememberTournaments(env, 'WTA', [
            event(11, '2026-01-19T00:00:00.000Z'),
            event(12, '2026-01-19T00:00:00.000Z'),
        ], { replace: true });
        expect(await tourEventsInPlay(env, now)).toBe(5);
        expect(await activeGroupCap(env, GROUP_SCHEDULE, now)).toBe(BUSY_LIMITS.matchSchedule);
        expect(await activeGroupCap(env, GROUP_LIVE, now)).toBe(7);
        expect(await activeGroupCap(env, GROUP_EVENTS, now)).toBe(9);
        expect(await activeGroupCap(env, GROUP_RANKINGS, now)).toBe(8);

        const day = Date.UTC(2026, 0, 20);
        const slots = planLiveSlots([{ start: day + 9 * 3600000, end: day + 21 * 3600000 }], 7);
        expect(slots).toHaveLength(7);
        expect(new Date(slots[slots.length - 1]).toISOString()).toBe('2026-01-20T21:00:00.000Z');
    });

    it('never lets the scheduled total pass 48 when the week changes mid day', async () => {
        const env = mockEnv();
        const morning = new Date('2026-01-20T08:00:00.000Z');
        await rememberTournaments(env, 'ATP', [
            event(1, '2026-01-19T00:00:00.000Z'),
            event(2, '2026-01-19T00:00:00.000Z'),
        ], { replace: true });
        await rememberTournaments(env, 'WTA', [
            event(11, '2026-01-19T00:00:00.000Z'),
            event(12, '2026-01-19T00:00:00.000Z'),
        ], { replace: true });

        const scheduled = (group, when) => ({
            ...env,
            UPSTREAM_CLASS: 'scheduled',
            UPSTREAM_GROUP: group,
            UPSTREAM_NOW: when,
        });
        for (let i = 0; i < 13; i++) await claimRapidSlot(scheduled(GROUP_LIVE, morning));
        for (let i = 0; i < 10; i++) await claimRapidSlot(scheduled(GROUP_RANKINGS, morning));

        const afternoon = new Date('2026-01-20T16:00:00.000Z');
        await rememberTournaments(env, 'ATP', [
            event(1, '2026-01-19T00:00:00.000Z'),
            event(2, '2026-01-19T00:00:00.000Z'),
            event(3, '2026-01-19T00:00:00.000Z'),
        ], { replace: true });
        await rememberTournaments(env, 'WTA', [
            event(11, '2026-01-19T00:00:00.000Z'),
            event(12, '2026-01-19T00:00:00.000Z'),
            event(13, '2026-01-19T00:00:00.000Z'),
        ], { replace: true });
        expect(await tourEventsInPlay(env, afternoon)).toBe(6);
        await expect(claimRapidSlot(scheduled(GROUP_LIVE, afternoon))).rejects.toThrow();
        await expect(claimRapidSlot(scheduled(GROUP_RANKINGS, afternoon))).rejects.toThrow();

        let scheduleClaims = 0;
        for (let i = 0; i < 30; i++) {
            try {
                await claimRapidSlot(scheduled(GROUP_SCHEDULE, afternoon));
                scheduleClaims += 1;
            } catch {
                break;
            }
        }
        expect(scheduleClaims).toBeLessThanOrEqual(24);
        const day = afternoon.toISOString().slice(0, 10);
        const total = (env.DB._tables.call_tally || [])
            .filter(row => row.utc_day === day && String(row.provider).startsWith('rapidapi-'))
            .reduce((sum, row) => sum + Number(row.count || 0), 0);
        expect(total).toBeLessThanOrEqual(48);
        const hard = (env.DB._tables.call_tally || []).find(row => row.provider === 'rapidapi' && row.utc_day === day);
        expect(Number(hard?.count || 0)).toBeLessThanOrEqual(50);
    });

    it('counts the January 2027 calendar with real event lengths', async () => {
        const env = mockEnv();
        const T = (id, name, tier, d) => ({ id, name, tier, date: `${d}T00:00:00.000Z` });
        const slate = {
            ATP: [
                T(1, 'United Cup', 'ATP 250', '2027-01-01'),
                T(2, 'Brisbane International', 'ATP 250', '2027-01-03'),
                T(3, 'Hong Kong Open', 'ATP 250', '2027-01-03'),
                T(4, 'Adelaide International', 'ATP 250', '2027-01-10'),
                T(5, 'ASB Classic Auckland', 'ATP 250', '2027-01-10'),
                T(6, 'Australian Open', 'Grand Slam', '2027-01-17'),
            ],
            WTA: [
                T(12, 'Brisbane International', 'WTA 500', '2027-01-03'),
                T(13, 'ASB Classic Auckland', 'WTA 250', '2027-01-03'),
                T(14, 'Adelaide International', 'WTA 500', '2027-01-10'),
                T(15, 'Hobart International', 'WTA 250', '2027-01-10'),
                T(16, 'Australian Open', 'Grand Slam', '2027-01-17'),
            ],
        };
        await rememberTournaments(env, 'ATP', slate.ATP, { replace: true, year: '2027' });
        await rememberTournaments(env, 'WTA', slate.WTA, { replace: true, year: '2027' });

        const counts = {};
        for (let day = 1; day <= 31; day++) {
            const now = new Date(Date.UTC(2027, 0, day, 12, 0, 0));
            counts[day] = await tourEventsInPlay(env, now);
        }
        expect(counts[6]).toBe(5);
        expect(counts[12]).toBe(4);
        expect(counts[13]).toBe(4);
        expect(counts[14]).toBe(4);
        expect(counts[19]).toBe(2);
        expect(counts[31]).toBe(2);
        expect(await activeGroupCap(env, GROUP_LIVE, new Date('2027-01-06T12:00:00.000Z'))).toBe(7);
        expect(await activeGroupCap(env, GROUP_LIVE, new Date('2027-01-12T12:00:00.000Z'))).toBe(13);

        const final = {
            rounds: [{ round: 'Final', roundId: 12, matches: [{ winner: 'player1' }] }],
        };
        for (const [tour, id] of [['ATP', '4'], ['ATP', '5'], ['WTA', '14'], ['WTA', '15']]) {
            await rememberDraw(env, tour, id, final);
        }
        expect(await tourEventsInPlay(env, new Date('2027-01-17T12:00:00.000Z'))).toBe(2);
    });
});

describe('busy week starts the day before', () => {
    it('events starting within the next 24 h count toward the busy split', async () => {
        const env = mockEnv();
        const now = new Date('2026-01-18T12:00:00.000Z');
        await rememberTournaments(env, 'ATP', [1, 2, 3].map(id => event(id, '2026-01-19T00:00:00.000Z')), { replace: true });
        await rememberTournaments(env, 'WTA', [11, 12].map(id => event(id, '2026-01-19T00:00:00.000Z')), { replace: true });
        expect(await tourEventsInPlay(env, now)).toBe(5);
        expect(await activeGroupCap(env, GROUP_LIVE, now)).toBe(7);
        expect(await activeGroupCap(env, GROUP_SCHEDULE, now)).toBe(BUSY_LIMITS.matchSchedule);
    });
    it('events starting more than 24 h ahead do not count', async () => {
        const env = mockEnv();
        const now = new Date('2026-01-17T12:00:00.000Z');
        await rememberTournaments(env, 'ATP', [1, 2, 3].map(id => event(id, '2026-01-19T00:00:00.000Z')), { replace: true });
        await rememberTournaments(env, 'WTA', [11, 12].map(id => event(id, '2026-01-19T00:00:00.000Z')), { replace: true });
        expect(await tourEventsInPlay(env, now)).toBe(0);
        expect(await activeGroupCap(env, GROUP_LIVE, now)).toBe(13);
    });
});
