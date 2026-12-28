#!/usr/bin/env node
import { readRemoteHeads } from './heads.mjs';

export const MAX_ATTEMPTS = 5;

export function parseAttempt(raw) {
    const value = String(raw || '1').trim() || '1';
    if (!/^[1-9][0-9]*$/.test(value)) {
        throw new Error('Release attempt must be a positive integer');
    }
    return Number(value);
}

export function headsMoved(deployed, current) {
    return deployed.api !== current.api || deployed.ui !== current.ui;
}

export function decideRecheck({ deployed, current, attempt, maxAttempts = MAX_ATTEMPTS }) {
    if (!headsMoved(deployed, current)) {
        return { action: 'continue', attempt };
    }
    if (attempt >= maxAttempts) {
        return { action: 'stop', attempt };
    }
    return { action: 'rerun', attempt: attempt + 1 };
}

async function dispatchRelease(nextAttempt) {
    const token = process.env.GH_TOKEN;
    if (!token) throw new Error('GH_TOKEN is required to start a new release run');
    const response = await fetch(
        'https://api.github.com/repos/NicoMontoya/TennisWorldAPI/actions/workflows/release.yml/dispatches',
        {
            method: 'POST',
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${token}`,
                'X-GitHub-Api-Version': '2022-11-28',
            },
            body: JSON.stringify({
                ref: 'master',
                inputs: { attempt: String(nextAttempt) },
            }),
        },
    );
    if (response.status !== 204) {
        throw new Error(`Could not start a new release run (${response.status})`);
    }
}

const isMain = process.argv[1] && process.argv[1].endsWith('recheck.mjs');
if (isMain) {
    const deployed = {
        api: process.env.DEPLOYED_API_SHA,
        ui: process.env.DEPLOYED_UI_SHA,
    };
    if (!/^[0-9a-f]{40}$/.test(deployed.api || '') || !/^[0-9a-f]{40}$/.test(deployed.ui || '')) {
        console.error('Recheck needs the master SHAs that were released.');
        process.exit(1);
    }
    const current = readRemoteHeads();
    console.log(`Released api=${deployed.api} ui=${deployed.ui}`);
    console.log(`Current  api=${current.api} ui=${current.ui}`);
    const decision = decideRecheck({
        deployed,
        current,
        attempt: parseAttempt(process.env.RELEASE_ATTEMPT),
    });
    if (decision.action === 'continue') {
        console.log('Both master heads still match the release.');
        process.exit(0);
    }
    if (decision.action === 'stop') {
        console.error(`Master heads moved after ${MAX_ATTEMPTS} release attempts.`);
        process.exit(1);
    }
    dispatchRelease(decision.attempt)
        .then(() => {
            console.error(`Master heads moved. Started release attempt ${decision.attempt}.`);
            process.exit(1);
        })
        .catch((err) => {
            console.error(err.message);
            process.exit(1);
        });
}
