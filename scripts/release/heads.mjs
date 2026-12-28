#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';

const API_REPO = 'https://github.com/NicoMontoya/TennisWorldAPI.git';
const UI_REPO = 'https://github.com/NicoMontoya/TennisWorldUI.git';

function git(args, cwd) {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed`);
    }
    return result.stdout.trim();
}

function requireSha(sha, label) {
    if (!/^[0-9a-f]{40}$/.test(sha)) {
        throw new Error(`Could not read ${label} SHA`);
    }
    return sha;
}

export function checkoutHead(dir) {
    return requireSha(git(['rev-parse', 'HEAD'], dir), dir);
}

export function readCheckoutHeads({
    apiDir = process.env.API_DIR || resolve(process.cwd()),
    uiDir = process.env.UI_DIR || resolve(process.cwd(), '../TennisWorldUI'),
} = {}) {
    return {
        api: checkoutHead(apiDir),
        ui: checkoutHead(uiDir),
    };
}

export function remoteMasterSha(repoUrl) {
    const line = git(['ls-remote', repoUrl, 'refs/heads/master']);
    return requireSha(line.split(/\s+/)[0], repoUrl);
}

export function readRemoteHeads() {
    return {
        api: remoteMasterSha(API_REPO),
        ui: remoteMasterSha(UI_REPO),
    };
}

const isMain = process.argv[1] && process.argv[1].endsWith('heads.mjs');
if (isMain) {
    const heads = readCheckoutHeads();
    console.log(`Released api=${heads.api} ui=${heads.ui}`);
    if (process.env.GITHUB_OUTPUT) {
        appendFileSync(process.env.GITHUB_OUTPUT, `api=${heads.api}\nui=${heads.ui}\n`);
    }
}
