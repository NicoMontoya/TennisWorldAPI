import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

const migrationDir = new URL('../migrations/', import.meta.url);
const rollbackPath = new URL('../migrations-manual/0005_picks_lock.rollback.sql', import.meta.url);

function applyNamed(db, names) {
    for (const name of names) db.exec(readFileSync(new URL(name, migrationDir), 'utf8'));
}

function baseDb({ withPicks = true } = {}) {
    const db = new DatabaseSync(':memory:');
    const names = readdirSync(migrationDir).filter(name => name.endsWith('.sql') && name < '0005').sort();
    applyNamed(db, withPicks ? names : names.filter(name => name !== '0003_picks.sql'));
    return db;
}

function schema(db) {
    return db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
        .all().map(row => `${row.type} ${row.name} :: ${row.sql}`).join('\n');
}

describe('0005 picks lock migration', () => {
    it('applies on empty picks and rollback restores the schema', () => {
        const db = baseDb();
        const before = schema(db);
        db.exec(readFileSync(new URL('0005_picks_lock.sql', migrationDir), 'utf8'));
        expect(db.prepare('SELECT COUNT(*) n FROM pick_matches').get().n).toBe(0);
        db.exec(readFileSync(rollbackPath, 'utf8'));
        expect(schema(db)).toBe(before);
    });

    it('backfills seeded picks and rollback leaves those picks identical', () => {
        const db = baseDb();
        const before = schema(db);
        const now = Date.now();
        const ins = db.prepare(`INSERT INTO picks (member_id, match_key, picked_player_key, created_at, updated_at, locked_at, lock_at, result, player1_key, player2_key, tour) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
        ins.run('a', 'mA', '10', 1, 1, 5, 5, 'correct', '10', '11', 'ATP');
        ins.run('a', 'mB', '20', 1, 1, null, now - 3600e3, 'pending', '', '', 'ATP');
        ins.run('a', 'mC', '31', 1, 1, null, now + 86400e3, 'pending', '', '', 'WTA');
        ins.run('a', 'mD', '41', 1, 1, null, now + 86400e3, 'pending', '', '', '');
        const picksBefore = JSON.stringify(db.prepare('SELECT * FROM picks ORDER BY match_key').all());
        db.prepare('INSERT INTO fixtures (tour, match_key, payload, fetched_at) VALUES (?,?,?,?)')
            .run('WTA', 'mC', JSON.stringify({ player1Key: 30, player2Key: '31' }), 'x');
        db.exec(readFileSync(new URL('0005_picks_lock.sql', migrationDir), 'utf8'));
        expect(db.prepare("SELECT locked_at IS NOT NULL AS locked, lock_reason FROM pick_matches WHERE match_key = 'mA'").get())
            .toMatchObject({ locked: 1, lock_reason: 'backfill_locked' });
        expect(db.prepare("SELECT under_match_lock FROM picks WHERE match_key = 'mA'").get().under_match_lock).toBe(0);
        expect(() => db.exec("UPDATE pick_matches SET locked_at = NULL WHERE match_key='mA'")).toThrow(/permanent/);
        db.exec(readFileSync(rollbackPath, 'utf8'));
        expect(schema(db)).toBe(before);
        expect(JSON.stringify(db.prepare('SELECT * FROM picks ORDER BY match_key').all())).toBe(picksBefore);
    });

    it('fails cleanly when 0003 is not applied', () => {
        const db = baseDb({ withPicks: false });
        const before = schema(db);
        db.exec('BEGIN');
        expect(() => db.exec(readFileSync(new URL('0005_picks_lock.sql', migrationDir), 'utf8'))).toThrow(/no such table: picks/);
        db.exec('ROLLBACK');
        expect(schema(db)).toBe(before);
    });
});
