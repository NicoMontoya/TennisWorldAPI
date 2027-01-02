// Shared scheduled-call limits. Each group claims its own D1 provider row.

export const FEED_LIMITS = Object.freeze({
    dailyCap: 50,
    scheduledTotal: 35,
    matchSchedule: 16,
    rankingsAndCalendars: 10,
    drawsAndResults: 9,
    liveScores: 13,
    spare: 2,
    liveReserve: 15,
});

export const MATCH_SCHEDULE_CAP = FEED_LIMITS.matchSchedule;
export const RANKINGS_CALENDAR_CAP = FEED_LIMITS.rankingsAndCalendars;
export const EVENT_RESULTS_CAP = FEED_LIMITS.drawsAndResults;
export const LIVE_SCORES_CAP = FEED_LIMITS.liveScores;
export const SPARE_CAP = FEED_LIMITS.spare;

export const GROUP_RANKINGS = 'rankings';
export const GROUP_EVENTS = 'events';
export const GROUP_LIVE = 'live';
export const GROUP_SCHEDULE = 'schedule';

export const BUSY_LIMITS = Object.freeze({
    matchSchedule: 24,
    rankingsAndCalendars: 8,
    drawsAndResults: 9,
    liveScores: 7,
    spare: 2,
});

export function groupCap(group, busy = false) {
    const limits = busy ? BUSY_LIMITS : FEED_LIMITS;
    if (group === GROUP_RANKINGS) return limits.rankingsAndCalendars;
    if (group === GROUP_EVENTS) return limits.drawsAndResults;
    if (group === GROUP_LIVE) return limits.liveScores;
    if (group === GROUP_SCHEDULE) return limits.matchSchedule;
    return 0;
}

function calendarRows(cached) {
    const data = cached?.data;
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.data)) return data.data;
    return [];
}

function finalHasWinner(payload) {
    return (payload?.rounds || []).some(round => {
        const named = /^final$/i.test(String(round?.round || '')) || Number(round?.roundId) === 12;
        return named && (round.matches || []).some(match => match?.winner && !match?.synthetic);
    });
}

async function eventInPlay(env, tour, item, now) {
    const { eventCoversDay } = await import('./eventLength.js');
    // An event starting within the next 24 h counts as in play, so the busy-week
    // split (schedule 24, live 7) starts the day before a busy week.
    const tomorrow = new Date(now.getTime() + 86_400_000);
    if (!eventCoversDay(item, now) && !eventCoversDay(item, tomorrow)) return false;
    const id = item?.id ?? item?.tournamentKey;
    try {
        const { readDraw } = await import('./d1Store.js');
        const saved = await readDraw(env, tour, id);
        if (finalHasWinner(saved?.payload)) return false;
    } catch { /* a missing draw still counts while the dates cover today */ }
    return true;
}

export async function tourEventsInPlay(env, now = new Date()) {
    const { readTournaments } = await import('./d1Store.js');
    const { cache } = await import('./cache.js');
    const { fixtureTier } = await import('./transforms/fixtureTier.js');
    let count = 0;
    for (const tour of ['ATP', 'WTA']) {
        const seen = new Set();
        const rows = [];
        try {
            const saved = await readTournaments(env, tour);
            if (saved?.rows) rows.push(...saved.rows);
        } catch { /* stored calendar only */ }
        const year = now.getUTCFullYear();
        for (const y of [year - 1, year, year + 1]) {
            try { rows.push(...calendarRows(await cache.get(env, 'calendar-year', tour, String(y)))); } catch { /* stored calendar only */ }
        }
        for (const item of rows) {
            const id = item?.id ?? item?.tournamentKey;
            if (id == null || id === '' || seen.has(String(id))) continue;
            const tier = fixtureTier({
                tournamentName: item?.name || item?.tournamentName,
                rankName: item?.tier || item?.rank?.name,
                rankId: item?.rankId ?? item?.rank?.id,
            });
            if (tier !== 'tour') continue;
            if (!(await eventInPlay(env, tour, item, now))) continue;
            seen.add(String(id));
            count += 1;
        }
    }
    return count;
}

export async function busyWeek(env, now = new Date()) {
    return (await tourEventsInPlay(env, now)) > 4;
}

export async function activeGroupCap(env, group, now = new Date()) {
    return groupCap(group, await busyWeek(env, now));
}

export function groupProvider(group) {
    return `rapidapi-${group}`;
}

const PRIORITY = [GROUP_SCHEDULE, GROUP_LIVE, GROUP_EVENTS, GROUP_RANKINGS];

export function higherPriorityGroups(group) {
    const idx = PRIORITY.indexOf(group);
    if (idx <= 0) return [];
    return PRIORITY.slice(0, idx);
}

export function createCallBudget(limit) {
    const cap = Math.max(0, Math.floor(Number(limit) || 0));
    let used = 0;
    return {
        get used() { return used; },
        get left() { return Math.max(0, cap - used); },
        canSpend(n = 1) {
            return used + Math.max(0, Math.floor(Number(n) || 0)) <= cap;
        },
        spend(n = 1) {
            const count = Math.max(0, Math.floor(Number(n) || 0));
            used += count;
            return used;
        },
        refund(n = 1) {
            const count = Math.max(0, Math.floor(Number(n) || 0));
            used = Math.max(0, used - count);
            return used;
        },
    };
}

const FETCH_KEY = 'cron-fetched';

export async function markFetched(env, kind, key, day) {
    if (!env?.TENNIS_CACHE || !kind || !key || !day) return;
    const id = `${FETCH_KEY}:${day}:${kind}:${key}`;
    try {
        await env.TENNIS_CACHE.put(`tw:${id}`, JSON.stringify({ day, kind, key }), {
            expirationTtl: 36 * 60 * 60,
        });
    } catch { /* marker is best-effort */ }
}

export async function alreadyFetched(env, kind, key, day) {
    if (!env?.TENNIS_CACHE || !kind || !key || !day) return false;
    try {
        const raw = await env.TENNIS_CACHE.get(`tw:${FETCH_KEY}:${day}:${kind}:${key}`, { type: 'json' });
        return raw?.day === day;
    } catch {
        return false;
    }
}
