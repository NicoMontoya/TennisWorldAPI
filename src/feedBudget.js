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

export function groupCap(group) {
    if (group === GROUP_RANKINGS) return RANKINGS_CALENDAR_CAP;
    if (group === GROUP_EVENTS) return EVENT_RESULTS_CAP;
    if (group === GROUP_LIVE) return LIVE_SCORES_CAP;
    if (group === GROUP_SCHEDULE) return MATCH_SCHEDULE_CAP;
    return 0;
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
