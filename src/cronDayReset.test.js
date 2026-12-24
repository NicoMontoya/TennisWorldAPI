import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { handleScheduled } from './index.js';
import { createSqliteD1 } from './sqliteD1.js';

const calendarPage = vi.fn();
const rankingsPage = vi.fn();
const tournamentResults = vi.fn();
const tournamentFixtures = vi.fn();
const tournamentInfo = vi.fn();

vi.mock('./apiClient.js', async (importOriginal) => {
    const orig = await importOriginal();
    return {
        ...orig,
        rapidAPI: {
            ...orig.rapidAPI,
            calendarPage: (...args) => calendarPage(...args),
            rankingsPage: (...args) => rankingsPage(...args),
            tournamentResults: (...args) => tournamentResults(...args),
            tournamentFixtures: (...args) => tournamentFixtures(...args),
            tournamentInfo: (...args) => tournamentInfo(...args),
        },
    };
});

function mockEnv(db) {
    const store = new Map();
    return {
        D1_DAILY_WRITE_BUDGET: '20000',
        DB: db,
        TENNIS_CACHE: {
            async get(key, type) {
                const raw = store.get(key);
                if (raw === undefined) return null;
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

beforeEach(() => {
    vi.useFakeTimers();
    globalThis.caches = {
        default: {
            async match() { return undefined; },
            async put() {},
            async delete() { return true; },
        },
    };
    calendarPage.mockReset();
    rankingsPage.mockReset();
    tournamentResults.mockReset();
    tournamentFixtures.mockReset();
    tournamentInfo.mockReset();
    calendarPage.mockImplementation(async (_env, _tour, _year, pageNo) => {
        if (Number(pageNo) > 1) return { data: [] };
        return { data: [{ id: 1, name: 'Open', tier: 'ATP 250', date: '2027-01-04T00:00:00.000Z' }] };
    });
    rankingsPage.mockImplementation(async (_env, _tour, pageNo) => {
        if (Number(pageNo) > 1) return { data: [] };
        return { data: [{ position: 1, point: 10, date: '2027-01-04', player: { id: 1, name: 'Ada' } }] };
    });
    tournamentResults.mockResolvedValue({ data: { singles: [] } });
    tournamentFixtures.mockResolvedValue({ data: [] });
    tournamentInfo.mockResolvedValue({ data: { name: 'Open' } });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    vi.useRealTimers();
    delete globalThis.caches;
    vi.restoreAllMocks();
});

describe('scheduled day budget', () => {
    it('fetches each day of planned work within that day of budget', async () => {
        const env = mockEnv(createSqliteD1(join(process.cwd(), 'migrations')));
        const days = [
            ['2027-01-04T00:00:00.000Z', 'rankings', 'ATP'],
            ['2027-01-05T00:00:00.000Z', 'rankings', 'WTA'],
            ['2027-01-06T00:00:00.000Z', 'calendar', 'ATP'],
            ['2027-01-07T00:00:00.000Z', 'calendar', 'WTA'],
            ['2027-01-08T00:00:00.000Z', 'calendar', 'ATP'],
            ['2027-01-09T00:00:00.000Z', 'calendar', 'WTA'],
        ];
        for (const [iso, kind, tour] of days) {
            rankingsPage.mockClear();
            calendarPage.mockClear();
            vi.setSystemTime(new Date(iso));
            await handleScheduled(env, { scheduledTime: Date.parse(iso) });
            const calls = kind === 'rankings' ? rankingsPage.mock.calls : calendarPage.mock.calls;
            expect(calls.some(args => args[1] === tour), `${iso} ${kind} ${tour}`).toBe(true);
            expect(rankingsPage.mock.calls.length + calendarPage.mock.calls.length).toBeLessThanOrEqual(10);
        }
    });
});
