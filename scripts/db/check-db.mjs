#!/usr/bin/env node
// Checks the TennisWorld database against the migration files. SELECT only: it
// never creates, changes or records anything (unlike `wrangler d1 migrations list`).
// Run from the TennisWorldAPI folder:
//   node check-db.mjs                       checks 0001-0004
//   node check-db.mjs --lock /tmp/0005.sql  also checks 0005 from that file
// Test only: --local --persist-to DIR
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i < 0 ? '' : args[i + 1]; };
const where = args.includes('--local') ? ['--local', '--persist-to', opt('--persist-to')] : ['--remote'];

function unread() {
    console.error('The database could not be read and nothing was decided.');
    process.exit(2);
}

function select(sql) {
    if (!/^SELECT /.test(sql) || sql.includes(';')) throw new Error('SELECT only');
    const r = spawnSync('./node_modules/.bin/wrangler', ['d1', 'execute', 'tennisworld', ...where, '--json', '--command', sql], { encoding: 'utf8' });
    const stdout = r.stdout || '';
    const at = stdout.indexOf('[');
    if (r.status !== 0 || at < 0) unread();
    let parsed;
    try {
        parsed = JSON.parse(stdout.slice(at));
    } catch {
        unread();
    }
    const reply = Array.isArray(parsed) ? parsed[0] : null;
    if (!reply || reply.success !== true || !Array.isArray(reply.results)) unread();
    return reply.results;
}

const clean = (sql) => sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ').replace(/ IF NOT EXISTS/i, '').replace(/ ?([(),;]) ?/g, '$1').replace(/;$/, '').trim();
function columns(sql) {
    const body = clean(sql); const out = []; let depth = 0; let cur = '';
    for (const c of body.slice(body.indexOf('(') + 1, body.lastIndexOf(')'))) {
        if (c === '(') depth++; if (c === ')') depth--;
        if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += c;
    }
    return [...out, cur.trim()];
}

function expected(text) {
    const sql = text.replace(/--[^\n]*/g, ' ');
    const things = [];
    for (const m of sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)\s*\([\s\S]*?\);/g)) things.push({ kind: 'table', name: m[1], cols: columns(m[0]) });
    for (const m of sql.matchAll(/CREATE INDEX IF NOT EXISTS (\w+)[\s\S]*?;/g)) things.push({ kind: 'index', name: m[1], sql: clean(m[0]) });
    for (const m of sql.matchAll(/CREATE TRIGGER IF NOT EXISTS (\w+)[\s\S]*?END;/g)) things.push({ kind: 'trigger', name: m[1], sql: clean(m[0]) });
    const added = {};
    for (const m of sql.matchAll(/ALTER TABLE (\w+) ADD COLUMN ([^;]+);/g)) (added[m[1]] ??= []).push(clean(m[2]));
    for (const [name, cols] of Object.entries(added)) things.push({ kind: 'added', name, cols });
    return things;
}

const files = readdirSync('migrations').filter((f) => /^000[1-4]_.*\.sql$/.test(f)).sort().map((f) => ({ name: f, text: readFileSync(`migrations/${f}`, 'utf8') }));
if (opt('--lock')) files.push({ name: '0005_picks_lock.sql', text: readFileSync(opt('--lock'), 'utf8') });

const live = new Map(select("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE '_cf_%'").map((r) => [r.name, r.sql]));
const recorded = live.has('d1_migrations') ? new Set(select('SELECT name FROM d1_migrations').map((r) => r.name)) : new Set();

let bad = false;
for (const f of files) {
    const missing = []; const different = []; let found = 0;
    for (const t of expected(f.text)) {
        const sql = live.get(t.name);
        if (!sql) { missing.push(`${t.kind === 'added' ? 'table' : t.kind} ${t.name}`); continue; }
        if (t.cols) {
            const have = columns(sql).map((c) => c.toLowerCase());
            const lost = t.cols.filter((c) => !have.includes(c.toLowerCase())).map((c) => `${t.name}: ${c}`);
            if (t.kind === 'added' && lost.length === t.cols.length) { missing.push(`new columns on ${t.name}`); continue; }
            different.push(...lost);
        } else if (clean(sql).toLowerCase() !== t.sql.toLowerCase()) different.push(`${t.kind} ${t.name}`);
        found++;
    }
    const state = !missing.length && !different.length ? 'PRESENT' : !found ? 'MISSING' : 'DIFFERENT';
    const rec = recorded.has(f.name);
    const next = state === 'DIFFERENT' || (state === 'MISSING' && rec) ? 'STOP' : state === 'MISSING' ? 'RUN THIS FILE' : rec ? 'DONE' : 'RECORD ONLY';
    if (next === 'STOP') bad = true;
    console.log(`${f.name.padEnd(22)} ${state.padEnd(10)} recorded: ${(rec ? 'yes' : 'no').padEnd(4)} -> ${next}`);
    if (state === 'DIFFERENT') for (const x of [...missing.map((m) => `missing ${m}`), ...different.map((d) => `not as expected: ${d}`)]) console.log(`    ${x}`);
}
console.log(bad ? '\nSTOP: send this output to Rico. Change nothing.' : '\nNo mismatches. Nothing was changed by this check.');
process.exit(bad ? 1 : 0);
