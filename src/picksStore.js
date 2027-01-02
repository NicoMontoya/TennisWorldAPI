// D1 picks. The lock check is the upsert's WHERE, not a read followed by a write.

const COLUMNS = `member_id, match_key, picked_player_key, created_at, updated_at, locked_at, lock_at,
    result, rank_gap, player1_key, player2_key, scoreless_first_seen_at, scoreless_status_as_of, void_reason, tour`;

const GUARD = `NOT EXISTS (SELECT 1 FROM pick_matches m
        WHERE m.match_key = ? AND (m.tour = ? OR ? = '')
          AND (m.locked_at IS NOT NULL OR (m.lock_at IS NOT NULL AND m.lock_at <= ?)))`;

// Omitted confidence is kept only for the same player against the same opponent.
const KEEP_CONFIDENCE_SQL = `CASE WHEN picks.picked_player_key <> excluded.picked_player_key
        OR picks.pick_player_lo <> excluded.pick_player_lo
        OR picks.pick_player_hi <> excluded.pick_player_hi
    THEN NULL ELSE picks.confidence END`;

const buildUpsertSql = (explicitConfidence) => `INSERT INTO picks (${COLUMNS}, pick_tour, pick_player_lo, pick_player_hi, picked_at, under_match_lock, confidence)
SELECT ?, ?, ?, ?, ?, NULL, ?, 'pending', NULL, '', '', NULL, '', '', ?, ?, ?, ?, ?, 1, ?
WHERE ? > ?
  AND ${GUARD}
ON CONFLICT(member_id, match_key) DO UPDATE SET
    picked_player_key = excluded.picked_player_key,
    confidence = ${explicitConfidence ? 'excluded.confidence' : KEEP_CONFIDENCE_SQL},
    updated_at = CASE
        WHEN picks.picked_player_key = excluded.picked_player_key THEN picks.updated_at
        ELSE excluded.updated_at
    END,
    picked_at = CASE
        WHEN picks.picked_player_key = excluded.picked_player_key AND picks.result <> 'void' THEN picks.picked_at
        ELSE excluded.picked_at
    END,
    lock_at = excluded.lock_at,
    tour = excluded.tour,
    pick_tour = excluded.pick_tour,
    pick_player_lo = excluded.pick_player_lo,
    pick_player_hi = excluded.pick_player_hi,
    under_match_lock = 1,
    result = CASE WHEN picks.result = 'void' AND picks.void_reason = 'player_changed' THEN 'pending' ELSE picks.result END,
    void_reason = CASE WHEN picks.result = 'void' AND picks.void_reason = 'player_changed' THEN '' ELSE picks.void_reason END
WHERE picks.locked_at IS NULL AND excluded.lock_at > ?
  AND (picks.lock_at > ? OR (picks.result = 'void' AND picks.void_reason = 'player_changed'))
  AND (picks.picked_player_key <> excluded.picked_player_key
       OR picks.lock_at IS NOT excluded.lock_at
       OR picks.pick_tour <> excluded.pick_tour
       OR picks.pick_player_lo <> excluded.pick_player_lo
       OR picks.pick_player_hi <> excluded.pick_player_hi
       OR picks.under_match_lock <> 1
       OR picks.confidence IS NOT (${explicitConfidence ? 'excluded.confidence' : KEEP_CONFIDENCE_SQL})
       OR (picks.result = 'void' AND picks.void_reason = 'player_changed'))
  AND ${GUARD}`;

export const UPSERT_PICK_SQL = buildUpsertSql(false);

export function validConfidence(value) {
    return Number.isInteger(value) && value >= 50 && value <= 99;
}

const LOCK_SQL = `UPDATE picks SET locked_at = ?, player1_key = ?, player2_key = ?, rank_gap = ?
WHERE member_id = ? AND match_key = ? AND locked_at IS NULL`;

const GRADE_SQL = `UPDATE picks SET result = ?, void_reason = ?, scoreless_first_seen_at = ?, scoreless_status_as_of = ?
WHERE member_id = ? AND match_key = ?
AND (result != ? OR void_reason != ? OR IFNULL(scoreless_first_seen_at, -1) != IFNULL(?, -1) OR scoreless_status_as_of != ?)`;

const SELECT_SQL = `SELECT ${COLUMNS}, pick_tour, pick_player_lo, pick_player_hi, picked_at, under_match_lock, count_eligible, confidence FROM picks`;

function db(env) {
    if (!env?.DB || typeof env.DB.prepare !== 'function') {
        throw Object.assign(new Error('Pick store unavailable'), { status: 500 });
    }
    return env.DB;
}

function changesOf(result) {
    const n = Number(result?.meta?.changes ?? result?.changes ?? 0);
    return Number.isFinite(n) ? n : 0;
}

export async function upsertPick(env, row, nowMs) {
    const explicitConfidence = row.confidence !== undefined;
    const confidence = explicitConfidence ? row.confidence : null;
    if (confidence !== null && !validConfidence(confidence)) {
        throw new Error('Invalid stored confidence');
    }
    const tour = row.tour || '';
    const guard = [row.matchKey, tour, tour, nowMs];
    const result = await db(env).prepare(buildUpsertSql(explicitConfidence)).bind(
        row.memberId,
        row.matchKey,
        row.playerKey,
        row.createdAt,
        row.updatedAt,
        row.lockAt,
        tour,
        tour,
        row.pairLo || '',
        row.pairHi || '',
        nowMs,
        confidence,
        row.lockAt,
        nowMs,
        ...guard,
        nowMs,
        nowMs,
        ...guard,
    ).run();
    return changesOf(result);
}

export async function lockPick(env, row) {
    const result = await db(env).prepare(LOCK_SQL).bind(
        row.lockedAt,
        row.player1Key,
        row.player2Key,
        row.rankGap,
        row.memberId,
        row.matchKey,
    ).run();
    return changesOf(result);
}

export async function saveGrade(env, row) {
    const reason = row.voidReason || '';
    const firstSeen = row.firstSeenAt == null || row.firstSeenAt === '' ? null : Number(row.firstSeenAt);
    const asOf = row.statusAsOf || '';
    const result = await db(env).prepare(GRADE_SQL).bind(
        row.result,
        reason,
        firstSeen,
        asOf,
        row.memberId,
        row.matchKey,
        row.result,
        reason,
        firstSeen,
        asOf,
    ).run();
    return changesOf(result);
}

export async function listPicks(env, memberId) {
    const sql = memberId ? `${SELECT_SQL} WHERE member_id = ?` : SELECT_SQL;
    const stmt = db(env).prepare(sql);
    const bound = memberId ? stmt.bind(memberId) : stmt;
    const listed = await bound.all();
    return listed?.results || [];
}

export async function readPick(env, memberId, matchKey) {
    const row = await db(env).prepare(`${SELECT_SQL} WHERE member_id = ? AND match_key = ?`)
        .bind(memberId, matchKey)
        .first();
    return row || null;
}
