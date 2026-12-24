#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const API_REPO = 'https://github.com/NicoMontoya/TennisWorldAPI.git';
const UI_REPO = 'https://github.com/NicoMontoya/TennisWorldUI.git';

export function remoteMasterSha(repoUrl) {
    const result = spawnSync('git', ['ls-remote', repoUrl, 'refs/heads/master'], {
        encoding: 'utf8',
    });
    if (result.status !== 0) {
        throw new Error(`Could not read master from ${repoUrl}`);
    }
    const sha = result.stdout.trim().split(/\s+/)[0];
    if (!/^[0-9a-f]{40}$/.test(sha)) {
        throw new Error(`Could not read master SHA from ${repoUrl}`);
    }
    return sha;
}

export function readHeads() {
    return {
        api: remoteMasterSha(API_REPO),
        ui: remoteMasterSha(UI_REPO),
    };
}

const isMain = process.argv[1] && process.argv[1].endsWith('heads.mjs');
if (isMain) {
    const heads = readHeads();
    console.log(`Master heads api=${heads.api} ui=${heads.ui}`);
    if (process.env.GITHUB_OUTPUT) {
        appendFileSync(process.env.GITHUB_OUTPUT, `api=${heads.api}\nui=${heads.ui}\n`);
    }
}
