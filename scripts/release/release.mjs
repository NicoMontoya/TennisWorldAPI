#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPublicAssetsSafe } from './assets.mjs';
import { assertMigrationsListed } from './migrations.mjs';
import { readRemoteHeads } from './heads.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const defaultApiDir = resolve(here, '../..');

function run(command, args, { cwd } = {}) {
    const result = spawnSync(command, args, {
        cwd,
        env: process.env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    if (result.status !== 0) {
        throw new Error(`${command} ${args.join(' ')} failed:\n${output}`);
    }
    return output;
}

export function preflight() {
    const apiDir = process.env.API_DIR || defaultApiDir;
    const uiDir = process.env.UI_DIR || resolve(apiDir, '../TennisWorldUI');
    assertMigrationsListed(apiDir);
    const heads = readRemoteHeads();
    console.log(`Master heads api=${heads.api} ui=${heads.ui}`);
    run('npm', ['ci'], { cwd: apiDir });
    run('npm', ['test'], { cwd: apiDir });
    run('npm', ['ci'], { cwd: uiDir });
    run(join(uiDir, 'node_modules/.bin/vitest'), ['run'], { cwd: uiDir });
    run('node', ['--test', 'components/BracketPicks.test.js'], { cwd: uiDir });
    const dry = run(join(apiDir, 'node_modules/.bin/wrangler'), ['deploy', '--dry-run'], { cwd: apiDir });
    if (!/dry-run: exiting now/.test(dry)) {
        throw new Error('wrangler deploy --dry-run did not complete');
    }
    const published = assertPublicAssetsSafe(uiDir);
    console.log(`Dry-run asset list: ${published.length} files; .git and .github are absent.`);
    console.log('Preflight finished. Nothing was deployed.');
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
    try {
        preflight();
    } catch (err) {
        console.error(err?.stack || err?.message || String(err));
        process.exit(1);
    }
}
