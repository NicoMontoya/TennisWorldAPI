import { cache } from './cache.js';
import { rapidAPI } from './apiClient.js';
import { readStandings, rememberStandings, rememberTournaments } from './d1Store.js';
import { mapStandings } from './routes/standings.js';
import { seedRankSnapshots } from './routes/playerRankHistory.js';
import { calendarYearsToWarm, refreshCalendarYear } from './calendarYear.js';
import {
    FEED_LIMITS,
    GROUP_RANKINGS,
    activeGroupCap,
    createCallBudget,
    markFetched,
    alreadyFetched,
} from './feedBudget.js';
import { TTL } from './config.js';
import { isHeldMarker } from './quotaStop.js';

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

export function resetCronDay(state, day) {
    const next = state && typeof state === 'object' ? { ...state } : {};
    if (next.callDay === day) return next;
    next.callDay = day;
    next.rankCalls = 0;
    next.drawCalls = 0;
    return next;
}

async function writeCronState(env, state) {
    try {
        await cache.set(env, CRON_STATE_TTL, state, CRON_STATE_KEY, { skipStale: true });
    } catch { /* schedule marker is best-effort */ }
}

// Cron days are UTC. January 1–7 inclusive is the first UTC week of the new
// year: Friday and Saturday still fall before the first Wednesday/Thursday
// current-year slots (Jan 6/7 in 2027), so those next-year pulls would
// otherwise request the following season and leave the new year unrefreshed.
// After January 7, Friday and Saturday resume next-year warm-up.
export function isJanuaryFirstUtcWeek(when) {
    return when.getUTCMonth() === 0 && when.getUTCDate() >= 1 && when.getUTCDate() <= 7;
}

function plannedItem(when) {
    const dow = when.getUTCDay();
    if (dow === 1) return { kind: 'rankings', tour: 'ATP' };
    if (dow === 2) return { kind: 'rankings', tour: 'WTA' };
    if (dow === 3) return { kind: 'calendar', tour: 'ATP', which: 'current' };
    if (dow === 4) return { kind: 'calendar', tour: 'WTA', which: 'current' };
    const nextOrCurrent = isJanuaryFirstUtcWeek(when) ? 'current' : 'next';
    if (dow === 5) return { kind: 'calendar', tour: 'ATP', which: nextOrCurrent };
    if (dow === 6) return { kind: 'calendar', tour: 'WTA', which: nextOrCurrent };
    return null;
}

const PROGRESS_TTL = 3 * 24 * 60 * 60;

function progressKey(kind, tour, year) {
    return year ? ['cron-pull', kind, tour, String(year)] : ['cron-pull', kind, tour];
}

async function readProgress(env, kind, tour, year, now) {
    try {
        const hit = await cache.get(env, ...progressKey(kind, tour, year));
        const data = hit?.data;
        if (!data || typeof data !== 'object') return null;
        const started = Date.parse(data.startedAt || '');
        if (!Number.isFinite(started) || now.getTime() - started > PROGRESS_TTL * 1000) return null;
        return data;
    } catch {
        return null;
    }
}

async function writeProgress(env, kind, tour, year, data) {
    try {
        await cache.set(env, PROGRESS_TTL, data, ...progressKey(kind, tour, year), { skipStale: true });
    } catch { /* progress is best-effort */ }
}

async function clearProgress(env, kind, tour, year) {
    try { await cache.invalidate(env, ...progressKey(kind, tour, year)); } catch { /* next complete pull replaces the list */ }
}

function pageDate(rows) {
    for (const row of rows || []) {
        if (row?.date) return String(row.date);
    }
    return '';
}

async function pullCalendarPages(env, tour, year, budget, day, now = new Date()) {
    if (await alreadyFetched(env, 'calendar', `${tour}:${year}`, day)) {
        return { data: [], skipped: true };
    }
    const kept = await readProgress(env, 'calendar', tour, year, now);
    const all = Array.isArray(kept?.rows) ? kept.rows.slice() : [];
    let pageNo = Number(kept?.nextPage) > 0 ? Number(kept.nextPage) : 1;
    const startedAt = kept?.startedAt || now.toISOString();
    for (; pageNo <= 8; pageNo++) {
        if (!budget.canSpend(1)) {
            await writeProgress(env, 'calendar', tour, year, { rows: all, nextPage: pageNo, startedAt });
            throw new Error('pull incomplete: out of calls');
        }
        budget.spend(1);
        let json;
        try {
            json = await rapidAPI.calendarPage(env, tour, year, pageNo);
        } catch (err) {
            if (isHeldMarker(err)) {
                budget.refund(1);
                throw err;
            }
            await writeProgress(env, 'calendar', tour, year, { rows: all, nextPage: pageNo, startedAt });
            err.callsSpent = true;
            throw err;
        }
        const page = json?.data || [];
        if (!page.length) break;
        all.push(...page);
    }
    await clearProgress(env, 'calendar', tour, year);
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

async function pullRankingsPages(env, tour, budget, now = new Date()) {
    const kept = await readProgress(env, 'rankings', tour, '', now);
    let rows = Array.isArray(kept?.rows) ? kept.rows.slice() : [];
    let pageNo = Number(kept?.nextPage) > 0 ? Number(kept.nextPage) : 1;
    let rankingDate = kept?.rankingDate || '';
    const startedAt = kept?.startedAt || now.toISOString();
    const byPos = new Map();
    for (const item of rows) if (item?.position != null) byPos.set(item.position, item);

    const interrupt = async (nextPage) => {
        await writeProgress(env, 'rankings', tour, '', {
            rows: [...byPos.values()],
            nextPage,
            rankingDate,
            startedAt,
        });
    };

    for (; pageNo <= 10; pageNo++) {
        if (!budget.canSpend(1)) {
            await interrupt(pageNo);
            throw new Error('pull incomplete: out of calls');
        }
        budget.spend(1);
        let json;
        try {
            json = await rapidAPI.rankingsPage(env, tour, pageNo, 200);
        } catch (err) {
            if (isHeldMarker(err)) {
                budget.refund(1);
                throw err;
            }
            await interrupt(pageNo);
            err.callsSpent = true;
            throw err;
        }
        const items = json?.data || [];
        if (!items.length) break;
        const date = pageDate(items);
        if (rankingDate && date && date !== rankingDate) {
            byPos.clear();
            rankingDate = date;
            pageNo = 0;
            continue;
        }
        if (!rankingDate && date) rankingDate = date;
        const before = byPos.size;
        for (const it of items) if (it.position != null) byPos.set(it.position, it);
        if (byPos.size === before) break;
    }
    await clearProgress(env, 'rankings', tour, '');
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
    const state = resetCronDay(await readCronState(env), day);
    const rankBudget = createCallBudget(await activeGroupCap(env, GROUP_RANKINGS, when));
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
                const raw = await pullRankingsPages(env, item.tour, rankBudget, when);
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
                const page = await pullCalendarPages(env, item.tour, year, rankBudget, day, when);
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

    await writeCronState(env, state);
    console.log('[cron] KV refresh complete:', results.join(' | '));
    return results;
}

// Kept so older imports of the calendar refresh helper still resolve.
export { refreshCalendarYear };
