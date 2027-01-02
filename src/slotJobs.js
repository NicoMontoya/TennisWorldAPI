// Persist each scheduled slot's chosen jobs so a re-fire of that slot
// selects the same list, and later slots can prefer events chosen least
// recently. Keys use the slot instant, not wall-clock freshness.

import { cache } from './cache.js';

const SLOT_JOBS_TTL = 36 * 60 * 60;
const SLOT_HOURS = [0, 6, 12, 18];

export function slotStamp(when) {
    const at = when instanceof Date ? when : new Date(when);
    return at.toISOString();
}

export function slotWhen(env, now) {
    if (env?.UPSTREAM_NOW instanceof Date) return env.UPSTREAM_NOW;
    if (now instanceof Date) return now;
    return new Date(now);
}

export async function readSlotJobs(env, group, when) {
    try {
        const hit = await cache.get(env, 'cron-slot-jobs', group, slotStamp(when));
        return hit?.data && typeof hit.data === 'object' ? hit.data : null;
    } catch {
        return null;
    }
}

export async function writeSlotJobs(env, group, when, data) {
    try {
        await cache.set(
            env,
            SLOT_JOBS_TTL,
            data,
            'cron-slot-jobs',
            group,
            slotStamp(when),
            { skipStale: true },
        );
    } catch { /* slot list is best-effort */ }
}

function utcDayOffset(when, days) {
    const at = when instanceof Date ? when : new Date(when);
    return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + days))
        .toISOString()
        .slice(0, 10);
}

export async function earlierSlotJobs(env, group, when) {
    const at = when instanceof Date ? when : new Date(when);
    const current = at.getTime();
    const days = [utcDayOffset(at, -1), slotStamp(at).slice(0, 10)];
    const out = [];
    for (const day of days) {
        for (const hour of SLOT_HOURS) {
            const stamp = `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`;
            if (Date.parse(stamp) >= current) continue;
            const data = await readSlotJobs(env, group, new Date(stamp));
            if (data) out.push({ slot: stamp, ...data });
        }
    }
    return out;
}

export function lastChosenSlot(earlier, tour, id) {
    const key = `${tour}:${id}`;
    let last = '';
    for (const slot of earlier || []) {
        for (const job of slot.jobs || []) {
            if (job?.general) continue;
            if (`${job.tour}:${job.id}` === key) last = slot.slot;
        }
    }
    return last;
}

export function chosenCount(earlier, tour, id) {
    const key = `${tour}:${id}`;
    let count = 0;
    for (const slot of earlier || []) {
        for (const job of slot.jobs || []) {
            if (job?.general) continue;
            if (`${job.tour}:${job.id}` === key) count += 1;
        }
    }
    return count;
}
