import { decideGrade } from './picksGrade.js';
import { rowLocked, plannedLock, SCHEDULE_MAX_AGE_MS } from './pickMatches.js';

// Display state only. Grades, points eligibility and locks are decided by the
// existing server code; this function neither writes nor fetches anything.
export function positionState(pick, lock, match, graded, counts, nowMs) {
    if (pick.result === 'void') return { state: 'void', provisionalResult: null, pickPoints: 0 };
    if (pick.result === 'correct' || pick.result === 'wrong') {
        if (!counts) return { state: 'not_counted', provisionalResult: null, pickPoints: 0 };
        return pick.result === 'correct'
            ? { state: 'settled_won', provisionalResult: null, pickPoints: 1 }
            : { state: 'settled_lost', provisionalResult: null, pickPoints: 0 };
    }

    const decision = match ? plannedLock(match, nowMs) : null;
    const locked = pick.locked_at != null
        || rowLocked(lock, nowMs)
        || (lock == null && Number(pick.lock_at) <= nowMs)
        || (decision != null && decision.kind !== 'unknown' && decision.locked);

    if (locked) {
        if (graded) {
            const saved = pick.pick_player_lo && pick.pick_player_hi
                ? [pick.pick_player_lo, pick.pick_player_hi]
                : null;
            const basis = saved ? { ...pick, player1_key: saved[0], player2_key: saved[1] } : pick;
            const result = decideGrade(graded, basis, nowMs);
            if (result.result === 'correct' || result.result === 'wrong' || result.result === 'void') {
                return { state: 'provisional', provisionalResult: result.result, pickPoints: 0 };
            }
            // A scoreless walkover waits 15 minutes and a newer feed status.
            if (pick.scoreless_first_seen_at != null) {
                return { state: 'provisional', provisionalResult: 'void', pickPoints: 0 };
            }
        }
        return { state: 'locked', provisionalResult: null, pickPoints: 0 };
    }

    if (!match || !decision || decision.kind === 'unknown'
        || match.scheduleFetchedAt == null
        || nowMs - match.scheduleFetchedAt > SCHEDULE_MAX_AGE_MS) {
        return { state: 'paused', provisionalResult: null, pickPoints: 0 };
    }
    // The write also refuses a pick whose own saved lock time has passed.
    if (Number(pick.lock_at) <= nowMs) {
        return { state: 'locked', provisionalResult: null, pickPoints: 0 };
    }
    return { state: 'open', provisionalResult: null, pickPoints: 0 };
}

function iso(value) {
    if (value == null || value === '') return '';
    const n = Number(value);
    if (!Number.isFinite(n)) return '';
    const date = new Date(n);
    return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

export function positionTimes(pick, lock, match, nowMs) {
    const decision = match ? plannedLock(match, nowMs) : null;
    const lockAt = lock?.lock_at ?? decision?.lockAt ?? pick.lock_at;
    return {
        startsAtUtc: match?.startsAtUtc || '',
        locksAtUtc: iso(lockAt),
    };
}

// open, locked, settled and void partition all of the member's picks.
// paused, provisional and notCounted are subsets, shown for detail.
export function positionSummary(views) {
    const summary = {
        open: 0, locked: 0, settled: 0, void: 0,
        paused: 0, provisional: 0, notCounted: 0,
        points: 0,
    };
    for (const view of views) {
        switch (view.state) {
            case 'open': summary.open++; break;
            case 'paused': summary.open++; summary.paused++; break;
            case 'locked': summary.locked++; break;
            case 'provisional': summary.locked++; summary.provisional++; break;
            case 'settled_won':
            case 'settled_lost': summary.settled++; break;
            case 'not_counted': summary.settled++; summary.notCounted++; break;
            case 'void': summary.void++; break;
        }
        summary.points += view.pickPoints || 0;
    }
    return summary;
}
