// GET  /api/picks/open   — tour singles that are not locked, with my pick
// POST /api/picks        — { matchKey, playerKey }; lock check is one D1 upsert
// GET  /api/picks/mine   — my picks, newest first, with voidReason
// GET  /api/leaderboard  — display names, points, graded, isMe. No ids, emails, rank_gap.
//
// Grading reads the 2b cache overlay only. It does not call RapidAPI and it
// does not consult statusMemory.

import { cache } from '../cache.js';
import { readFixtures, readStandings } from '../d1Store.js';
import { readFixtureBoard } from './fixtures.js';
import { fixtureTier } from '../transforms/fixtureTier.js';
import { assertMember } from './auth.js';
import { positionState, positionTimes, positionSummary } from '../picksPositions.js';
import { rateLimit } from '../security.js';
import { picksNow } from '../picksClock.js';
import { decideGrade, publicVoidReason } from '../picksGrade.js';
import { listPicks, lockPick, readPick, saveGrade, upsertPick, validConfidence } from '../picksStore.js';
import {
    observeBoard, lockDueRows, freezeLockPairs, recordPlayedPairs, readLockRows, readLockRowsForMatch,
    lockRowForPick, lockKeysFrom, rowLocked, plannedLock, unorderedPair, matchId, pickCounts,
    SCHEDULE_MAX_AGE_MS,
} from '../pickMatches.js';

const KEY_RE = /^[A-Za-z0-9:_-]{1,64}$/;
const PICKS_PER_MINUTE = 60;
// Reads regrade every pick, so the cap is per session member, not per IP.
export const LEADERBOARD_PER_MINUTE = 60;

function httpError(message, status, code) {
    const err = Object.assign(new Error(message), { status });
    if (code) err.code = code;
    return err;
}

function tierOf(row) {
    if (row?.tier === 'tour' || row?.tier === 'challenger' || row?.tier === 'itf') return row.tier;
    return fixtureTier({
        tournamentName: row?.tournamentName,
        rankName: row?.rankName,
        rankId: row?.rankId,
        eventType: row?.eventType,
    });
}

function isSingles(row) {
    const blob = `${row?.eventType || ''} ${row?.tournamentName || ''} ${row?.round || ''}`;
    if (/doubles/i.test(blob)) return false;
    if (String(row?.player1Name || '').includes('/') || String(row?.player2Name || '').includes('/')) return false;
    return true;
}

function isTourSingles(row) {
    return tierOf(row) === 'tour' && isSingles(row);
}

function playerKeys(row) {
    const p1 = row?.player1Key == null || row.player1Key === '' ? '' : String(row.player1Key);
    const p2 = row?.player2Key == null || row.player2Key === '' ? '' : String(row.player2Key);
    return [p1, p2];
}

async function loadBoard(env, nowMs) {
    const when = new Date(nowMs);
    const matches = [];
    const overlays = [];
    const refreshAt = {};
    for (const tour of ['ATP', 'WTA']) {
        const fetched = new Map();
        try {
            const listed = await env.DB.prepare(
                'SELECT match_key, fetched_at FROM fixtures WHERE tour = ?',
            ).bind(tour).all();
            for (const row of listed?.results || []) {
                const at = Date.parse(row.fetched_at || '');
                if (Number.isFinite(at)) fetched.set(String(row.match_key), at);
            }
        } catch { /* missing table or read: matches stay without a D1 time */ }
        let saved = null;
        try { saved = await readFixtures(env, { tour }); } catch { saved = null; }
        const byKey = new Map();
        for (const row of saved?.rows || []) {
            if (!row?.matchKey) continue;
            byKey.set(String(row.matchKey), {
                ...row,
                tour: row.tour || tour,
                scheduleFetchedAt: fetched.get(String(row.matchKey)) ?? null,
            });
        }
        let cached = null;
        try { cached = await cache.get(env, 'fixtures5', tour, 'all', '', ''); } catch { cached = null; }
        const kvAt = Date.parse(cached?.cachedAt || cached?.fetchedAt || '');
        refreshAt[tour] = Number.isFinite(kvAt) ? kvAt : null;
        for (const row of Array.isArray(cached?.data) ? cached.data : []) {
            if (!row?.matchKey || byKey.has(String(row.matchKey))) continue;
            byKey.set(String(row.matchKey), {
                ...row,
                tour: row.tour || tour,
                scheduleFetchedAt: Number.isFinite(kvAt) ? kvAt : null,
            });
        }
        const board = await readFixtureBoard(env, { tour }, [...byKey.values()], when);
        for (const row of board.rows) {
            if (!row?.matchKey) continue;
            const stored = byKey.get(String(row.matchKey));
            matches.push({
                ...row,
                tour: row.tour || tour,
                scheduleFetchedAt: stored?.scheduleFetchedAt ?? null,
            });
        }
        if (Array.isArray(board.overlays)) overlays.push(...board.overlays);
    }
    return { matches, overlays, refreshAt };
}

function gradeRow(schedule, overlays) {
    if (!schedule) return null;
    const key = String(schedule.matchKey);
    for (const overlay of overlays || []) {
        if (!overlay || String(overlay.matchKey || '') !== key) continue;
        const p1 = overlay.player1Key ?? overlay.player1Id;
        const p2 = overlay.player2Key ?? overlay.player2Id;
        if (p1 != null && p1 !== '' && p2 != null && p2 !== '') {
            return { ...schedule, player1Key: String(p1), player2Key: String(p2) };
        }
    }
    return schedule;
}

async function loadRanks(env) {
    const ranks = new Map();
    for (const tour of ['ATP', 'WTA']) {
        let saved = null;
        try { saved = await readStandings(env, tour); } catch { saved = null; }
        for (const row of saved?.rows || []) {
            const rank = Number(row?.rank);
            if (!row?.playerKey || !Number.isInteger(rank) || rank <= 0) continue;
            ranks.set(String(row.playerKey), rank);
        }
    }
    return ranks;
}

function rankGapFor(p1, p2, ranks) {
    const left = ranks.get(String(p1 || ''));
    const right = ranks.get(String(p2 || ''));
    if (!Number.isInteger(left) || !Number.isInteger(right)) return null;
    return Math.abs(left - right);
}

function seenAt(value) {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function sameDecision(pick, decision) {
    return pick.result === decision.result
        && (pick.void_reason || '') === (decision.voidReason || '')
        && seenAt(pick.scoreless_first_seen_at) === seenAt(decision.firstSeenAt)
        && (pick.scoreless_status_as_of || '') === (decision.statusAsOf || '');
}

function tourOf(row) {
    return row?.tour || 'unknown';
}

function matchScheduleOld(match, nowMs) {
    const snap = match?.scheduleFetchedAt;
    if (snap == null) return true;
    return nowMs - snap > SCHEDULE_MAX_AGE_MS;
}

export function pausedToursOf(board, nowMs) {
    const paused = [];
    for (const tour of ['ATP', 'WTA']) {
        const refresh = board.refreshAt?.[tour];
        // An old tour refresh can't show that the tour has no upcoming matches,
        // so it pauses the tour before the empty check (spec 3.4).
        if (refresh != null && nowMs - refresh > SCHEDULE_MAX_AGE_MS) { paused.push(tour); continue; }
        const upcoming = (board.matches || []).filter(match =>
            tourOf(match) === tour && isTourSingles(match) && !plannedLock(match, nowMs).locked);
        if (!upcoming.length) continue;
        const noneFresh = upcoming.every(match => matchScheduleOld(match, nowMs));
        const refreshOld = refresh == null ? noneFresh : nowMs - refresh > SCHEDULE_MAX_AGE_MS;
        if (refreshOld || noneFresh) paused.push(tour);
    }
    return paused;
}

async function reconcileList(env, picks, board, nowMs) {
    const tourSingles = board.matches.filter(isTourSingles);
    const all = picks.length === (await listPicks(env)).length ? picks : await listPicks(env);
    let rows = await readLockRows(env, lockKeysFrom(tourSingles, all));
    let wrote = await observeBoard(env, tourSingles, rows, nowMs);
    wrote += await lockDueRows(env, nowMs);
    if (wrote) rows = await readLockRows(env, lockKeysFrom(tourSingles, all));
    const frozen = await freezeLockPairs(env, tourSingles, rows, nowMs);
    if (frozen) rows = await readLockRows(env, lockKeysFrom(tourSingles, all));

    const byKey = new Map();
    for (const row of board.matches) byKey.set(matchId(tourOf(row), String(row.matchKey)), row);
    // Both rankings lists are a few thousand rows. Read them only to lock a pick.
    let ranks = null;

    for (const pick of all) {
        if (pick.locked_at != null) continue;
        const lock = lockRowForPick(rows, pick);
        const due = rowLocked(lock, nowMs) || (lock == null && Number(pick.lock_at) <= nowMs);
        if (!due) continue;
        const schedule = lock ? byKey.get(matchId(lock.tour, String(pick.match_key))) : null;
        const [p1, p2] = lock?.lock_pair_lo ? [lock.lock_pair_lo, lock.lock_pair_hi] : playerKeys(schedule || {});
        if (!ranks) ranks = await loadRanks(env);
        await lockPick(env, {
            lockedAt: lock?.locked_at ?? nowMs,
            player1Key: p1,
            player2Key: p2,
            rankGap: rankGapFor(p1, p2, ranks),
            memberId: pick.member_id,
            matchKey: pick.match_key,
        });
    }

    const fresh = await listPicks(env);
    const graded = [];
    for (const row of board.matches) {
        const id = matchId(tourOf(row), String(row.matchKey));
        if (rows.has(id)) graded.push({ tour: tourOf(row), matchKey: String(row.matchKey), row: gradeRow(row, board.overlays) });
    }
    const picksByMatch = new Map();
    for (const p of fresh) {
        const lock = lockRowForPick(rows, p);
        if (!lock) continue;
        const id = matchId(lock.tour, String(p.match_key));
        if (!picksByMatch.has(id)) picksByMatch.set(id, []);
        picksByMatch.get(id).push(p);
    }
    if (await recordPlayedPairs(env, graded, rows, picksByMatch, nowMs)) {
        rows = await readLockRows(env, lockKeysFrom(tourSingles, fresh));
    }

    for (const pick of fresh) {
        const lock = lockRowForPick(rows, pick);
        const schedule = lock ? byKey.get(matchId(lock.tour, String(pick.match_key))) || null : null;
        await gradeOne(env, pick, lock, schedule ? gradeRow(schedule, board.overlays) : null, nowMs);
    }
    if (!picks.length) return picks;
    const ids = new Set(picks.map(p => p.member_id + '|' + p.match_key));
    return (await listPicks(env)).filter(p => ids.has(p.member_id + '|' + p.match_key));
}

function savedPair(pick) {
    if (pick.pick_player_lo && pick.pick_player_hi) return [pick.pick_player_lo, pick.pick_player_hi];
    return unorderedPair(pick.player1_key, pick.player2_key);
}

function fixturePair(match) {
    const [p1, p2] = playerKeys(match || {});
    return unorderedPair(p1, p2);
}

// Before lock, a saved pair that no longer matches the fixture is shown as
// player_changed. The stored row is left alone, so the original pair coming
// back shows the saved pick and confidence again. Pair order does not matter.
function pairChangedBeforeLock(pick, match, lock, nowMs) {
    if (!pick || !match) return false;
    if (pick.locked_at != null || rowLocked(lock, nowMs)) return false;
    const saved = savedPair(pick);
    const now = fixturePair(match);
    return Boolean(saved[0] && now[0] && (saved[0] !== now[0] || saved[1] !== now[1]));
}

function shownPick(pick, match, lock, nowMs) {
    if (!pairChangedBeforeLock(pick, match, lock, nowMs)) {
        if (pick?.result === 'void' && pick.void_reason === 'player_changed'
            && pick.locked_at == null && !rowLocked(lock, nowMs) && match) {
            const saved = savedPair(pick);
            const now = fixturePair(match);
            if (saved[0] && now[0] && saved[0] === now[0] && saved[1] === now[1]) {
                return { ...pick, result: 'pending', void_reason: '' };
            }
        }
        return pick;
    }
    return { ...pick, result: 'void', void_reason: 'player_changed', confidence: null };
}

async function setPick(env, pick, result, reason, extra = {}) {
    if (pick.result === result && (pick.void_reason || '') === reason
        && (extra.firstSeenAt === undefined || seenAt(pick.scoreless_first_seen_at) === seenAt(extra.firstSeenAt))
        && (extra.statusAsOf === undefined || (pick.scoreless_status_as_of || '') === (extra.statusAsOf || ''))) return;
    await saveGrade(env, {
        result,
        voidReason: reason,
        firstSeenAt: extra.firstSeenAt === undefined ? pick.scoreless_first_seen_at : extra.firstSeenAt,
        statusAsOf: extra.statusAsOf === undefined ? pick.scoreless_status_as_of : extra.statusAsOf,
        memberId: pick.member_id,
        matchKey: pick.match_key,
    });
    pick.result = result;
    pick.void_reason = reason;
}

async function gradeOne(env, pick, lock, schedule, nowMs) {
    const locked = pick.locked_at != null || rowLocked(lock, nowMs);
    const saved = savedPair(pick);
    if (!locked) {
        // A pair change before lock is a read-time view. Do not rewrite the row.
        return;
    }
    if (pick.result === 'correct' || pick.result === 'wrong') return;
    if (pick.result === 'void' && (pick.void_reason === 'cancelled' || pick.void_reason === 'player_changed')) return;
    if (lock && lock.swap_seen_at != null && saved[0]) {
        const played = [lock.played_lo, lock.played_hi];
        const frozen = [lock.lock_pair_lo, lock.lock_pair_hi];
        if ((played[0] && (played[0] !== saved[0] || played[1] !== saved[1]))
            || (frozen[0] && (frozen[0] !== saved[0] || frozen[1] !== saved[1]))) {
            await setPick(env, pick, 'void', 'player_changed');
            return;
        }
    }
    if (!schedule) return;
    const basis = saved[0]
        ? { ...pick, player1_key: saved[0], player2_key: saved[1] }
        : pick;
    const decision = decideGrade(schedule, basis, nowMs);
    if (sameDecision(pick, decision)) return;
    await saveGrade(env, {
        result: decision.result,
        firstSeenAt: decision.firstSeenAt,
        statusAsOf: decision.statusAsOf,
        voidReason: decision.voidReason,
        memberId: pick.member_id,
        matchKey: pick.match_key,
    });
}

function mineView(pick, match) {
    const [p1, p2] = playerKeys(match || {});
    const picked = String(pick.picked_player_key || '');
    const pickedName = picked && picked === p1
        ? (match?.player1Name || '')
        : picked === p2 ? (match?.player2Name || '') : '';
    return {
        matchKey: String(pick.match_key),
        tournamentName: match?.tournamentName || '',
        round: match?.round || '',
        status: match?.status || '',
        result: pick.result,
        voidReason: pick.result === 'void' ? publicVoidReason(pick.void_reason) : null,
        pickedPlayerKey: picked,
        pickedPlayerName: pickedName,
        player1Key: p1,
        player1Name: match?.player1Name || '',
        player2Key: p2,
        player2Name: match?.player2Name || '',
        updatedAt: Number(pick.updated_at),
        lockedAt: pick.locked_at == null ? null : Number(pick.locked_at),
        confidence: pick.result === 'void' && publicVoidReason(pick.void_reason) === 'player_changed'
            ? null
            : (pick.confidence == null ? null : Number(pick.confidence)),
    };
}

async function displayNameFor(env, email) {
    let user = null;
    try {
        user = await env.TENNIS_CACHE.get(`_user:${String(email).toLowerCase()}`, 'json');
    } catch { user = null; }
    const name = typeof user?.displayName === 'string' ? user.displayName.trim() : '';
    if (!name || name.includes('@') || name.length > 24) return 'Member';
    return name;
}

function gradedAt(pick) {
    if (pick.result !== 'correct' && pick.result !== 'wrong') return null;
    const updated = Number(pick.updated_at);
    return Number.isFinite(updated) ? updated : 0;
}

// Rank order, highest first:
//   1. points descending
//   2. accuracy descending, accuracy = points / graded. Compared by
//      cross-multiplying integers, never floats. A member with 0 graded
//      ranks below any member with graded > 0 at the same points.
//   3. earlier latest graded pick ranks higher. That time is the updated_at
//      of the member's latest correct or wrong pick. Pending and void picks
//      do not move it.
//   4. display name (en), then member id. This only orders a tie. It is not
//      a rank break, and the member id is never copied onto the response.
// Rows share a rank when points, accuracy, and latest-graded time all match.
// `me` is the session email from assertMember. isMe is that comparison.
function accuracyOrder(a, b) {
    const ag = a.graded;
    const bg = b.graded;
    if (ag <= 0 || bg <= 0) {
        if (ag > 0) return -1;
        if (bg > 0) return 1;
        return 0;
    }
    return (b.points * ag) - (a.points * bg);
}

// PICKS_COUNT_PAUSED_FROM is a Worker variable, not a route. Counting is on
// only when the raw value is exactly off. Every other value, including a
// missing value, an empty value, or a UTC time, pauses the leaderboard:
// data is [] and countingPaused is true.
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

export function readPicksCountPause(env) {
    const raw = env?.PICKS_COUNT_PAUSED_FROM;
    if (raw === 'off') return { countingPaused: false, pauseAll: false, fromMs: null };
    if (raw == null || raw === '') return { countingPaused: true, pauseAll: true, fromMs: null };
    const text = String(raw);
    const fromMs = Date.parse(text);
    if (!ISO_UTC_RE.test(text) || !Number.isFinite(fromMs)) {
        console.error('[picks] PICKS_COUNT_PAUSED_FROM is not off; leaderboard counting is paused');
        return { countingPaused: true, pauseAll: true, fromMs: null };
    }
    return { countingPaused: true, pauseAll: false, fromMs };
}

function leaderboardOf(picks, names, me) {
    const sessionId = typeof me === 'string' ? me : '';
    const byMember = new Map();
    for (const pick of picks) {
        let row = byMember.get(pick.member_id);
        if (!row) {
            row = { points: 0, graded: 0, latestGraded: null };
            byMember.set(pick.member_id, row);
        }
        const at = gradedAt(pick);
        if (at == null) continue;
        if (row.latestGraded == null || at > row.latestGraded) row.latestGraded = at;
        if (pick.result === 'correct') row.points += 1;
        row.graded += 1;
    }
    const ranked = [...byMember.entries()].filter(([, row]) => row.graded > 0);
    const atOf = (row) => (row.latestGraded == null ? Number.POSITIVE_INFINITY : row.latestGraded);
    const sameStanding = (left, right) => left.points === right.points
        && accuracyOrder(left, right) === 0
        && atOf(left) === atOf(right);
    ranked.sort((a, b) => {
        if (b[1].points !== a[1].points) return b[1].points - a[1].points;
        const byAccuracy = accuracyOrder(a[1], b[1]);
        if (byAccuracy !== 0) return byAccuracy;
        if (atOf(a[1]) !== atOf(b[1])) return atOf(a[1]) - atOf(b[1]);
        const byName = (names.get(a[0]) || '').localeCompare(names.get(b[0]) || '', 'en');
        if (byName !== 0) return byName;
        return String(a[0]).localeCompare(String(b[0]), 'en');
    });
    let rank = 0;
    let prev = null;
    return ranked.map(([memberId, row], index) => {
        if (!prev || !sameStanding(prev, row)) {
            rank = index + 1;
            prev = row;
        }
        return {
            rank,
            displayName: names.get(memberId) || 'Member',
            points: row.points,
            graded: row.graded,
            isMe: memberId === sessionId,
        };
    });
}

async function readJson(request) {
    try {
        const body = await request.json();
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError('Invalid JSON', 400);
        return body;
    } catch (err) {
        if (err.status) throw err;
        throw httpError('Invalid JSON', 400);
    }
}

export async function handlePicksOpen(request, env) {
    const user = await assertMember(request, env);
    const nowMs = picksNow();
    const board = await loadBoard(env, nowMs);
    const picks = await reconcileList(env, await listPicks(env, user.email), board, nowMs);
    const matches = board.matches;
    const locks = await readLockRows(env, lockKeysFrom(matches.filter(isTourSingles), picks));
    const mine = new Map();
    for (const pick of picks) {
        const t = pick.pick_tour || pick.tour || '';
        mine.set((t ? t + '|' : '') + String(pick.match_key), pick);
    }
    const mineFor = (match) => {
        const k = String(match.matchKey);
        const t = tourOf(match);
        if (mine.has(t + '|' + k)) return mine.get(t + '|' + k);
        const loose = mine.get(k);
        if (!loose) return undefined;
        return matches.filter(r => String(r.matchKey) === k && isTourSingles(r)).length === 1 ? loose : undefined;
    };
    const open = [];
    const hiddenTours = new Set();
    for (const match of matches) {
        if (!isTourSingles(match)) continue;
        const [p1, p2] = playerKeys(match);
        if (!p1 || !p2 || p1 === p2) continue;
        const decision = plannedLock(match, nowMs);
        if (decision.kind === 'unknown' || decision.locked) continue;
        if (rowLocked(locks.get(matchId(tourOf(match), String(match.matchKey))), nowMs)) continue;
        if (matchScheduleOld(match, nowMs)) {
            hiddenTours.add(tourOf(match));
            continue;
        }
        const stored = mineFor(match);
        const lock = locks.get(matchId(tourOf(match), String(match.matchKey)));
        const changed = pairChangedBeforeLock(stored, match, lock, nowMs);
        const pick = changed ? null : stored;
        open.push({
            matchKey: String(match.matchKey),
            tournamentKey: String(match.tournamentKey || ''),
            tournamentName: match.tournamentName || '',
            tour: match.tour || '',
            tier: 'tour',
            round: match.round || '',
            date: match.date || '',
            time: match.time || '',
            startsAtUtc: match.startsAtUtc || '',
            locksAtUtc: new Date(decision.lockAt).toISOString(),
            lockKind: decision.kind,
            status: match.status || 'Not Started',
            player1Key: p1,
            player1Name: match.player1Name || '',
            player2Key: p2,
            player2Name: match.player2Name || '',
            pick: pick ? String(pick.picked_player_key) : null,
            confidence: pick && pick.confidence != null ? Number(pick.confidence) : null,
        });
    }
    open.sort((a, b) => (a.locksAtUtc || '').localeCompare(b.locksAtUtc || '')
        || a.tournamentName.localeCompare(b.tournamentName)
        || a.matchKey.localeCompare(b.matchKey));
    const pausedTours = pausedToursOf(board, nowMs);
    return {
        matches: open,
        pausedTours,
        someHidden: [...hiddenTours].some(tour => !pausedTours.includes(tour)),
    };
}

export async function handlePicksSave(request, env) {
    const user = await assertMember(request, env);
    const body = await readJson(request);
    const matchKey = typeof body.matchKey === 'string' ? body.matchKey.trim() : '';
    const playerKey = typeof body.playerKey === 'string' ? body.playerKey.trim() : '';
    if (!KEY_RE.test(matchKey) || !KEY_RE.test(playerKey)) {
        throw httpError('matchKey and playerKey are required', 400);
    }
    const hasConfidence = Object.prototype.hasOwnProperty.call(body, 'confidence');
    if (hasConfidence && body.confidence !== null && !validConfidence(body.confidence)) {
        throw httpError('confidence must be an integer from 50 to 99 or null.', 400, 'bad_confidence');
    }
    await rateLimit(env, request, 'picks', {
        max: PICKS_PER_MINUTE,
        windowSec: 60,
        subject: user.email,
        retryAfter: true,
        message: (seconds) => `Too many changes. Try again in ${seconds}s.`,
    });
    const nowMs = picksNow();
    const board = await loadBoard(env, nowMs);
    const matches = board.matches;
    const wantTour = typeof body.tour === 'string' ? body.tour.trim().toUpperCase() : '';
    if (wantTour && wantTour !== 'ATP' && wantTour !== 'WTA') throw httpError('tour must be ATP or WTA', 400);
    const candidates = matches.filter(row => String(row.matchKey) === matchKey && isTourSingles(row)
        && (!wantTour || tourOf(row) === wantTour));
    if (candidates.length > 1) throw httpError('Say which tour this match is on.', 400, 'tour_required');
    const match = candidates[0];
    if (!match) {
        const locks = await readLockRowsForMatch(env, matchKey, wantTour);
        for (const row of locks.values()) {
            if (rowLocked(row, nowMs)) throw httpError('That match is locked.', 409, 'locked');
        }
        throw httpError("That match isn't open for picks.", 400);
    }
    const [p1, p2] = playerKeys(match);
    if (!p1 || !p2 || p1 === p2) throw httpError("That match isn't open for picks.", 400);
    if (playerKey !== p1 && playerKey !== p2) throw httpError('Pick one of the two players.', 400);
    const decision = plannedLock(match, nowMs);
    if (decision.kind === 'unknown') throw httpError("That match isn't open for picks.", 400);
    const tour = tourOf(match);
    const earlyLocks = await readLockRowsForMatch(env, matchKey, tour);
    const alreadyLocked = decision.locked || rowLocked(earlyLocks.get(matchId(tour, matchKey)), nowMs);
    if (!alreadyLocked && matchScheduleOld(match, nowMs)) {
        throw httpError('This match is paused while we update the schedule.', 503, 'schedule_old');
    }
    const held = await readPick(env, user.email, matchKey);
    const heldTour = held ? (held.pick_tour || held.tour || '') : '';
    if (held && heldTour && heldTour !== tour) {
        throw httpError('You already have a pick on the other tour with this match id.', 409, 'other_tour');
    }
    let locks = await readLockRowsForMatch(env, matchKey, tour);
    if (await observeBoard(env, [match], locks, nowMs)) locks = await readLockRowsForMatch(env, matchKey, tour);
    if (decision.locked || rowLocked(locks.get(matchId(tour, matchKey)), nowMs)) {
        const lock = locks.get(matchId(tour, matchKey));
        if (held) {
            await lockPick(env, {
                lockedAt: lock?.locked_at ?? nowMs,
                player1Key: p1,
                player2Key: p2,
                rankGap: rankGapFor(p1, p2, await loadRanks(env)),
                memberId: user.email,
                matchKey,
            });
        }
        throw httpError('That match is locked.', 409, 'locked');
    }
    const [pairLo, pairHi] = unorderedPair(p1, p2);
    const wrote = await upsertPick(env, {
        memberId: user.email,
        matchKey,
        playerKey,
        createdAt: nowMs,
        updatedAt: nowMs,
        lockAt: decision.lockAt,
        tour,
        pairLo,
        pairHi,
        ...(hasConfidence ? { confidence: body.confidence } : {}),
    }, nowMs);
    const saved = await readPick(env, user.email, matchKey);
    if (!saved) throw httpError("Couldn't save this pick.", 500);
    if (wrote !== 1) {
        const storedLocked = saved.locked_at != null || Number(saved.lock_at) <= nowMs;
        locks = await readLockRowsForMatch(env, matchKey, tour);
        const matchLocked = decision.locked || rowLocked(locks.get(matchId(tour, matchKey)), nowMs);
        if (matchLocked || storedLocked) {
            await lockPick(env, {
                lockedAt: saved.locked_at == null ? nowMs : saved.locked_at,
                player1Key: p1,
                player2Key: p2,
                rankGap: rankGapFor(p1, p2, await loadRanks(env)),
                memberId: user.email,
                matchKey,
            });
            throw httpError('That match is locked.', 409, 'locked');
        }
    }
    return {
        matchKey,
        pickedPlayerKey: String(saved.picked_player_key),
        result: saved.result || 'pending',
        voidReason: null,
        locksAtUtc: new Date(decision.lockAt).toISOString(),
        confidence: saved.confidence == null ? null : Number(saved.confidence),
    };
}

export async function handlePicksMine(request, env) {
    const user = await assertMember(request, env);
    const nowMs = picksNow();
    const board = await loadBoard(env, nowMs);
    const picks = await reconcileList(env, await listPicks(env, user.email), board, nowMs);
    const locksForMine = await readLockRows(env, lockKeysFrom(board.matches.filter(isTourSingles), picks));
    const pause = readPicksCountPause(env);
    const views = picks
        .slice()
        .sort((a, b) => Number(b.updated_at) - Number(a.updated_at) || String(b.match_key).localeCompare(String(a.match_key)))
        .map(pick => {
            const lock = lockRowForPick(locksForMine, pick);
            const t = lock ? lock.tour : (pick.pick_tour || pick.tour || '');
            const same = board.matches.filter(row => String(row.matchKey) === String(pick.match_key));
            const match = t ? same.find(row => tourOf(row) === t) : (same.length === 1 ? same[0] : undefined);
            const shown = shownPick(pick, match, lock, nowMs);
            const view = { ...mineView(shown, match), tour: t || (match ? tourOf(match) : '') };
            if (shown.result === 'correct' || shown.result === 'wrong') {
                view.counts = !pause.countingPaused && pickCounts(shown);
            }
            Object.assign(view, positionState(shown, lock, match,
                match ? gradeRow(match, board.overlays) : null, view.counts === true, nowMs),
                positionTimes(shown, lock, match, nowMs));
            return view;
        });
    return { picks: views, summary: positionSummary(views) };
}

export async function handleLeaderboard(request, env) {
    const user = await assertMember(request, env);
    // Session member, not the client IP and not any query param. A limited
    // member must not lock or regrade picks.
    await rateLimit(env, request, 'leaderboard', {
        max: LEADERBOARD_PER_MINUTE,
        windowSec: 60,
        subject: user.email,
        retryAfter: true,
    });
    const nowMs = picksNow();
    const board = await loadBoard(env, nowMs);
    const pause = readPicksCountPause(env);
    const picks = await reconcileList(env, await listPicks(env), board, nowMs);
    if (pause.countingPaused) {
        return { rows: [], countingPaused: true };
    }
    const counting = picks.filter(pickCounts);
    const names = new Map();
    for (const pick of counting) {
        if (names.has(pick.member_id)) continue;
        names.set(pick.member_id, await displayNameFor(env, pick.member_id));
    }
    return {
        rows: leaderboardOf(counting, names, user.email),
        countingPaused: false,
    };
}
