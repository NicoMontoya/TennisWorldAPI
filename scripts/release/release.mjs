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
    return {
        api: remoteMasterSha(API_REPO),
        ui: remoteMasterSha(UI_REPO),
    };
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

function runTests(apiDir, uiDir) {
    const env = withoutDeploySecrets();
    run('npm', ['ci'], { cwd: apiDir, env });
    run('npm', ['test'], { cwd: apiDir, env });
    run('npm', ['ci'], { cwd: uiDir, env });
    run('npx', ['vitest', 'run'], { cwd: uiDir, env });
    run('node', ['--test', 'components/BracketPicks.test.js'], { cwd: uiDir, env });
}

function dryRunBundle(apiDir) {
    const env = withoutDeploySecrets();
    const result = run('npx', ['wrangler', 'deploy', '--dry-run'], { cwd: apiDir, env });
    if (!/dry-run: exiting now/.test(result.output)) {
        throw new Error('wrangler deploy --dry-run did not complete');
    }
}

function deploy(apiDir, heads) {
    assertDeploySecrets();
    const message = deploymentMessage(heads);
    console.log(`Deploying ${message}`);
    // Wrangler 3 `deploy` has no --message flag. The SHA pair is the deployment
    // identity in this log, and the live service worker version is checked next.
    run('npx', ['wrangler', 'deploy'], {
        cwd: apiDir,
        env: process.env,
    });
}

function expectedSwVersion(uiDir) {
    return parseCacheVersion(readFileSync(join(uiDir, 'sw.js'), 'utf8'));
}

export async function release({
    apiDir = process.env.API_DIR || defaultApiDir,
    uiDir = process.env.UI_DIR || resolve(apiDir, '../TennisWorldUI'),
    skipDeploy = argFlag('--skip-deploy') || process.env.SKIP_DEPLOY === '1',
    skipSmoke = argFlag('--skip-smoke') || process.env.SKIP_SMOKE === '1',
} = {}) {
    assertMigrationsListed(apiDir);

    const firstHeads = readHeads();
    checkoutSha(apiDir, firstHeads.api);
    checkoutSha(uiDir, firstHeads.ui);
    assertMigrationsListed(apiDir);
    runTests(apiDir, uiDir);
    dryRunBundle(apiDir);
    const published = assertPublicAssetsSafe(uiDir);
    console.log(`Dry-run asset list: ${published.length} files; .git and .github are absent.`);

    if (skipDeploy) {
        console.log('Skip deploy: preflight finished. Nothing was deployed.');
        return { heads: firstHeads, deployed: false };
    }

    assertDeploySecrets();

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
        },
        smoke: skipSmoke
            ? undefined
            : async () => {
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
    release().catch((err) => {
        console.error(redact(err?.stack || err?.message || String(err)));
        process.exit(1);
    });
}
