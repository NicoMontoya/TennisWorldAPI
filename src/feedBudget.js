// Shared scheduled-call limits. Match-schedule refresh (#40) reads the same
// numbers. Live scores keep the remaining daily calls.
export const FEED_LIMITS = Object.freeze({
    dailyCap: 50,
    scheduledTotal: 35,
    matchSchedule: 16,
    rankingsAndCalendars: 10,
    drawsAndResults: 9,
    liveReserve: 15,
});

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
