import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { handleScheduled } from './index.js';
import { createSqliteD1 } from './sqliteD1.js';
import { rememberStandings, rememberTournaments } from './d1Store.js';

const rankingsPage = vi.fn();
const calendarPage = vi.fn();
const tournamentResults = vi.fn();
const tournamentFixtures = vi.fn();
const tournamentInfo = vi.fn();

vi.mock('./apiClient.js', async (importOriginal) => {
    const orig = await importOriginal();
    return {
        ...orig,
        rapidAPI: {
            ...orig.rapidAPI,
            rankingsPage: (...args) => rankingsPage(...args),
            calendarPage: (...args) => calendarPage(...args),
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
            _store: store,
        },
    };
}

function players(count, date) {
    return Array.from({ length: count }, (_, i) => ({
        playerKey: String(i + 1),
        rank: i + 1,
        name: `P${i + 1}`,
        points: 1,
        tour: 'ATP',
        rankingDate: date,
    }));
}

async function seedBusy(env) {
    const events = [1, 2, 3].map(id => ({
        id, name: `Tour ${id}`, tier: 'ATP 250', date: '2027-01-03T00:00:00.000Z',
    }));
    await rememberTournaments(env, 'ATP', events, { replace: true, year: '2027' });
    await rememberTournaments(env, 'WTA', [
        { id: 11, name: 'Tour 11', tier: 'WTA 250', date: '2027-01-03T00:00:00.000Z' },
        { id: 12, name: 'Tour 12', tier: 'WTA 250', date: '2027-01-03T00:00:00.000Z' },
    ], { replace: true, year: '2027' });
}

function feed(total, dateFor) {
    rankingsPage.mockImplementation(async (_env, tour, pageNo) => {
        const start = (Number(pageNo) - 1) * 200;
        const rows = [];
        for (let i = start; i < Math.min(start + 200, total); i++) {
            rows.push({
                position: i + 1,
                point: 5,
                date: dateFor(tour, Number(pageNo)),
                player: { id: (tour === 'WTA' ? 10000 : 0) + i + 1, name: `P${i + 1}` },
            });
        }
        return { data: rows };
    });
}

beforeEach(() => {
    vi.useFakeTimers();
    // Seed writes stamp fetched_at with Date.now(). The simulated pulls below
    // run in January 2027, so the clock must sit before that week or a later
    // wall time leaves the seed rows in place and doubles the standings count.
    vi.setSystemTime(new Date('2027-01-03T00:00:00.000Z'));
    globalThis.caches = {
        default: {
            async match() { return undefined; },
            async put() {},
            async delete() { return true; },
        },
    };
    rankingsPage.mockReset();
    calendarPage.mockReset();
    calendarPage.mockResolvedValue({ data: [] });
    tournamentResults.mockReset();
    tournamentFixtures.mockReset();
    tournamentInfo.mockReset();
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

describe('resumable rankings pulls', () => {
    it.each([1500, 1700, 2000])('finishes both tours within the week for %s players', async (total) => {
        const env = mockEnv(createSqliteD1(join(process.cwd(), 'migrations')));
        await seedBusy(env);
        await rememberStandings(env, 'ATP', players(total, '2027-01-04'), { replace: true });
        await rememberStandings(env, 'WTA', players(total, '2027-01-04').map(row => ({ ...row, tour: 'WTA' })), { replace: true });
        feed(total, () => '2027-01-04');
        const count = (tour) => env.DB._db.prepare('SELECT COUNT(*) n FROM standings WHERE tour = ?').get(tour).n;
        let previous = { ATP: count('ATP'), WTA: count('WTA') };

        for (let day = 4; day <= 10; day++) {
            rankingsPage.mockClear();
            const iso = `2027-01-${String(day).padStart(2, '0')}T00:00:00.000Z`;
            vi.setSystemTime(new Date(iso));
            await handleScheduled(env, { scheduledTime: Date.parse(iso) });
            expect(rankingsPage.mock.calls.length).toBeLessThanOrEqual(8);
            const now = { ATP: count('ATP'), WTA: count('WTA') };
            expect(now.ATP).toBeGreaterThanOrEqual(previous.ATP);
            expect(now.WTA).toBeGreaterThanOrEqual(previous.WTA);
            previous = now;
        }
        expect(count('ATP')).toBe(total);
        expect(count('WTA')).toBe(total);
    });

    it('keeps the stored list when a rankings page fails, then continues', async () => {
        const env = mockEnv(createSqliteD1(join(process.cwd(), 'migrations')));
        await seedBusy(env);
        await rememberStandings(env, 'ATP', players(1500, '2027-01-04'), { replace: true });
        let fail = true;
        rankingsPage.mockImplementation(async (_env, _tour, pageNo) => {
            if (fail && Number(pageNo) === 4) {
                fail = false;
                throw new Error('feed 500');
            }
            const start = (Number(pageNo) - 1) * 200;
            const rows = [];
            for (let i = start; i < Math.min(start + 200, 1500); i++) {
                rows.push({ position: i + 1, point: 5, date: '2027-01-04', player: { id: i + 1, name: `P${i + 1}` } });
            }
            return { data: rows };
        });
        const count = () => env.DB._db.prepare("SELECT COUNT(*) n FROM standings WHERE tour = 'ATP'").get().n;
        vi.setSystemTime(new Date('2027-01-04T00:00:00.000Z'));
        await handleScheduled(env, { scheduledTime: Date.parse('2027-01-04T00:00:00.000Z') });
        expect(count()).toBe(1500);
        vi.setSystemTime(new Date('2027-01-05T00:00:00.000Z'));
        await handleScheduled(env, { scheduledTime: Date.parse('2027-01-05T00:00:00.000Z') });
        expect(count()).toBe(1500);
        expect(rankingsPage.mock.calls.some(args => args[1] === 'ATP' && Number(args[2]) === 4)).toBe(true);
    });

    it('starts a rankings pull again when the ranking date changes', async () => {
        const env = mockEnv(createSqliteD1(join(process.cwd(), 'migrations')));
        await seedBusy(env);
        await rememberStandings(env, 'ATP', players(1700, '2027-01-04'), { replace: true });
        let date = '2027-01-04';
        feed(1700, () => date);
        vi.setSystemTime(new Date('2027-01-04T00:00:00.000Z'));
        await handleScheduled(env, { scheduledTime: Date.parse('2027-01-04T00:00:00.000Z') });
        date = '2027-01-11';
        rankingsPage.mockClear();
        vi.setSystemTime(new Date('2027-01-05T00:00:00.000Z'));
        await handleScheduled(env, { scheduledTime: Date.parse('2027-01-05T00:00:00.000Z') });
        expect(rankingsPage.mock.calls.some(args => args[1] === 'ATP' && Number(args[2]) === 1)).toBe(true);
    });
});
