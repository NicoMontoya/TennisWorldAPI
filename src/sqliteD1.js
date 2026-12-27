import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Real SQLite D1 double. Applies the repository migration files, then speaks
// the prepare/bind/run/all/first/batch shape d1Store.js uses.
export function createSqliteD1(migrationsDir) {
    const db = new DatabaseSync(':memory:');
    const files = readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).sort();
    for (const file of files) {
        db.exec(readFileSync(join(migrationsDir, file), 'utf8'));
    }

    function prepare(sql) {
        let args = [];
        const stmt = {
            bind(...bound) {
                args = bound;
                return stmt;
            },
            async run() {
                const result = db.prepare(sql).run(...args);
                return { meta: { changes: Number(result?.changes || 0) } };
            },
            async all() {
                const results = db.prepare(sql).all(...args);
                return { results };
            },
            async first() {
                return db.prepare(sql).get(...args) || null;
            },
        };
        return stmt;
    }

    return {
        prepare,
        async batch(stmts) {
            const out = [];
            for (const stmt of stmts) out.push(await stmt.run());
            return out;
        },
        _db: db,
        migrations: files,
    };
}
