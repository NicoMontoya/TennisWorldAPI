// Daily RapidAPI budget classes. The hard cap stays at the configured value.
// Public page requests never claim a slot. Live scores and results may claim
// only the results share. Scheduled refreshes may use the rest of the cap.

import { claimCallSlot, claimSlotMarker, readCallCount, releaseSlotMarker, slotMarkerProvider } from './callTally.js';
import { QuotaStopError, rapidDailyCallCap } from './quotaStop.js';
import { activeGroupCap, groupProvider, higherPriorityGroups } from './feedBudget.js';

export const UPSTREAM_PUBLIC = 'public';
export const UPSTREAM_RESULTS = 'results';
export const UPSTREAM_SCHEDULED = 'scheduled';

// rankingsPaged stops at 10 pages. Cron warms ATP and WTA.
export const STANDINGS_PAGES_PER_TOUR = 10;
export const CRON_TOURS = 2;
// calendar() stops at 8 pages. Cron warms the current year for both tours.
export const CALENDAR_PAGES_PER_TOUR = 8;

export const SCHEDULE_RESERVE =
    STANDINGS_PAGES_PER_TOUR * CRON_TOURS + CALENDAR_PAGES_PER_TOUR * CRON_TOURS;

export function scheduleReserve(cap) {
    const limit = Math.max(0, Math.floor(Number(cap) || 0));
    if (limit >= SCHEDULE_RESERVE + 1) return SCHEDULE_RESERVE;
    return Math.max(0, Math.floor(limit / 2));
}

export function resultsShare(cap) {
    const limit = Math.max(0, Math.floor(Number(cap) || 0));
    return Math.max(0, limit - scheduleReserve(limit));
}

export function withUpstreamClass(env, upstreamClass) {
    return { ...(env || {}), UPSTREAM_CLASS: upstreamClass };
}

export function visitorChoseIdOrDate(searchParams) {
    const names = ['playerKey', 'playerKeyA', 'playerKeyB', 'tournamentKey', 'date', 'dateStart', 'dateStop', 'year', 'a', 'b'];
    return names.some(name => {
        const value = searchParams.get(name);
        return value != null && String(value).trim() !== '';
    });
}

export function withPublicRead(env) {
    const kv = env?.TENNIS_CACHE;
    if (!kv || typeof kv.put !== 'function') {
        return { ...(env || {}), PUBLIC_READ: true };
    }
    return {
        ...(env || {}),
        PUBLIC_READ: true,
        TENNIS_CACHE: {
            get: (...args) => kv.get(...args),
            put: async (key, ...args) => {
                if (String(key) === 'tw:quota:stop:v1') return kv.put(key, ...args);
            },
            delete: (...args) => kv.delete?.(...args),
            list: (...args) => kv.list?.(...args),
        },
    };
}

async function tallyCount(env, provider, when) {
    const day = when.toISOString().slice(0, 10);
    try {
        const res = await env.DB.prepare(
            'SELECT count FROM call_tally WHERE provider = ? AND utc_day = ?',
        ).bind(provider, day).all();
        return Number(res?.results?.[0]?.count || 0);
    } catch {
        return 0;
    }
}

export function canonicalRequestId(requestId = '') {
    const raw = String(requestId || '').trim();
    if (!raw) return '';
    const q = raw.indexOf('?');
    if (q < 0) return raw;
    const path = raw.slice(0, q);
    const params = [...new URLSearchParams(raw.slice(q + 1)).entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
    if (!params.length) return path;
    return `${path}?${params.map(([key, value]) => `${key}=${value}`).join('&')}`;
}

function takeSlotId(env, group, requestId = '') {
    const base = env?.UPSTREAM_SLOT_BASE;
    if (!base || !group) return '';
    const identity = canonicalRequestId(requestId);
    // Production claims carry the outbound path, so two concurrent fires of
    // one slot cover the same request even when call order diverges.
    if (identity) return `${base}:${identity}`;
    if (!env.UPSTREAM_SLOT_SEQ || typeof env.UPSTREAM_SLOT_SEQ !== 'object') {
        env.UPSTREAM_SLOT_SEQ = { n: 0 };
    }
    env.UPSTREAM_SLOT_SEQ.n += 1;
    return `${base}:${group}:${env.UPSTREAM_SLOT_SEQ.n}`;
}

export function withScheduleSlot(env, when, group) {
    const at = when instanceof Date ? when : new Date(when);
    const next = {
        ...(env || {}),
        UPSTREAM_NOW: at,
        UPSTREAM_GROUP: group,
        UPSTREAM_SLOT_BASE: at.toISOString(),
        UPSTREAM_SLOT_SEQ: { n: 0 },
    };
    // Each group gets its own per-run copy. A draws cap must not travel
    // onto rankings, calendar, schedule, or live.
    delete next.UPSTREAM_SLOT_CAP;
    return next;
}

export function slotCapForGroup(env, group) {
    const raw = env?.UPSTREAM_SLOT_CAP;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.group !== group) return null;
    const cap = Number(raw.cap);
    return Number.isFinite(cap) && cap >= 0 ? cap : null;
}

async function assertHigherPriorityReserve(env, group, cap, when) {
    let reserved = 0;
    for (const higher of higherPriorityGroups(group)) {
        const used = await tallyCount(env, groupProvider(higher), when);
        reserved += Math.max(0, (await activeGroupCap(env, higher, when)) - used);
    }
    const globalUsed = await tallyCount(env, 'rapidapi', when);
    if (globalUsed + 1 > cap - reserved) throw new QuotaStopError();
}

export async function claimRapidSlot(env, requestId = '') {
    const cap = rapidDailyCallCap(env);
    const cls = env?.UPSTREAM_CLASS;
    if (cls === UPSTREAM_PUBLIC || cls === UPSTREAM_RESULTS) throw new QuotaStopError();
    const group = env?.UPSTREAM_GROUP;
    const when = env?.UPSTREAM_NOW instanceof Date ? env.UPSTREAM_NOW : new Date();
    if (cls === UPSTREAM_SCHEDULED) {
        const limit = await activeGroupCap(env, group, when);
        if (limit <= 0) throw new QuotaStopError();
        const base = env?.UPSTREAM_SLOT_BASE;
        const slotCap = slotCapForGroup(env, group);
        if (base && group && slotCap != null) {
            const spent = await readCallCount(env, `slotspend:${group}:${base}`, when);
            if (spent >= slotCap) throw new QuotaStopError({ heldMarker: true });
        }
        const slot = takeSlotId(env, group, requestId);
        let already = false;
        if (slot) {
            const marker = slotMarkerProvider(group, slot);
            already = (await readCallCount(env, marker, when)) >= 1;
            if (!already) {
                const first = await claimSlotMarker(env, marker, when);
                if (!first) already = true;
                else {
                    try {
                        await assertHigherPriorityReserve(env, group, cap, when);
                        await claimCallSlot(env, groupProvider(group), limit, when);
                        if (base && slotCap != null) {
                            await claimCallSlot(env, `slotspend:${group}:${base}`, slotCap, when);
                        }
                    } catch (err) {
                        await releaseSlotMarker(env, marker, when);
                        throw err;
                    }
                }
            }
            if (already) throw new QuotaStopError({ heldMarker: true });
        } else {
            await assertHigherPriorityReserve(env, group, cap, when);
            await claimCallSlot(env, groupProvider(group), limit, when);
        }
    }
    await claimCallSlot(env, 'rapidapi', cap, when);
}

export async function refusePublicUpstream(env) {
    if (env?.UPSTREAM_CLASS === UPSTREAM_PUBLIC) throw new QuotaStopError();
}

export async function claimApiTennisSlot(env, cap) {
    if (env?.UPSTREAM_CLASS === UPSTREAM_PUBLIC) throw new QuotaStopError();
    await claimCallSlot(env, 'api-tennis', cap);
}
