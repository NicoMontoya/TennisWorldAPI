import { cache }    from '../cache.js';
import { rapidAPI } from '../apiClient.js';
import { TTL }      from '../config.js';
import { getCalendarYear, calendarYearsAround } from '../calendarYear.js';
import { LIVESCORE_FETCHED_AT_UNKNOWN, normalizeFetchedAt, stampFetchedAt } from '../fetchedAt.js';
import { parseTour, parseTourForId, parseTournamentKey, rateLimit } from '../security.js';
import { readDraw, readDraws, readFixtures } from '../d1Store.js';
import { cacheRowFinal, d1MayReplace } from './fixtures.js';
import { applyFixtureOverlay } from '../transforms/fixturesFeed.js';
import {
    ROUND_NAME,
    isMainTourTier,
    tierPriority,
    parseMatchId,
    filterLiveEvents,
    indexCoreMatches,
    mapLiveEvent,
    mergeLiveOverBoard,
    pairRoundKey,
    dedupeBoardByPair,
    applyStickyCompletions,
    markPastStartUnplayed,
    snapshotSeenLive,
    mergeSeenSnapshots,
    completedSetChanged,
    stripStickyFlag,
} from '../transforms/matchstatLive.js';
import { assignEventType } from '../transforms/eventType.js';

function pickBestActive(items, now) {
    return (items || [])
        .filter(t => {
            if (!isMainTourTier(t.tier, t.name) || !t.date) return false;
            const daysSince = (now - new Date(t.date)) / 86_400_000;
            return daysSince >= -1 && daysSince < 21;
        })
        .sort((a, b) => {
            const tp = tierPriority(a.tier) - tierPriority(b.tier);
            if (tp !== 0) return tp;
            return (b.date || '').localeCompare(a.date || '');
        })[0] || null;
}

function isSingles(m) {
    return !m?.player1?.name?.includes('/') && !m?.player2?.name?.includes('/');
}

function seedMapFrom(fixtures) {
    const seedMap = new Map();
    for (const f of fixtures || []) {
        if (f.seed1 && f.player1Id) seedMap.set(f.player1Id, parseInt(f.seed1, 10));
        if (f.seed2 && f.player2Id) seedMap.set(f.player2Id, parseInt(f.seed2, 10));
    }
    return seedMap;
}

function mapFixtureRow(f, { tid, tournamentName, seedMap, todayStr, tour }) {
    const player1Name = f.player1?.name || '';
    const player2Name = f.player2?.name || '';
    return assignEventType({
        matchKey:       String(f.id),
        player1Name,
        player1Key:     String(f.player1Id || ''),
        player2Name,
        player2Key:     String(f.player2Id || ''),
        isLive:         false,
        status:         'Not Started',
        setScores:      [],
        currentGame:    null,
        round:          ROUND_NAME[f.roundId] || `Round ${f.roundId}`,
        roundId:        f.roundId,
        tournamentKey:  tid,
        tournamentName: tournamentName || '',
        player1Seed:    seedMap.get(f.player1Id) || null,
        player2Seed:    seedMap.get(f.player2Id) || null,
        date:           f.date || todayStr,
    }, {
        raw: f.eventType || f.event_type || f.event_type_type || f.tourType,
        tour,
        doubles: false,
        player1Name,
        player2Name,
    });
}

function mapResultRow(r, { tid, tournamentName, seedMap, todayStr, tour }) {
    const p1Id = r.player1Id;
    const p2Id = r.player2Id;
    const won  = r.match_winner;
    const winner = won ? (won === p1Id ? 'player1' : 'player2') : null;
    const player1Name = r.player1?.name || '';
    const player2Name = r.player2?.name || '';
    return assignEventType({
        matchKey:       String(r.id),
        player1Name,
        player1Key:     String(p1Id || ''),
        player2Name,
        player2Key:     String(p2Id || ''),
        winner,
        isLive:         false,
        status:         'Finished',
        setScores:      (r.result || '').trim().split(/\s+/).filter(Boolean),
        currentGame:    null,
        round:          ROUND_NAME[r.roundId] || `Round ${r.roundId}`,
        roundId:        r.roundId,
        tournamentKey:  tid,
        tournamentName: tournamentName || '',
        player1Seed:    seedMap.get(p1Id) || null,
        player2Seed:    seedMap.get(p2Id) || null,
        date:           r.date || todayStr,
    }, {
        raw: r.eventType || r.event_type || r.event_type_type || r.tourType,
        tour,
        bucket: 'singles',
        doubles: false,
        player1Name,
        player2Name,
    });
}

async function loadCalendar(env, tour, now) {
    const years = calendarYearsAround(now);
    const pages = await Promise.all(years.map(y => getCalendarYear(env, tour, y, now)));
    const items = [];
    for (const p of pages) items.push(...(p?.data || []));
    return items;
}

// GET /api/livescore?tour=ATP|WTA&tournamentKey=123
// PUBLIC_GET (auth: false) — Scores ticker. No session / Authorization.
// Rate limit (Cache API, fail-closed 429) is on top of cache TTL, not a replacement.
// Live source is MatchStat Extend events/live (env.RAPIDAPI_KEY only).
// Core fixtures/results fill Not Started / Finished — they never set isLive.
// Same-pair results drop stale fixtures (fixture id ≠ result id).
// InPlay that vanishes from Extend stays Finished with last scores (sticky)
// until Core results confirm. Past-start unplayed → Delayed, no invented scores.
// Response is the existing fixtures-board shape (string[] setScores) plus
// currentGame when InPlay. 60s TTL when InPlay, scheduled, or delayed;
// idle 2 min only when the board is finished-only / empty.
// The live payload is edge-cached (short TTL) plus a 12h edge backup under
// `last`. The board and its fetch time are also kept in this isolate.
// Neither is written to KV. A hard stop serves that saved list. An empty
// list is only for a board that was never saved.
// Sticky-completion `:done` still uses KV when the completed-match set changes.
const lastFetchAt = new Map();
const lastBoard = new Map();
const LIVESCORE_MEMORY_CAP = 64;

function capMemory(map) {
    while (map.size > LIVESCORE_MEMORY_CAP) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
        if (map === lastBoard) lastFetchAt.delete(oldest);
    }
}

function rememberMemory(map, key, value) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    capMemory(map);
}

function fetchMemoryKey(cacheKey) {
    return cacheKey.map(String).join(':');
}

function cloneBoard(data) {
    try {
        const copy = JSON.parse(JSON.stringify(data));
        return Array.isArray(copy) ? copy : null;
    } catch {
        return null;
    }
}

function rememberBoard(cacheKey, data, fetchedAt) {
    const at = normalizeFetchedAt(fetchedAt);
    // The epoch means "unknown", not a successful upstream fetch.
    if (at === LIVESCORE_FETCHED_AT_UNKNOWN) return;
    const copy = cloneBoard(data);
    if (!copy) return;
    const key = fetchMemoryKey(cacheKey);
    rememberMemory(lastFetchAt, key, at);
    rememberMemory(lastBoard, key, { data: copy, fetchedAt: at });
}

function recallFetchedAt(cacheKey) {
    return lastFetchAt.get(fetchMemoryKey(cacheKey)) || null;
}

function recallBoard(cacheKey) {
    return lastBoard.get(fetchMemoryKey(cacheKey)) || null;
}

// Last successful upstream time for this isolate, or null. Used when a
// livescore request throws after a previous fill, so the error response
// still carries that time instead of the epoch.
export function recallLivescoreFetchedAt(tour, tournamentKey) {
    const normalizedTour = String(tour || 'ATP').trim().toUpperCase() || 'ATP';
    const tk = tournamentKey == null || String(tournamentKey).trim() === ''
        ? 'all'
        : String(tournamentKey).trim();
    return recallFetchedAt(['livescore3', normalizedTour, tk]);
}

const mergedMemo = new Map();

export function resetLivescoreFetchMemoryForTests() {
    lastFetchAt.clear();
    lastBoard.clear();
    mergedMemo.clear();
}

function utcDayOffset(now, days) {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days))
        .toISOString()
        .slice(0, 10);
}

// Keys come only from the windowed fixture rows already in hand. Unfinished
// events sort first, then keys compare as numbers so a short id such as 9 is
// kept ahead of longer ids. Events with no window fixtures stay out.
const STALE_UNFETCHED_MS = 24 * 60 * 60 * 1000;
const ITF_EVENT_NAME = /\bitf\b|\bfutures?\b|\b[mw]\d{2,3}\b/i;
const CHALLENGER_EVENT_NAME = /\bchallenger\b|\bwta 125\b/i;

function rowStartMs(row) {
    const stamped = Date.parse(row?.startsAtUtc || '');
    if (Number.isFinite(stamped)) return stamped;
    const date = String(row?.date || '');
    if (/^\d{4}-\d{2}-\d{2}/.test(date)) {
        const ms = Date.parse(date.length === 10 ? `${date}T00:00:00.000Z` : date);
        if (Number.isFinite(ms)) return ms;
    }
    return NaN;
}

// Draws cron only builds tour events, so ITF and Challenger fixture rows
// never receive a stored result. Identify those events from the row already
// in hand — no extra D1 read.
function resultsNeverFetched(row) {
    const tier = row?.tier;
    if (tier === 'tour') return false;
    if (tier === 'challenger' || tier === 'itf') return true;
    const name = String(row?.tournamentName || '');
    return ITF_EVENT_NAME.test(name) || CHALLENGER_EVENT_NAME.test(name);
}

function dropStaleUnfetched(rows, now = new Date()) {
    const cutoff = now.getTime() - STALE_UNFETCHED_MS;
    return (rows || []).filter(row => {
        if (!resultsNeverFetched(row)) return true;
        if (row?.winner || row?.status === 'Finished' || row?.status === 'Walkover') return true;
        const start = rowStartMs(row);
        if (!Number.isFinite(start)) return true;
        return start > cutoff;
    });
}

function overlayDrawKeys(fixtureRows) {
    const byKey = new Map();
    for (const row of fixtureRows || []) {
        const id = String(row?.tournamentKey || '');
        if (!/^\d{1,20}$/.test(id)) continue;
        const entry = byKey.get(id) || { id, unfinished: false, fixtures: 0 };
        entry.fixtures += 1;
        if (!cacheRowFinal(row)) entry.unfinished = true;
        byKey.set(id, entry);
    }
    return [...byKey.values()]
        .filter(entry => entry.fixtures > 0)
        .sort((a, b) => {
            if (a.unfinished !== b.unfinished) return a.unfinished ? -1 : 1;
            return Number(a.id) - Number(b.id);
        })
        .slice(0, 16)
        .map(entry => entry.id);
}

function recallMerged(cacheKey, fetchedAt) {
    const hit = mergedMemo.get(fetchMemoryKey(cacheKey));
    if (!hit || Date.now() > hit.until) {
        mergedMemo.delete(fetchMemoryKey(cacheKey));
        return null;
    }
    if ((hit.fetchedAt || null) !== (fetchedAt || null)) return null;
    return hit;
}

function rememberMerged(cacheKey, data, fetchedAt) {
    rememberMemory(mergedMemo, fetchMemoryKey(cacheKey), {
        data,
        fetchedAt,
        until: Date.now() + livescoreTtlFor(data) * 1000,
    });
}

export function seedLivescoreMemoryForTests(tournamentKey) {
    const cacheKey = ['livescore3', 'ATP', String(tournamentKey)];
    const data = [{ matchKey: String(tournamentKey), tournamentKey: String(tournamentKey) }];
    rememberBoard(cacheKey, data, '2027-01-02T12:00:00.000Z');
    rememberMerged(cacheKey, data, '2027-01-02T12:00:00.000Z');
}

export function livescoreMemorySizesForTests() {
    return { mergedMemo: mergedMemo.size, lastBoard: lastBoard.size, lastFetchAt: lastFetchAt.size };
}

export async function handleLivescore(request, env) {
    await rateLimit(env, request, 'livescore');

    const { searchParams } = new URL(request.url);
    const tournamentKey = parseTournamentKey(searchParams.get('tournamentKey'));
    const tour          = tournamentKey ? parseTourForId(searchParams.get('tour')) : parseTour(searchParams.get('tour'));

    const cacheKey = ['livescore3', tour, tournamentKey || 'all'];

    let cached = null;
    try {
        cached = await cache.get(env, ...cacheKey);
    } catch {
        // A KV read error must not 500 the ticker. Serve the last saved
        // board, or the empty epoch board when nothing was saved.
        return serveLivescoreFallback(cacheKey, env, tour, tournamentKey);
    }
    if (cached && Array.isArray(cached.data)) {
        // Edge hit (and a KV primary, if one exists) keeps the original
        // upstream time. cachedAt is only a stand-in for entries written
        // before fetchedAt was stored.
        const at = cached.fetchedAt || null;
        // This isolate can still answer after the short edge TTL, without a
        // KV write. The list is the one stored with that fetch time.
        rememberBoard(cacheKey, cached.data, at);
        if (env?.PUBLIC_READ) {
            const memo = recallMerged(cacheKey, at);
            if (memo) return stampFetchedAt(memo.data, memo.fetchedAt || at);
            const merged = await overlayStoredResults(env, tour, tournamentKey, cached.data, at);
            rememberMerged(cacheKey, merged, at);
            return stampFetchedAt(merged, at);
        }
        return stampFetchedAt(cached.data, at);
    }

    if (env?.PUBLIC_READ) {
        return serveLivescoreFallback(cacheKey, env, tour, tournamentKey);
    }

    const now      = new Date();
    const todayStr = now.toISOString().split('T')[0];
    // Worker clock at the first successful upstream response in this fill.
    let fetchedAt = null;
    const markFetched = () => {
        if (!fetchedAt) fetchedAt = new Date().toISOString();
    };

    let liveRaw = [];
    try {
        liveRaw = await rapidAPI.liveEvents(env);
        // Missing key returns [] without a paid call. A hard stop throws.
        if (env?.RAPIDAPI_KEY) markFetched();
    } catch {
        liveRaw = [];
    }

    let calendarItems = [];
    if (!tournamentKey) {
        try {
            calendarItems = await loadCalendar(env, tour, now);
        } catch {
            calendarItems = [];
        }
    }

    const calendarById = new Map(
        calendarItems.map(t => [String(t.id), t]),
    );

    const liveFiltered = filterLiveEvents(liveRaw, { tour, tournamentKey, calendarById });

    const best = tournamentKey
        ? (calendarById.get(String(tournamentKey)) || { id: tournamentKey })
        : pickBestActive(calendarItems, now);

    const tids = new Set();
    if (tournamentKey) {
        tids.add(String(tournamentKey));
    } else if (best) {
        tids.add(String(best.id));
    }
    for (const ev of liveFiltered) {
        const parsed = parseMatchId(ev.matchId);
        if (parsed) tids.add(parsed.tournamentId);
    }

    const fixturesByTid = new Map();
    const resultsByTid  = new Map();
    await Promise.all([...tids].map(async tid => {
        const [fx, rs] = await Promise.allSettled([
            rapidAPI.tournamentFixtures(env, tour, tid),
            rapidAPI.tournamentResults(env, tour, tid),
        ]);
        if (fx.status === 'fulfilled' || rs.status === 'fulfilled') markFetched();
        fixturesByTid.set(tid, fx.status === 'fulfilled' ? (fx.value?.data || []) : []);
        resultsByTid.set(tid, rs.status === 'fulfilled' ? (rs.value?.data?.singles || []) : []);
    }));

    // No successful upstream response. Skip seen/sticky: empty live rows
    // would mark every previously in-play match Finished, write
    // tw:livescore3:…:done, and overwrite the 12h seen snapshot.
    if (!fetchedAt) return serveLivescoreFallback(cacheKey, env, tour, tournamentKey);

    const coreIndex = indexCoreMatches(fixturesByTid, resultsByTid);
    const liveRows = liveFiltered
        .map(ev => {
            const parsed = parseMatchId(ev.matchId);
            const core = parsed
                ? coreIndex.get(pairRoundKey(parsed.player1Id, parsed.player2Id, parsed.roundId, parsed.tournamentId))
                : null;
            const cal = parsed ? calendarById.get(parsed.tournamentId) : null;
            return mapLiveEvent(ev, core, {
                todayStr,
                tour,
                tournamentName: ev.league || cal?.name || best?.name || '',
            });
        })
        .filter(Boolean);

    const boardTids = tournamentKey
        ? [String(tournamentKey)]
        : (best ? [String(best.id)] : []);

    const board = [];
    for (const tid of boardTids) {
        const fixtures = (fixturesByTid.get(tid) || []).filter(isSingles);
        const results  = (resultsByTid.get(tid) || []).filter(isSingles);
        const seedMap  = seedMapFrom(fixtures);
        const cal      = calendarById.get(tid);
        const tournamentName = cal?.name || best?.name || '';
        const todayFixtures = fixtures.filter(f => !f.date || String(f.date).startsWith(todayStr));
        const todayFxKeys = new Set(
            todayFixtures.map(f => pairRoundKey(f.player1Id, f.player2Id, f.roundId, tid)).filter(Boolean),
        );
        // Include today's results, plus any result that covers a today's fixture
        // (result date can lag or sit in a different id namespace).
        const relevantResults = results.filter(r => {
            if (r.date && String(r.date).startsWith(todayStr)) return true;
            const pk = pairRoundKey(r.player1Id, r.player2Id, r.roundId, tid);
            return pk && todayFxKeys.has(pk);
        });
        const ctx = { tid, tournamentName, seedMap, todayStr, tour };
        board.push(
            ...todayFixtures.map(f => mapFixtureRow(f, ctx)),
            ...relevantResults.map(r => mapResultRow(r, ctx)),
        );
    }

    let data = dedupeBoardByPair(board);
    data = mergeLiveOverBoard(data, liveRows);
    const seenKey = tournamentKey || 'all';
    const prevSeen = await loadSeenLive(env, tour, seenKey);
    data = applyStickyCompletions(data, prevSeen, liveRows);
    data = markPastStartUnplayed(data, now);
    const snapshot = snapshotSeenLive(data);
    await persistSeenLive(env, tour, seenKey, snapshot, prevSeen);
    data = data.map(stripStickyFlag);

    // A successful fill keeps the list on the short-lived primary edge entry,
    // a 12h edge backup, and in this isolate. Nothing here is a KV write.
    rememberBoard(cacheKey, data, fetchedAt);
    try {
        await cache.setEdge(livescoreTtlFor(data), data, ...cacheKey, { fetchedAt });
    } catch { /* edge put is already fail-soft */ }
    try {
        await cache.setEdge(TTL.livescoreSeen, data, ...cacheKey, 'last', { fetchedAt });
    } catch { /* backup is best-effort; isolate memory still has the list */ }
    return stampFetchedAt(data, fetchedAt);
}

// No successful upstream response. Serve the last saved list. Do not write
// an empty board onto the primary edge key — that would hide the saved
// matches for the rest of a multi-hour stop.
async function storedResultRows(env, tour, tournamentKey, boardRows, boardFetchedAt = '') {
    const overlays = [];
    const neverFetchedFinals = [];
    const now = new Date();
    let fixtureRows = [];
    try {
        const saved = await readFixtures(env, {
            tour,
            tournamentKey,
            dateStart: utcDayOffset(now, -2),
            dateStop: utcDayOffset(now, 1),
        });
        fixtureRows = saved?.rows || [];
        const onBoard = new Set((boardRows || []).filter(row => row?.matchKey).map(row => String(row.matchKey)));
        for (const row of fixtureRows) {
            if (row?.matchKey && !onBoard.has(String(row.matchKey))) overlays.push(row);
        }
    } catch { /* stored fixtures only */ }
    const cachedAtByMatch = new Map();
    for (const row of boardRows || []) {
        const key = String(row?.matchKey || '');
        if (!key) continue;
        cachedAtByMatch.set(key, { final: cacheRowFinal(row), at: boardFetchedAt || '', row });
    }
    const pushDraw = (draw, id) => {
        for (const round of draw?.payload?.rounds || []) {
            for (const match of round?.matches || []) {
                if (!match || match.synthetic || !match.matchKey) continue;
                const cached = cachedAtByMatch.get(String(match.matchKey));
                if (d1MayReplace(cached, match, draw.asOf)) {
                    overlays.push({ ...match, tournamentKey: match.tournamentKey || id, fromDraw: true });
                    continue;
                }
                // Display-only: an ITF or Challenger row may show a stored
                // final with a winner even when the cached board is newer.
                // Tour-tier rows and walkovers stay on the cache rule.
                if (tournamentKey || !cached || cached.final) continue;
                if (!resultsNeverFetched(cached.row)) continue;
                if (String(cached.row?.status || '') !== 'Not Started') continue;
                if (String(match.status || '') === 'Walkover' || !match.winner) continue;
                if (String(match.status || '') !== 'Finished') continue;
                neverFetchedFinals.push({ ...match, tournamentKey: match.tournamentKey || id });
            }
        }
    };
    if (tournamentKey) {
        try {
            const draw = await readDraw(env, tour, tournamentKey);
            if (draw) pushDraw(draw, String(tournamentKey));
        } catch { /* stored draw only */ }
    } else {
        const keys = overlayDrawKeys(fixtureRows);
        try {
            for (const draw of await readDraws(env, tour, keys)) pushDraw(draw, draw.tournamentKey);
        } catch { /* stored draws only */ }
    }
    return { overlays, neverFetchedFinals };
}

function applyNeverFetchedFinals(board, finals) {
    if (!finals?.length) return board;
    const byKey = new Map(finals.filter(row => row?.matchKey).map(row => [String(row.matchKey), row]));
    return (board || []).map(row => {
        if (!resultsNeverFetched(row) || cacheRowFinal(row)) return row;
        if (String(row?.status || '') !== 'Not Started') return row;
        const fin = byKey.get(String(row?.matchKey || ''));
        if (!fin || !fin.winner || String(fin.status || '') === 'Walkover') return row;
        return {
            ...row,
            status: 'Finished',
            winner: fin.winner,
            setScores: Array.isArray(fin.setScores) ? fin.setScores : row.setScores,
        };
    });
}

function drawOnlyMayAdd(row, now) {
    if (!row?.fromDraw || !row.matchKey || !row.winner) return false;
    const status = String(row.status || '');
    if (status !== 'Finished' && status !== 'Walkover') return false;
    const date = String(row.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    return date >= utcDayOffset(now, -2) && date <= utcDayOffset(now, 1);
}

function stripDrawFlag(rows) {
    return (rows || []).map(row => {
        if (!row || typeof row !== 'object' || !('fromDraw' in row)) return row;
        const { fromDraw, ...rest } = row;
        return rest;
    });
}

// applyFixtureOverlay only updates rows already on the board. A cached
// tour-wide list can miss a stored draw result that has no fixture row.
// Only a finished or walkover result with a winner and a date in the
// fixture window is added; undated and unplayed draw rows stay off.
function withMissingDrawResults(board, stored, now) {
    const seen = new Set((board || []).filter(row => row?.matchKey).map(row => String(row.matchKey)));
    const extra = [];
    for (const row of stored || []) {
        if (!drawOnlyMayAdd(row, now)) continue;
        const key = String(row.matchKey);
        if (seen.has(key)) continue;
        seen.add(key);
        extra.push(row);
    }
    return extra.length ? [...board, ...extra] : board;
}

async function overlayStoredResults(env, tour, tournamentKey, rows, boardFetchedAt = '') {
    const now = new Date();
    const base = Array.isArray(rows) ? rows : [];
    const saved = await storedResultRows(env, tour, tournamentKey, base, boardFetchedAt);
    const stored = saved.overlays;
    const neverFetchedFinals = tournamentKey ? [] : saved.neverFetchedFinals;
    if (!stored.length) {
        const shown = applyNeverFetchedFinals(base, neverFetchedFinals);
        return tournamentKey ? shown : dropStaleUnfetched(shown, now);
    }
    if (!base.length) {
        // A keyed read with an empty board still shows every stored draw row
        // that passed d1MayReplace, including unplayed matches. The winner
        // and date-window add filter is tour-wide only.
        if (tournamentKey) {
            return stripDrawFlag(applyFixtureOverlay(stored, stored, { now, statusAsOf: '' }));
        }
        const fixtureBase = stored.filter(row => !row?.fromDraw);
        const filled = withMissingDrawResults(
            fixtureBase.length ? applyFixtureOverlay(fixtureBase, stored, { now, statusAsOf: '' }) : [],
            stored,
            now,
        );
        const cleaned = applyNeverFetchedFinals(stripDrawFlag(filled), neverFetchedFinals);
        return dropStaleUnfetched(cleaned, now);
    }
    const merged = tournamentKey
        ? applyFixtureOverlay(base, stored, { now, statusAsOf: '' })
        : withMissingDrawResults(
            applyFixtureOverlay(base, stored, { now, statusAsOf: '' }),
            stored,
            now,
        );
    const cleaned = applyNeverFetchedFinals(stripDrawFlag(merged), neverFetchedFinals);
    return tournamentKey ? cleaned : dropStaleUnfetched(cleaned, now);
}

async function serveLivescoreFallback(cacheKey, env, tour, tournamentKey) {
    try {
        const backup = await cache.getEdge(...cacheKey, 'last');
        if (backup && Array.isArray(backup.data)) {
            const at = backup.fetchedAt || null;
            rememberBoard(cacheKey, backup.data, at);
            const memo = recallMerged(cacheKey, at);
            if (memo) return stampFetchedAt(memo.data, memo.fetchedAt || at);
            const merged = await overlayStoredResults(env, tour, tournamentKey, cloneBoard(backup.data) || backup.data, at);
            rememberMerged(cacheKey, merged, at);
            return stampFetchedAt(merged, at);
        }
    } catch { /* try isolate memory */ }

    const saved = recallBoard(cacheKey);
    if (saved && Array.isArray(saved.data)) {
        const memo = recallMerged(cacheKey, saved.fetchedAt);
        if (memo) return stampFetchedAt(memo.data, memo.fetchedAt || saved.fetchedAt);
        const merged = await overlayStoredResults(env, tour, tournamentKey, cloneBoard(saved.data) || saved.data, saved.fetchedAt);
        rememberMerged(cacheKey, merged, saved.fetchedAt);
        return stampFetchedAt(merged, saved.fetchedAt);
    }

    const memo = recallMerged(cacheKey, null);
    if (memo) return stampFetchedAt(memo.data, memo.fetchedAt);
    const stored = await overlayStoredResults(env, tour, tournamentKey, []);
    rememberMerged(cacheKey, stored, null);
    return stored;
}

/** 60s while anything is live, scheduled, or delayed; 120s only when nothing can go InPlay. */
export function livescoreTtlFor(board) {
    const rows = Array.isArray(board) ? board : [];
    const watchForLive = rows.some(m =>
        m.isLive || m.status === 'Not Started' || m.status === 'Delayed',
    );
    return watchForLive ? TTL.livescore : TTL.livescoreIdle;
}

export async function loadSeenLive(env, tour, tournamentKey) {
    try {
        const tk = tournamentKey || 'all';
        const seen = await cache.get(env, 'livescore3', tour, tk, 'seen');
        const done = await cache.get(env, 'livescore3', tour, tk, 'done');
        return mergeSeenSnapshots(seen?.data, done?.data);
    } catch {
        return [];
    }
}

/** Edge snapshot every fill (free). KV only when the completed-match set changes. */
export async function persistSeenLive(env, tour, tournamentKey, snapshot, previous) {
    const tk = tournamentKey || 'all';
    try {
        await cache.setEdge(TTL.livescoreSeen, snapshot, 'livescore3', tour, tk, 'seen');
    } catch { /* edge put is already fail-soft */ }

    const nextDone = (snapshot || []).filter(s => s.stickyComplete);
    const prevDone = (previous || []).filter(s => s.stickyComplete);
    if (!completedSetChanged(prevDone, nextDone)) return;
    await cache.set(
        env,
        TTL.livescoreSeen,
        nextDone,
        'livescore3',
        tour,
        tk,
        'done',
        { skipStale: true },
    );
}
