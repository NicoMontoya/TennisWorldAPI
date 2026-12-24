// One Extend live call covers both tours. The live group spends that call
// only inside the stored playing window, spaced across the day's 13 slots.

import { cache } from './cache.js';
import { rapidAPI } from './apiClient.js';
import { TTL } from './config.js';
import { readDraw, readFixtures } from './d1Store.js';
import { LIVE_SCORES_CAP, GROUP_LIVE } from './feedBudget.js';
import {
    applyStickyCompletions,
    dedupeBoardByPair,
    filterLiveEvents,
    indexCoreMatches,
    mapLiveEvent,
    mergeLiveOverBoard,
    pairRoundKey,
    parseMatchId,
    snapshotSeenLive,
    stripStickyFlag,
    unwrapLiveEvents,
} from './transforms/matchstatLive.js';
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

async function readBoard(env, tour) {
    try {
        const cached = await cache.get(env, 'livescore3', tour, 'all');
        if (Array.isArray(cached?.data)) {
            return { rows: cached.data, fetchedAt: cached.fetchedAt || cached.cachedAt || null };
        }
    } catch { /* stored copy only */ }
    return { rows: [], fetchedAt: null };
}

function coreFromStored(row) {
    if (!row || typeof row !== 'object') return null;
    const player1Id = row.player1Id ?? row.player1Key;
    const player2Id = row.player2Id ?? row.player2Key;
    const id = row.id ?? row.matchKey;
    if (player1Id == null || player1Id === '' || player2Id == null || player2Id === '' || row.roundId == null || row.roundId === '') {
        return null;
    }
    if (id == null || id === '') return null;
    return {
        id: String(id),
        player1Id: String(player1Id),
        player2Id: String(player2Id),
        roundId: Number(row.roundId),
        player1: { name: row.player1Name || row.player1?.name || '' },
        player2: { name: row.player2Name || row.player2?.name || '' },
        seed1: row.seed1 || row.player1Seed,
        seed2: row.seed2 || row.player2Seed,
        tournamentId: String(row.tournamentKey || row.tournamentId || ''),
    };
}

function boardFromStored(row, tour) {
    const core = coreFromStored(row);
    if (!core) return null;
    const finished = row.status === 'Finished' || !!row.winner;
    return {
        matchKey: core.id,
        player1Key: core.player1Id,
        player2Key: core.player2Id,
        player1Name: core.player1.name,
        player2Name: core.player2.name,
        tournamentKey: core.tournamentId,
        tournamentName: row.tournamentName || '',
        roundId: core.roundId,
        round: row.round || '',
        status: finished ? 'Finished' : (row.status || 'Not Started'),
        isLive: !!row.isLive && !finished,
        setScores: Array.isArray(row.setScores) ? row.setScores.slice() : [],
        winner: row.winner || '',
        currentGame: row.currentGame ?? null,
        date: row.date || row.startsAtUtc || null,
        tour,
    };
}

async function storedSchedule(env, tour, now) {
    const fixtures = [];
    const results = [];
    try {
        const saved = await readFixtures(env, { tour });
        for (const row of saved?.rows || []) {
            if (row?.winner || row?.status === 'Finished') results.push(row);
            else fixtures.push(row);
        }
    } catch { /* stored copy only */ }
    try {
        const events = await listActiveTourEvents(env, now);
        for (const event of events.filter(item => item.tour === tour)) {
            const draw = await readDraw(env, tour, event.id);
            for (const round of draw?.payload?.rounds || []) {
                for (const match of round.matches || []) {
                    if (!match || match.synthetic) continue;
                    const row = { ...match, tournamentKey: match.tournamentKey || event.id, roundId: match.roundId ?? round.roundId };
                    if (row.winner || row.status === 'Finished') results.push(row);
                    else fixtures.push(row);
                }
            }
        }
    } catch { /* stored copy only */ }
    return { fixtures, results };
}

function indexStored(fixtures, results) {
    const fixturesByTid = new Map();
    const resultsByTid = new Map();
    const add = (map, row) => {
        const core = coreFromStored(row);
        if (!core?.tournamentId) return;
        const list = map.get(core.tournamentId) || [];
        list.push(core);
        map.set(core.tournamentId, list);
    };
    for (const row of fixtures) add(fixturesByTid, row);
    for (const row of results) add(resultsByTid, row);
    return indexCoreMatches(fixturesByTid, resultsByTid);
}

function withoutLiveEventIds(rows, liveIds) {
    return (rows || []).filter(row => {
        const key = row?.matchKey == null ? '' : String(row.matchKey);
        return key && !liveIds.has(key);
    });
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
    const events = unwrapLiveEvents(liveRaw);
    const liveIds = new Set(events.map(event => String(event?.id || '')).filter(Boolean));
    const todayStr = now.toISOString().slice(0, 10);
    for (const tour of ['ATP', 'WTA']) {
        const previous = await readBoard(env, tour);
        const schedule = await storedSchedule(env, tour, now);
        const coreIndex = indexStored(schedule.fixtures, schedule.results);
        const liveFiltered = filterLiveEvents(events, { tour });
        const liveRows = liveFiltered
            .map(event => {
                const parsed = parseMatchId(event.matchId);
                const core = parsed
                    ? coreIndex.get(pairRoundKey(parsed.player1Id, parsed.player2Id, parsed.roundId, parsed.tournamentId))
                    : null;
                return mapLiveEvent(event, core, {
                    todayStr,
                    tour,
                    tournamentName: event.league || '',
                });
            })
            .filter(row => row && row.matchKey && !liveIds.has(String(row.matchKey)));

        let board = withoutLiveEventIds(previous.rows, liveIds).map(row => ({ ...row }));
        const seen = new Set(board.map(row => String(row.matchKey || '')));
        for (const row of [...schedule.fixtures, ...schedule.results]) {
            const mapped = boardFromStored(row, tour);
            if (!mapped || seen.has(mapped.matchKey) || liveIds.has(mapped.matchKey)) continue;
            board.push(mapped);
            seen.add(mapped.matchKey);
        }
        board = dedupeBoardByPair(board);
        board = mergeLiveOverBoard(board, liveRows);
        board = applyStickyCompletions(board, snapshotSeenLive(previous.rows), liveRows);
        board = withoutLiveEventIds(board, liveIds).map(stripStickyFlag);
        try {
            await cache.set(env, TTL.livescoreSeen, board, 'livescore3', tour, 'all', { fetchedAt });
        } catch { /* scheduled write is best-effort */ }
    }
    try {
        await cache.set(env, 36 * 60 * 60, { at: fetchedAt }, ...LAST_LIVE_KEY, { skipStale: true });
    } catch { /* marker is best-effort */ }
    return { called: true, ok: true, fetchedAt };
}
