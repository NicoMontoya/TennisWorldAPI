// One permanent lock per match, keyed by tour and match_key.

import { lockDecision, statusLocks } from './picksLock.js';
import { hasSetScores } from './picksGrade.js';

export const EARLY_CLOSE_MS = 15 * 60 * 1000;
export const SCHEDULE_MAX_AGE_MS = 7 * 60 * 60 * 1000;

const key = (v) => (v == null || v === '' ? '' : String(v));

export function unorderedPair(a, b) {
    const x = key(a), y = key(b);
    if (!x || !y || x === y) return ['', ''];
    return x < y ? [x, y] : [y, x];
}

function startedEvidence(row) {
    if (statusLocks(row?.status)) return 'status';
    if (hasSetScores(row)) return 'score';
    if (key(row?.winner)) return 'score';
    return '';
}

export function plannedLock(row, nowMs) {
    const d = lockDecision(row, nowMs);
    if (d.kind === 'start' || d.kind === 'slot') {
        const at = d.lockAt - EARLY_CLOSE_MS;
        return { kind: d.kind, lockAt: at, locked: nowMs >= at, evidence: startedEvidence(row) };
    }
    if (d.kind === 'status') return { kind: 'status', lockAt: null, locked: true, evidence: 'status' };
    if (d.kind === 'unknown') return { kind: 'unknown', lockAt: null, locked: true, evidence: startedEvidence(row) };
    return { kind: d.kind, lockAt: d.lockAt, locked: d.locked, evidence: startedEvidence(row) };
}

export const matchId = (tour, matchKey) => `${tour}|${matchKey}`;

function mapRows(rows) {
    const map = new Map();
    for (const r of rows || []) map.set(matchId(r.tour, String(r.match_key)), r);
    return map;
}

// D1 refuses a statement with more than 100 bound values.
const LOCK_KEYS_PER_QUERY = 90;

export async function readLockRows(env, keys) {
    const list = Array.isArray(keys) ? keys.filter(item => item?.matchKey) : [];
    if (!list.length) return new Map();
    const matchKeys = [...new Set(list.map(item => String(item.matchKey)))];
    const rows = [];
    for (let i = 0; i < matchKeys.length; i += LOCK_KEYS_PER_QUERY) {
        const part = matchKeys.slice(i, i + LOCK_KEYS_PER_QUERY);
        const found = await env.DB.prepare(
            `SELECT * FROM pick_matches WHERE match_key IN (${part.map(() => '?').join(', ')})`,
        ).bind(...part).all();
        rows.push(...(found.results || []));
    }
    const wanted = new Set(list.map(item => matchId(item.tour || '', String(item.matchKey))));
    const loose = new Set(list.filter(item => !item.tour).map(item => String(item.matchKey)));
    return mapRows(rows.filter(row =>
        wanted.has(matchId(row.tour, String(row.match_key)))
        || loose.has(String(row.match_key))));
}

export async function readLockRowsForMatch(env, matchKey, tour) {
    if (tour) return readLockRows(env, [{ tour, matchKey }]);
    const rows = (await env.DB.prepare(
        'SELECT * FROM pick_matches WHERE match_key = ?',
    ).bind(String(matchKey)).all()).results || [];
    return mapRows(rows);
}

export function lockRowForPick(map, pick) {
    const tour = pick.pick_tour || pick.tour || '';
    if (tour) return map.get(matchId(tour, String(pick.match_key))) || null;
    for (const r of map.values()) if (String(r.match_key) === String(pick.match_key)) return r;
    return null;
}

export function rowLocked(row, nowMs) {
    if (!row) return false;
    if (row.locked_at != null) return true;
    return row.lock_at != null && Number(row.lock_at) <= nowMs;
}

export function lockKeysFrom(matches, picks) {
    const keys = [];
    for (const match of matches || []) {
        if (!match?.matchKey) continue;
        keys.push({ tour: match.tour || 'unknown', matchKey: String(match.matchKey) });
    }
    for (const pick of picks || []) {
        if (pick.result !== 'pending' && pick.locked_at != null) continue;
        keys.push({
            tour: pick.pick_tour || pick.tour || '',
            matchKey: String(pick.match_key),
        });
    }
    return keys;
}

const INSERT_ROW = `INSERT OR IGNORE INTO pick_matches (tour, match_key, lock_at, lock_kind, locked_at, lock_reason, created_at, updated_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`;

const UPDATE_ROW = `UPDATE pick_matches SET
  locked_at = CASE
     WHEN lock_at IS NOT NULL AND lock_at <= ?1 THEN ?1
     WHEN ?2 <> '' THEN ?1
     WHEN ?3 = 1 THEN ?1
     ELSE NULL END,
  lock_reason = CASE
     WHEN lock_at IS NOT NULL AND lock_at <= ?1 THEN 'time'
     WHEN ?2 <> '' THEN ?2
     WHEN ?3 = 1 THEN 'time'
     ELSE '' END,
  lock_at = CASE
     WHEN lock_at IS NOT NULL AND lock_at <= ?1 THEN lock_at
     WHEN ?4 IS NOT NULL THEN ?4
     ELSE lock_at END,
  lock_kind = CASE WHEN ?5 <> '' THEN ?5 ELSE lock_kind END,
  updated_at = ?1
WHERE tour = ?6 AND match_key = ?7 AND locked_at IS NULL
  AND (
    (lock_at IS NOT NULL AND lock_at <= ?1)
    OR ?2 <> '' OR ?3 = 1
    OR (?4 IS NOT NULL AND (lock_at IS NULL OR lock_at <> ?4))
    OR (?5 <> '' AND lock_kind <> ?5)
  )`;

export async function observeBoard(env, matches, existing, nowMs) {
    const stmts = [];
    for (const m of matches) {
        const tour = m.tour || 'unknown';
        const mk = String(m.matchKey);
        const p = plannedLock(m, nowMs);
        if (p.kind === 'unknown' && !p.evidence) continue;
        const cur = existing.get(matchId(tour, mk));
        const lockNow = p.evidence || p.locked ? 1 : 0;
        if (!cur) {
            stmts.push(env.DB.prepare(INSERT_ROW).bind(
                tour, mk, p.lockAt, p.kind === 'status' ? 'status' : p.kind,
                lockNow ? nowMs : null, lockNow ? (p.evidence || 'time') : '', nowMs));
            continue;
        }
        if (cur.locked_at != null) continue;
        const storedPast = cur.lock_at != null && Number(cur.lock_at) <= nowMs;
        const plannedChanged = p.lockAt != null && (cur.lock_at == null || Number(cur.lock_at) !== p.lockAt);
        const kindChanged = p.kind && p.kind !== 'status' && cur.lock_kind !== p.kind;
        if (storedPast || p.evidence || p.locked || plannedChanged || kindChanged) {
            stmts.push(env.DB.prepare(UPDATE_ROW).bind(
                nowMs, p.evidence, p.locked ? 1 : 0, p.lockAt, p.kind === 'status' ? '' : p.kind, tour, mk));
        }
    }
    if (stmts.length) await env.DB.batch(stmts);
    return stmts.length;
}

export async function lockDueRows(env, nowMs) {
    const r = await env.DB.prepare(`UPDATE pick_matches SET locked_at = ?1, lock_reason = CASE WHEN lock_reason = '' THEN 'time' ELSE lock_reason END, updated_at = ?1
        WHERE locked_at IS NULL AND lock_at IS NOT NULL AND lock_at <= ?1`).bind(nowMs).run();
    return Number(r?.meta?.changes || 0);
}

export async function freezeLockPairs(env, matches, rows, nowMs) {
    const stmts = [];
    for (const m of matches) {
        const cur = rows.get(matchId(m.tour || 'unknown', String(m.matchKey)));
        if (!cur || !rowLocked(cur, nowMs) || cur.lock_pair_lo) continue;
        const [lo, hi] = unorderedPair(m.player1Key, m.player2Key);
        if (!lo) continue;
        stmts.push(env.DB.prepare("UPDATE pick_matches SET lock_pair_lo = ?, lock_pair_hi = ? WHERE tour = ? AND match_key = ? AND lock_pair_lo = ''")
            .bind(lo, hi, cur.tour, cur.match_key));
    }
    if (stmts.length) await env.DB.batch(stmts);
    return stmts.length;
}

export async function recordPlayedPairs(env, graded, rows, picksByMatch, nowMs) {
    const stmts = [];
    for (const { tour, matchKey, row } of graded) {
        const cur = rows.get(matchId(tour, matchKey));
        if (!cur || !rowLocked(cur, nowMs)) continue;
        const [lo, hi] = unorderedPair(row.player1Key, row.player2Key);
        if (!lo) continue;
        if (cur.played_lo !== lo || cur.played_hi !== hi) {
            const lockDiffers = cur.lock_pair_lo && (cur.lock_pair_lo !== lo || cur.lock_pair_hi !== hi);
            const pickDiffers = (picksByMatch.get(matchId(tour, matchKey)) || []).some(p =>
                p.pick_player_lo && (p.pick_player_lo !== lo || p.pick_player_hi !== hi));
            stmts.push(env.DB.prepare(`UPDATE pick_matches SET played_lo = ?, played_hi = ?,
                swap_seen_at = CASE WHEN swap_seen_at IS NULL AND ? = 1 THEN ? ELSE swap_seen_at END
                WHERE tour = ? AND match_key = ?`)
                .bind(lo, hi, lockDiffers || pickDiffers ? 1 : 0, nowMs, tour, matchKey));
        }
    }
    if (stmts.length) await env.DB.batch(stmts);
    return stmts.length;
}

export function pickCounts(pick) {
    return Number(pick?.under_match_lock) === 1
        && !!pick?.pick_player_lo
        && !!pick?.pick_player_hi
        && Number(pick?.count_eligible) === 1;
}
