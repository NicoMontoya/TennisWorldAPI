#!/usr/bin/env node
// Writes ONE SQL file for ONE migration. Does not touch the database.
//   node make-step.mjs run    0003_picks.sql migrations/0003_picks.sql > /tmp/step.sql
//   node make-step.mjs record 0003_picks.sql > /tmp/step.sql
// "run" is that migration plus the line that records it. "record" is only the line.
import { readFileSync } from 'node:fs';
const [mode, name, file] = process.argv.slice(2);
if (!/^\d{4}_[a-z_]+\.sql$/.test(name || '') || !(mode === 'record' ? !file : mode === 'run' && file)) {
    console.error('Usage: make-step.mjs run NAME FILE | record NAME'); process.exit(1);
}
const body = mode === 'run' ? readFileSync(file, 'utf8').trimEnd() + '\n\n' : '';
process.stdout.write(`${body}CREATE TABLE IF NOT EXISTS d1_migrations(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
INSERT ${mode === 'record' ? 'OR IGNORE ' : ''}INTO d1_migrations (name) VALUES ('${name}');
`);
