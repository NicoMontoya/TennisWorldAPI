// Test helper: D1 over node:sqlite. Applies the named migration files in order.

import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

const TABLES = ['tournaments', 'draws', 'fixtures', 'standings', 'd1_write_ledger', 'api_tennis_lists', 'call_tally', 'invites', 'picks', 'matchup_matches', 'matchup_player_year', 'matchup_id_map', 'matchup_meta', 'pick_matches'];

export function migrationFiles() {
    return readdirSync(new URL('../migrations/', import.meta.url))
        .filter(name => name.endsWith('.sql'))
        .sort()
        .map(name => new URL(`../migrations/${name}`, import.meta.url).pathname);
}

export function createSqliteD1({ migrations = migrationFiles() } = {}) {
    const db = new DatabaseSync(':memory:');
    for (const file of migrations) db.exec(readFileSync(file, 'utf8'));
    const stats = { written: 0, lockReads: 0 };
    const norm = (v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);

    function statement(sql, args = []) {
        return {
            sql, args,
            bind(...more) {
                // Same limit as D1, so a list that grows past it fails here too.
                if (more.length > 100) throw new Error('D1_ERROR: too many SQL variables');
                return statement(sql, more.map(norm));
            },
            async run() {
                const r = db.prepare(sql).run(...args);
                if (!/^\s*SELECT/i.test(sql)) stats.written += Number(r.changes);
                return { success: true, meta: { changes: Number(r.changes) }, results: [] };
            },
            async all() {
                const results = db.prepare(sql).all(...args).map(r => ({ ...r }));
                if (/FROM pick_matches/i.test(sql)) stats.lockReads += results.length;
                return { success: true, results, meta: { changes: 0 } };
            },
            async first(col) {
                const row = db.prepare(sql).get(...args);
                if (!row) return null;
                if (/FROM pick_matches/i.test(sql)) stats.lockReads += 1;
                return col ? row[col] : { ...row };
            },
            _exec() {
                if (/^\s*SELECT/i.test(sql)) {
                    return { success: true, results: db.prepare(sql).all(...args).map(r => ({ ...r })), meta: { changes: 0 } };
                }
                const r = db.prepare(sql).run(...args);
                stats.written += Number(r.changes);
                return { success: true, meta: { changes: Number(r.changes) }, results: [] };
            },
        };
    }

    const tables = {};
    for (const t of TABLES) {
        Object.defineProperty(tables, t, {
            enumerable: true,
            get() {
                let rows;
                try { rows = db.prepare(`SELECT rowid AS _rowid, * FROM ${t}`).all().map(r => ({ ...r })); } catch { return []; }
                return rows.map(row => new Proxy(row, {
                    set(target, prop, value) {
                        if (typeof prop === 'string' && prop !== '_rowid') {
                            db.prepare(`UPDATE ${t} SET ${prop} = ? WHERE rowid = ?`).run(norm(value), target._rowid);
                        }
                        target[prop] = value;
                        return true;
                    },
                }));
            },
        });
    }

    return {
        prepare: (sql) => statement(sql),
        async batch(stmts) {
            db.exec('BEGIN');
            try {
                const out = stmts.map(s => s._exec());
                db.exec('COMMIT');
                return out;
            } catch (e) {
                db.exec('ROLLBACK');
                throw e;
            }
        },
        async exec(sql) { db.exec(sql); return { count: 0 }; },
        _tables: tables,
        _raw: db,
        _stats: stats,
    };
}
