// One Extend live call covers both tours. The live group spends that call
// only inside the stored playing window, spaced across the day's 13 slots.

import { cache } from './cache.js';
import { rapidAPI } from './apiClient.js';
import { TTL } from './config.js';
import { readFixtures } from './d1Store.js';
import { LIVE_SCORES_CAP, GROUP_LIVE } from './feedBudget.js';
import { applyStickyCompletions, snapshotSeenLive, stripStickyFlag } from './transforms/matchstatLive.js';
import { listActiveTourEvents } from './eventRefresh.js';

const HOUR_MS = 3_600_000;
const MATCH_MS = 4 * HOUR_MS;
const LAST_LIVE_KEY = ['live-refresh-at'];

// Missing start clocks: Grand Slam days use 22:00 UTC through 12:00 UTC the
// next morning, which covers an Australian session across the 00:00 UTC reset.
// Other tour days use 09:00–21:00 UTC.
export const FALLBACK_SLAM_START_HOUR = 22;
export const FALLBACK_SLAM_END_HOUR = 12;
export const FALLBACK_TOUR_START_HOUR = 9;
export const FALLBACK_TOUR_END_HOUR = 21;

function startMs(row) {
    const raw = row?.startsAtUtc || row?.startTimestamp || row?.date || '';
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        return raw > 1e12 ? raw : raw * 1000;
    }
    const text = String(raw);
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) {
        const ms = Date.parse(/Z$|[+-]\d{2}:\d{2}$/.test(text) ? text : `${text}Z`);
        return Number.isFinite(ms) ? ms : null;
    }
    return null;
}

function unfinished(row) {
    if (!row) return false;
    if (row.winner || row.status === 'Finished') return false;
    return true;
}

async function storedRows(env, tour) {
    const rows = [];
    try {
        const cached = await cache.get(env, 'livescore3', tour, 'all');
        if (Array.isArray(cached?.data)) rows.push(...cached.data);
    } catch { /* stored copy only */ }
    try {
        const saved = await readFixtures(env, { tour });
        if (saved?.rows) rows.push(...saved.rows);
    } catch { /* stored copy only */ }
    return rows;
}

function slamActive(events) {
    return (events || []).some(event => /australian open|grand slam/i.test(event?.name || ''));
}

export async function playingWindow(env, now = new Date()) {
    const events = await listActiveTourEvents(env, now);
    const rows = [
        ...(await storedRows(env, 'ATP')),
        ...(await storedRows(env, 'WTA')),
    ].filter(unfinished);

    const starts = rows.map(startMs).filter(ms => ms != null);
    if (starts.length) {
        const start = Math.min(...starts);
        const end = Math.max(...starts) + MATCH_MS;
        return { start, end, fallback: false, unfinished: rows.length };
    }
    if (!rows.length && !events.length) return null;

    const slam = slamActive(events);
    const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    if (slam) {
        const start = now.getUTCHours() < FALLBACK_SLAM_END_HOUR
            ? day - (24 - FALLBACK_SLAM_START_HOUR) * HOUR_MS
            : day + FALLBACK_SLAM_START_HOUR * HOUR_MS;
        const end = start + (24 - FALLBACK_SLAM_START_HOUR + FALLBACK_SLAM_END_HOUR) * HOUR_MS;
        return { start, end, fallback: true, unfinished: rows.length };
    }
    return {
        start: day + FALLBACK_TOUR_START_HOUR * HOUR_MS,
        end: day + FALLBACK_TOUR_END_HOUR * HOUR_MS,
        fallback: true,
        unfinished: rows.length,
    };
}

function daySlice(window, now) {
    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const dayEnd = dayStart + 24 * HOUR_MS;
    const start = Math.max(window.start, dayStart);
    const end = Math.min(window.end, dayEnd);
    if (!(end > start)) return null;
    return { start, end };
}

export async function liveRefreshDue(env, now = new Date()) {
    const window = await playingWindow(env, now);
    if (!window) return false;
    if (now.getTime() < window.start || now.getTime() > window.end) return false;
    const slice = daySlice(window, now);
    if (!slice) return false;
    const span = slice.end - slice.start;
    const gap = Math.max(1, Math.floor(span / LIVE_SCORES_CAP));
    let last = 0;
    try {
        const mark = await cache.get(env, ...LAST_LIVE_KEY);
        last = Date.parse(mark?.data?.at || '') || 0;
    } catch { /* first slot */ }
    if (last && now.getTime() - last < gap * 0.8) return false;
    const slot = Math.min(LIVE_SCORES_CAP - 1, Math.floor((now.getTime() - slice.start) / gap));
    const slotStart = slice.start + slot * gap;
    return now.getTime() >= slotStart;
}

function tourOf(event) {
    const raw = String(event?.tourType || event?.tour || '').toUpperCase();
    if (raw.includes('WTA')) return 'WTA';
    if (raw.includes('ATP')) return 'ATP';
    return '';
}

async function readBoard(env, tour) {
    try {
        const cached = await cache.get(env, 'livescore3', tour, 'all');
        if (Array.isArray(cached?.data)) {
            return { rows: cached.data, fetchedAt: cached.fetchedAt || cached.cachedAt || null };
        }
    } catch { /* stored copy only */ }
    return { rows: [], fetchedAt: null };
}

export async function refreshLiveScores(env, now = new Date()) {
    if (!(await liveRefreshDue(env, now))) return { called: false, ok: false };
    const callEnv = {
        ...env,
        UPSTREAM_CLASS: 'scheduled',
        UPSTREAM_GROUP: GROUP_LIVE,
        UPSTREAM_NOW: now,
    };
    let liveRaw;
    try {
        liveRaw = await rapidAPI.liveEvents(callEnv);
    } catch {
        return { called: true, ok: false };
    }
    const fetchedAt = now.toISOString();
    const events = Array.isArray(liveRaw) ? liveRaw : [];
    for (const tour of ['ATP', 'WTA']) {
        const previous = await readBoard(env, tour);
        const liveRows = events
            .filter(event => tourOf(event) === tour)
            .map(event => ({
                matchKey: String(event.matchKey || event.id || ''),
                player1Name: event.participant1 || event.player1Name || '',
                player2Name: event.participant2 || event.player2Name || '',
                isLive: String(event.status || '') === 'InPlay' || event.isLive === true,
                status: String(event.status || '') === 'InPlay' ? 'Live' : (event.status || 'Live'),
                setScores: Array.isArray(event.setScores) ? event.setScores : [],
                tour,
            }));
        let board = previous.rows.map(row => ({ ...row }));
        for (const live of liveRows) {
            const hit = board.find(row => String(row.matchKey) === String(live.matchKey));
            if (hit) Object.assign(hit, live);
            else if (live.isLive) board.push(live);
        }
        board = applyStickyCompletions(board, snapshotSeenLive(previous.rows), liveRows);
        board = board.map(stripStickyFlag);
        try {
            await cache.set(env, TTL.livescoreSeen, board, 'livescore3', tour, 'all', { fetchedAt });
        } catch { /* scheduled write is best-effort */ }
    }
    try {
        await cache.set(env, 36 * 60 * 60, { at: fetchedAt }, ...LAST_LIVE_KEY, { skipStale: true });
    } catch { /* marker is best-effort */ }
    return { called: true, ok: true, fetchedAt };
}
