#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertPublicAssetsSafe } from './assets.mjs';
import { assertMigrationsListed } from './migrations.mjs';
import { convergeRelease, deploymentMessage } from './overlap.mjs';
import { assertDeploySecrets, redact } from './secrets.mjs';
import { parseCacheVersion, runSmokeChecks } from './smoke.mjs';

const API_REPO = 'https://github.com/NicoMontoya/TennisWorldAPI.git';
const UI_REPO = 'https://github.com/NicoMontoya/TennisWorldUI.git';

const here = dirname(fileURLToPath(import.meta.url));
const defaultApiDir = resolve(here, '../..');

function argFlag(name) {
    return process.argv.includes(name);
}

function run(command, args, { cwd, env, allowFail = false } = {}) {
    const result = spawnSync(command, args, {
        cwd,
        env: env || process.env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    if (result.status !== 0 && !allowFail) {
        throw new Error(redact(`${command} ${args.join(' ')} failed:\n${output}`));
    }
    return { status: result.status ?? 1, output };
}

function git(args, cwd) {
    return run('git', args, { cwd }).output.trim();
}

function remoteMasterSha(repoUrl) {
    const line = run('git', ['ls-remote', repoUrl, 'refs/heads/master']).output.trim();
    const sha = line.split(/\s+/)[0];
    if (!/^[0-9a-f]{40}$/.test(sha)) {
        throw new Error(`Could not read master SHA from ${repoUrl}`);
    }
    return sha;
}

function readHeads() {
    const heads = {
        api: remoteMasterSha(API_REPO),
        ui: remoteMasterSha(UI_REPO),
    };
    console.log(`Master heads api=${heads.api} ui=${heads.ui}`);
    return heads;
}

function checkoutSha(dir, sha) {
    git(['fetch', '--depth', '1', 'origin', sha], dir);
    git(['checkout', '--detach', sha], dir);
    const actual = git(['rev-parse', 'HEAD'], dir);
    if (actual !== sha) {
        throw new Error(`Checkout of ${dir} is ${actual}, expected ${sha}`);
    }
}

function withoutDeploySecrets(env = process.env) {
    const next = { ...env };
    delete next.CLOUDFLARE_API_TOKEN;
    delete next.CLOUDFLARE_ACCOUNT_ID;
    return next;
}

function wranglerBin(apiDir) {
    return join(apiDir, 'node_modules/.bin/wrangler');
}

function runTests(apiDir, uiDir) {
    const env = withoutDeploySecrets();
    run('npm', ['ci'], { cwd: apiDir, env });
    run('npm', ['test'], { cwd: apiDir, env });
    run('npm', ['ci'], { cwd: uiDir, env });
    run(join(uiDir, 'node_modules/.bin/vitest'), ['run'], { cwd: uiDir, env });
    run('node', ['--test', 'components/BracketPicks.test.js'], { cwd: uiDir, env });
}

function dryRunBundle(apiDir) {
    const env = withoutDeploySecrets();
    const result = run(wranglerBin(apiDir), ['deploy', '--dry-run'], { cwd: apiDir, env });
    if (!/dry-run: exiting now/.test(result.output)) {
        throw new Error('wrangler deploy --dry-run did not complete');
    }
}

function deploy(apiDir, heads) {
    assertDeploySecrets();
    const message = deploymentMessage(heads);
    console.log(`Deploying ${message}`);
    run(wranglerBin(apiDir), ['deploy'], {
        cwd: apiDir,
        env: process.env,
    });
}

function expectedSwVersion(uiDir) {
    return parseCacheVersion(readFileSync(join(uiDir, 'sw.js'), 'utf8'));
}

function dirs() {
    const apiDir = process.env.API_DIR || defaultApiDir;
    const uiDir = process.env.UI_DIR || resolve(apiDir, '../TennisWorldUI');
    return { apiDir, uiDir };
}

export async function preflight() {
    const { apiDir, uiDir } = dirs();
    assertMigrationsListed(apiDir);
    const heads = readHeads();
    checkoutSha(apiDir, heads.api);
    checkoutSha(uiDir, heads.ui);
    assertMigrationsListed(apiDir);
    runTests(apiDir, uiDir);
    dryRunBundle(apiDir);
    const published = assertPublicAssetsSafe(uiDir);
    console.log(`Dry-run asset list: ${published.length} files; .git and .github are absent.`);
    console.log('Preflight finished. Nothing was deployed.');
    return { heads, deployed: false };
}

export async function deployRelease() {
    const { apiDir, uiDir } = dirs();
    assertDeploySecrets();
    assertMigrationsListed(apiDir);

    const result = await convergeRelease({
        readHeads,
        log: (line) => console.log(line),
        deploy: async (heads) => {
            checkoutSha(apiDir, heads.api);
            checkoutSha(uiDir, heads.ui);
            assertMigrationsListed(apiDir);
            runTests(apiDir, uiDir);
            dryRunBundle(apiDir);
            assertPublicAssetsSafe(uiDir);
            deploy(apiDir, heads);
            const after = readHeads();
            console.log(`After deploy master heads api=${after.api} ui=${after.ui}`);
        },
        smoke: async () => {
            const version = expectedSwVersion(uiDir);
            console.log(`Smoke-checking live site for service worker ${version}`);
            await runSmokeChecks({ expectedVersion: version });
            console.log('Smoke check passed.');
        },
    });

    console.log(`Release finished: ${result.message}`);
    return { ...result, deployed: true };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
    const task = argFlag('--deploy') ? deployRelease : preflight;
    task().catch((err) => {
        console.error(redact(err?.stack || err?.message || String(err)));
        process.exit(1);
    });
}
