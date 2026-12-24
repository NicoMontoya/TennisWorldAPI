import { cache } from './cache.js';
import { rapidAPI } from './apiClient.js';
import { readStandings, rememberStandings, rememberTournaments } from './d1Store.js';
import { mapStandings } from './routes/standings.js';
import { seedRankSnapshots } from './routes/playerRankHistory.js';
import { calendarYearsToWarm, refreshCalendarYear } from './calendarYear.js';
import { warmWeekDraws } from './cronDraws.js';
import {
    FEED_LIMITS,
    createCallBudget,
    markFetched,
    alreadyFetched,
} from './feedBudget.js';
import { TTL } from './config.js';

export const RANK_SEED_UTC_HOUR = 12;
const CRON_STATE_KEY = 'cron-schedule';
const CRON_STATE_TTL = 21 * 24 * 60 * 60;

function utcDay(when) {
    return when.toISOString().slice(0, 10);
}

async function readCronState(env) {
    try {
        const cached = await cache.get(env, CRON_STATE_KEY);
        return cached?.data && typeof cached.data === 'object' ? cached.data : {};
    } catch {
        return {};
    }
}

async function writeCronState(env, state) {
    try {
        await cache.set(env, CRON_STATE_TTL, state, CRON_STATE_KEY, { skipStale: true });
    } catch { /* schedule marker is best-effort */ }
}

function plannedItem(when) {
    const dow = when.getUTCDay();
    if (dow === 1) return { kind: 'rankings', tour: 'ATP' };
    if (dow === 2) return { kind: 'rankings', tour: 'WTA' };
    if (dow === 3) return { kind: 'calendar', tour: 'ATP', which: 'current' };
    if (dow === 4) return { kind: 'calendar', tour: 'WTA', which: 'current' };
    if (dow === 5) return { kind: 'calendar', tour: 'ATP', which: 'next' };
    if (dow === 6) return { kind: 'calendar', tour: 'WTA', which: 'next' };
    return null;
}

async function pullCalendarPages(env, tour, year, budget, day) {
    if (await alreadyFetched(env, 'calendar', `${tour}:${year}`, day)) {
        return { data: [], skipped: true };
    }
    const all = [];
    for (let pageNo = 1; pageNo <= 8; pageNo++) {
        if (!budget.canSpend(1)) throw new Error('pull incomplete: out of calls');
        budget.spend(1);
        let json;
        try {
            json = await rapidAPI.calendarPage(env, tour, year, pageNo);
        } catch (err) {
            err.callsSpent = true;
            throw err;
        }
        const page = json?.data || [];
        if (!page.length) break;
        all.push(...page);
    }
    await markFetched(env, 'calendar', `${tour}:${year}`, day);
    return { data: all };
}

async function storeCalendarPull(env, tour, year, rows) {
    if (!rows.length) return;
    try {
        await rememberTournaments(env, tour, rows, { replace: true, year: String(year) });
    } catch { /* last-good is best-effort */ }
    await cache.set(env, 24 * 60 * 60, { data: rows }, 'calendar-year', tour, String(year));
}

async function pullRankingsPages(env, tour, budget) {
    const byPos = new Map();
    for (let pageNo = 1; pageNo <= 10; pageNo++) {
        if (!budget.canSpend(1)) throw new Error('pull incomplete: out of calls');
        budget.spend(1);
        let json;
        try {
            json = await rapidAPI.rankingsPage(env, tour, pageNo, 200);
        } catch (err) {
            err.callsSpent = true;
            throw err;
        }
        const items = json?.data || [];
        if (!items.length) break;
        const before = byPos.size;
        for (const it of items) if (it.position != null) byPos.set(it.position, it);
        if (byPos.size === before) break;
    }
    return { data: [...byPos.values()] };
}

async function storeRankings(env, tour, raw) {
    const allItems = raw?.data || [];
    const latestDate = allItems.reduce((best, i) => {
        if (!i.date) return best;
        return !best || i.date > best ? i.date : best;
    }, '');
    const items = latestDate ? allItems.filter(i => i.date === latestDate) : allItems;
    const data = mapStandings(items, tour);
    try { await rememberStandings(env, tour, data, { replace: true }); } catch { /* last-good is best-effort */ }
    await cache.set(env, TTL.standings, data, 'standings2', tour);
    return data;
}

async function cachedStandings(env, tour) {
    const cached = await cache.get(env, 'standings2', tour);
    if (Array.isArray(cached?.data)) return cached.data;
    const saved = await readStandings(env, tour);
    return saved?.rows || [];
}

export async function runScheduledRefresh(env, when) {
    const results = [];
    const day = utcDay(when);
    const state = await readCronState(env);
    if (state.callDay !== day) {
        state.callDay = day;
        state.rankCalls = 0;
        state.drawCalls = 0;
    }
    const rankBudget = createCallBudget(FEED_LIMITS.rankingsAndCalendars);
    rankBudget.spend(Number(state.rankCalls) || 0);
    const years = calendarYearsToWarm(when);
    const pending = Array.isArray(state.pending) ? state.pending.slice() : [];
    const planned = plannedItem(when);
    const planKey = planned ? `${day}:${planned.kind}:${planned.tour}:${planned.which || ''}` : '';
    const queue = [];
    if (pending.length && state.pendingDay !== day) queue.push(...pending);
    if (planned && state.planDone !== planKey) queue.push(planned);

    const work = queue;
    // Items already tried today wait for tomorrow. Keep them, or they are lost.
    const sameItem = (a, b) => a && b && a.kind === b.kind && a.tour === b.tour && a.which === b.which;
    const stillPending = pending.filter(item => !work.some(queued => sameItem(queued, item)));
    for (const item of work) {
        if (item.kind === 'rankings') {
            if (!rankBudget.canSpend(1)) {
                stillPending.push(item);
                continue;
            }
            try {
                const raw = await pullRankingsPages(env, item.tour, rankBudget);
                const data = await storeRankings(env, item.tour, raw);
                results.push(`standings:${item.tour}:ok`);
                if (when.getUTCHours() === RANK_SEED_UTC_HOUR && Array.isArray(data)) {
                    await seedRankSnapshots(env, item.tour, data.slice(0, 50));
                    results.push(`rank-seed:${item.tour}:ok`);
                }
            } catch (e) {
                stillPending.push(item);
                results.push(`standings:${item.tour}:err:${e.message}`);
            }
        } else if (item.kind === 'calendar') {
            const year = item.which === 'next' ? years[1] : years[0];
            if (!rankBudget.canSpend(1)) {
                stillPending.push(item);
                continue;
            }
            try {
                const page = await pullCalendarPages(env, item.tour, year, rankBudget, day);
                if (!page.skipped) await storeCalendarPull(env, item.tour, year, page.data);
                results.push(`calendar:${item.tour}:ok`);
            } catch (e) {
                stillPending.push(item);
                results.push(`calendar:${item.tour}:err:${e.message}`);
            }
        }
    }

    if (when.getUTCHours() === RANK_SEED_UTC_HOUR) {
        for (const tour of ['ATP', 'WTA']) {
            const data = await cachedStandings(env, tour);
            if (Array.isArray(data) && data.length) {
                await seedRankSnapshots(env, tour, data.slice(0, 50));
            }
        }
    }

    state.pending = stillPending;
    if (stillPending.length) state.pendingDay = day;
    state.rankCalls = rankBudget.used;
    if (planned && state.planDone !== planKey && !stillPending.some(item => item.kind === planned.kind && item.tour === planned.tour && item.which === planned.which)) {
        state.planDone = planKey;
    }

    const drawBudgetLeft = Math.max(0, FEED_LIMITS.drawsAndResults - (Number(state.drawCalls) || 0));
    const draws = await warmWeekDraws(env, when, drawBudgetLeft);
    state.drawCalls = (Number(state.drawCalls) || 0) + draws.used;
    results.push(`draws:${draws.used}`);
    await writeCronState(env, state);
    console.log('[cron] KV refresh complete:', results.join(' | '));
    return results;
}

// Kept so older imports of the calendar refresh helper still resolve.
export { refreshCalendarYear };
