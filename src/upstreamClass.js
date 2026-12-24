// Daily RapidAPI budget classes. The hard cap stays at the configured value.
// Public page requests never claim a slot. Live scores and results may claim
// only the results share. Scheduled refreshes may use the rest of the cap.

import { claimCallSlot } from './callTally.js';
import { QuotaStopError, rapidDailyCallCap } from './quotaStop.js';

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

export async function claimRapidSlot(env) {
    const cap = rapidDailyCallCap(env);
    const cls = env?.UPSTREAM_CLASS;
    if (cls === UPSTREAM_PUBLIC) throw new QuotaStopError();
    if (cls === UPSTREAM_RESULTS) {
        await claimCallSlot(env, 'rapidapi-results', resultsShare(cap));
        if (resultsShare(cap) <= 0) throw new QuotaStopError();
    }
    await claimCallSlot(env, 'rapidapi', cap);
}

export async function refusePublicUpstream(env) {
    if (env?.UPSTREAM_CLASS === UPSTREAM_PUBLIC) throw new QuotaStopError();
}

export async function claimApiTennisSlot(env, cap) {
    if (env?.UPSTREAM_CLASS === UPSTREAM_PUBLIC) throw new QuotaStopError();
    await claimCallSlot(env, 'api-tennis', cap);
}
