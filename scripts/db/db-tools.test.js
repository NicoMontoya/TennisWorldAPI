import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const root = new URL('../..', import.meta.url).pathname;
const wrangler = join(root, 'node_modules/.bin/wrangler');
const migrations = ['0001_last_good.sql', '0002_invites.sql', '0003_picks.sql', '0004_matchup.sql'];

function run(command, args, opts = {}) {
    const result = spawnSync(command, args, {
        cwd: root,
        encoding: 'utf8',
        ...opts,
    });
    return result;
}

function persistDir() {
    return mkdtempSync(join(tmpdir(), 'tw-d1-'));
}

function executeLocal(persist, { command, file }) {
    const args = ['d1', 'execute', 'tennisworld', '--local', '--persist-to', persist];
    if (file) args.push('--file', file);
    if (command) args.push('--command', command);
    const result = run(wrangler, args);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(args.includes('--remote'), false);
}

function applyMakeStep(persist, mode, name) {
    const made = mode === 'run'
        ? run('node', ['scripts/db/make-step.mjs', 'run', name, `migrations/${name}`])
        : run('node', ['scripts/db/make-step.mjs', 'record', name]);
    assert.equal(made.status, 0, made.stderr);
    const file = join(persist, `${mode}-${name}`);
    writeFileSync(file, made.stdout);
    executeLocal(persist, { file });
}

function checkLocal(persist) {
    const result = run('node', ['scripts/db/check-db.mjs', '--local', '--persist-to', persist]);
    assert.equal(result.stdout.includes('--remote'), false);
    return result;
}

function sqliteFile(persist) {
    const dir = join(persist, 'v3/d1/miniflare-D1DatabaseObject');
    const name = readdirSync(dir).find((entry) => entry.endsWith('.sqlite'));
    assert.ok(name, 'local sqlite file');
    return join(dir, name);
}

function fileHash(path) {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function lineFor(output, name) {
    const line = output.split('\n').find((row) => row.startsWith(name));
    assert.ok(line, `missing ${name} in\n${output}`);
    return line;
}

function checkWithReply(stdout, status = 0) {
    const dir = mkdtempSync(join(tmpdir(), 'tw-d1-reply-'));
    mkdirSync(join(dir, 'migrations'));
    mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
    for (const name of migrations) {
        copyFileSync(join(root, 'migrations', name), join(dir, 'migrations', name));
    }
    const fake = join(dir, 'node_modules/.bin/wrangler');
    writeFileSync(fake, `#!/usr/bin/env node
process.stdout.write(${JSON.stringify(stdout)});
process.exit(${status});
`);
    chmodSync(fake, 0o755);
    return run('node', [join(root, 'scripts/db/check-db.mjs'), '--local', '--persist-to', dir], { cwd: dir });
}

function assertUnread(result) {
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 2, output);
    assert.match(output, /The database could not be read and nothing was decided\./);
    assert.equal(output.includes('RUN THIS FILE'), false, output);
    assert.equal(output.includes('DONE'), false, output);
    assert.equal(output.includes('RECORD ONLY'), false, output);
}

describe('database check tools', () => {
    it('reports DONE when every table is present and recorded', () => {
        const persist = persistDir();
        for (const name of migrations) applyMakeStep(persist, 'run', name);
        const result = checkLocal(persist);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        for (const name of migrations) {
            assert.match(lineFor(result.stdout, name), /PRESENT\s+recorded: yes\s+-> DONE/);
        }
    });

    it('reports RECORD ONLY when tables are present and not recorded', () => {
        const persist = persistDir();
        executeLocal(persist, { file: 'migrations/0002_invites.sql' });
        const result = checkLocal(persist);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(lineFor(result.stdout, '0002_invites.sql'), /PRESENT\s+recorded: no\s+-> RECORD ONLY/);
    });

    it('reports RUN THIS FILE when the migration is missing', () => {
        const persist = persistDir();
        executeLocal(persist, { command: 'SELECT 1' });
        const result = checkLocal(persist);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(lineFor(result.stdout, '0001_last_good.sql'), /MISSING\s+recorded: no\s+-> RUN THIS FILE/);
    });

    it('reports STOP when a file is recorded but its tables are missing', () => {
        const persist = persistDir();
        applyMakeStep(persist, 'record', '0002_invites.sql');
        const result = checkLocal(persist);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(lineFor(result.stdout, '0002_invites.sql'), /MISSING\s+recorded: yes\s+-> STOP/);
    });

    it('reports STOP when a recorded table has a changed column', () => {
        const persist = persistDir();
        const changed = join(persist, 'changed-invites.sql');
        writeFileSync(changed, `CREATE TABLE IF NOT EXISTS invites (
            hash TEXT PRIMARY KEY,
            created_at INTEGER NOT NULL,
            max_uses INTEGER NOT NULL DEFAULT 1,
            uses INTEGER NOT NULL DEFAULT 0,
            revoked INTEGER NOT NULL DEFAULT 0,
            note_changed TEXT NOT NULL DEFAULT ''
        );\n`);
        executeLocal(persist, { file: changed });
        applyMakeStep(persist, 'record', '0002_invites.sql');
        const result = checkLocal(persist);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(lineFor(result.stdout, '0002_invites.sql'), /-> STOP/);
    });

    it('says DONE after make-step run and record', () => {
        const persist = persistDir();
        applyMakeStep(persist, 'run', '0003_picks.sql');
        let result = checkLocal(persist);
        assert.match(lineFor(result.stdout, '0003_picks.sql'), /PRESENT\s+recorded: yes\s+-> DONE/);

        const persistRecord = persistDir();
        executeLocal(persistRecord, { file: 'migrations/0003_picks.sql' });
        applyMakeStep(persistRecord, 'record', '0003_picks.sql');
        result = checkLocal(persistRecord);
        assert.match(lineFor(result.stdout, '0003_picks.sql'), /PRESENT\s+recorded: yes\s+-> DONE/);
    });

    it('leaves the local database file unchanged', () => {
        const persist = persistDir();
        for (const name of migrations) applyMakeStep(persist, 'run', name);
        const db = sqliteFile(persist);
        const before = fileHash(db);
        const result = checkLocal(persist);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.equal(fileHash(db), before);
    });

    it('stops when the database reply has success set to false', () => {
        assertUnread(checkWithReply(JSON.stringify([{ results: [], success: false }])));
    });

    it('stops when the database reply is empty', () => {
        assertUnread(checkWithReply(''));
    });

    it('still reports DONE for a normal database reply', () => {
        const persist = persistDir();
        for (const name of migrations) applyMakeStep(persist, 'run', name);
        const result = checkLocal(persist);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        for (const name of migrations) {
            assert.match(lineFor(result.stdout, name), /PRESENT\s+recorded: yes\s+-> DONE/);
        }
    });
});
