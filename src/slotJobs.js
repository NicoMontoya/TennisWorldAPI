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

export async function earlierSlotJobs(env, group, when) {
    const at = when instanceof Date ? when : new Date(when);
    const day = slotStamp(at).slice(0, 10);
    const current = at.getTime();
    const out = [];
    for (const hour of SLOT_HOURS) {
        const stamp = `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`;
        if (Date.parse(stamp) >= current) break;
        const data = await readSlotJobs(env, group, new Date(stamp));
        if (data) out.push({ slot: stamp, ...data });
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
