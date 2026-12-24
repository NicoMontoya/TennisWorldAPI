// Real SQLite, real migration. The in-memory D1 double never runs this SQL.

import { beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import {
    GRADE_SQL,
    LOCK_SQL,
    SELECT_SQL,
    UPSERT_PICK_SQL,
} from './picksStore.js';

const MIGRATION = readFileSync(new URL('../migrations/0003_picks.sql', import.meta.url), 'utf8');

const MEMBER = 'member-1';
const MATCH = 'm1';
const NOW = 1_700_000_000_000;
const LOCK_AT = NOW + 60_000;

function openPicksDb() {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(MIGRATION);
    return sqlite;
}

function upsert(sqlite, { playerKey, createdAt = NOW, updatedAt = NOW, lockAt = LOCK_AT, tour = 'ATP', nowMs = NOW }) {
    return sqlite.prepare(UPSERT_PICK_SQL).run(
        MEMBER,
        MATCH,
        playerKey,
        createdAt,
        updatedAt,
        lockAt,
        tour,
        lockAt,
        nowMs,
        nowMs,
        nowMs,
    );
}

function readRow(sqlite) {
    return sqlite.prepare(`${SELECT_SQL} WHERE member_id = ? AND match_key = ?`).get(MEMBER, MATCH);
}

describe('picks SQL on real SQLite with migration 0003', () => {
    let sqlite;

    beforeEach(() => {
        sqlite = openPicksDb();
    });

    it('stores every column in the right place on the first save', () => {
        const saved = upsert(sqlite, { playerKey: '10' });
        expect(Number(saved.changes)).toBe(1);

        const row = readRow(sqlite);
        expect(row).toEqual({
            member_id: MEMBER,
            match_key: MATCH,
            picked_player_key: '10',
            created_at: NOW,
            updated_at: NOW,
            locked_at: null,
            lock_at: LOCK_AT,
            result: 'pending',
            rank_gap: null,
            player1_key: '',
            player2_key: '',
            scoreless_first_seen_at: null,
            scoreless_status_as_of: '',
            void_reason: '',
            tour: 'ATP',
        });
    });

    it('updates the player when the pick changes before lock', () => {
        upsert(sqlite, { playerKey: '10' });
        const changed = upsert(sqlite, { playerKey: '11', updatedAt: NOW + 5 });
        expect(Number(changed.changes)).toBe(1);

        const row = readRow(sqlite);
        expect(row.picked_player_key).toBe('11');
        expect(row.updated_at).toBe(NOW + 5);
        expect(row.created_at).toBe(NOW);
        expect(row.tour).toBe('ATP');
        expect(row.void_reason).toBe('');
        expect(row.locked_at).toBeNull();
    });

    it('changes nothing when saving after lock_at', () => {
        upsert(sqlite, { playerKey: '10' });
        const late = upsert(sqlite, { playerKey: '11', updatedAt: NOW + 5, nowMs: LOCK_AT });
        expect(Number(late.changes)).toBe(0);

        const row = readRow(sqlite);
        expect(row.picked_player_key).toBe('10');
        expect(row.updated_at).toBe(NOW);
    });

    it('cannot change a locked row', () => {
        upsert(sqlite, { playerKey: '10' });
        const locked = sqlite.prepare(LOCK_SQL).run(NOW + 1, '10', '11', 7, MEMBER, MATCH);
        expect(Number(locked.changes)).toBe(1);

        const blocked = upsert(sqlite, { playerKey: '11', updatedAt: NOW + 5 });
        expect(Number(blocked.changes)).toBe(0);

        const row = readRow(sqlite);
        expect(row.picked_player_key).toBe('10');
        expect(row.locked_at).toBe(NOW + 1);
        expect(row.player1_key).toBe('10');
        expect(row.player2_key).toBe('11');
        expect(row.rank_gap).toBe(7);
    });

    it('runs lock, grade, and select statements', () => {
        upsert(sqlite, { playerKey: '10' });

        const locked = sqlite.prepare(LOCK_SQL).run(NOW + 1, '10', '11', 7, MEMBER, MATCH);
        expect(Number(locked.changes)).toBe(1);

        const graded = sqlite.prepare(GRADE_SQL).run(
            'correct', '', null, '',
            MEMBER, MATCH,
            'correct', '', null, '',
        );
        expect(Number(graded.changes)).toBe(1);

        const listed = sqlite.prepare(SELECT_SQL).all();
        expect(listed).toHaveLength(1);
        expect(listed[0].result).toBe('correct');
        expect(listed[0].void_reason).toBe('');
        expect(listed[0].tour).toBe('ATP');

        const byMember = sqlite.prepare(`${SELECT_SQL} WHERE member_id = ?`).all(MEMBER);
        expect(byMember).toHaveLength(1);

        const one = readRow(sqlite);
        expect(one.picked_player_key).toBe('10');
        expect(one.locked_at).toBe(NOW + 1);
        expect(one.result).toBe('correct');
    });
});
