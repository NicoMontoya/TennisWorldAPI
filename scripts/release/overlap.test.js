import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { convergeRelease, deploymentMessage, headsMatch } from './overlap.mjs';

function createWorld() {
    return {
        masters: { api: 'api-1', ui: 'ui-1' },
        live: null,
        deploys: [],
        inFlight: 0,
        cancelled: false,
    };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runRelease(world, { startDelay = 0, deployMs = 40, onDeployStart } = {}) {
    if (startDelay) await sleep(startDelay);
    return convergeRelease({
        readHeads: async () => ({ ...world.masters }),
        deploy: async (heads, meta) => {
            world.inFlight += 1;
            if (onDeployStart) onDeployStart(heads, meta);
            await sleep(deployMs);
            if (world.cancelled) {
                world.inFlight -= 1;
                throw new Error('deploy was cancelled midway');
            }
            world.live = { ...heads, message: meta.message };
            world.deploys.push({ ...heads, message: meta.message });
            world.inFlight -= 1;
        },
        smoke: async (heads) => {
            if (!headsMatch(world.live, heads)) {
                throw new Error(
                    `live ${deploymentMessage(world.live || {})} != released ${deploymentMessage(heads)}`,
                );
            }
        },
        log: () => {},
    });
}

describe('overlapping API and UI releases', () => {
    it('records both commit SHAs in the deployment message', () => {
        assert.equal(deploymentMessage({ api: 'aaa', ui: 'bbb' }), 'api=aaa ui=bbb');
    });

    it('API release first, then UI merge while API is deploying', async () => {
        const world = createWorld();
        const apiRun = runRelease(world, {
            deployMs: 50,
            onDeployStart: () => {
                world.masters.ui = 'ui-2';
            },
        });
        const uiRun = runRelease(world, { startDelay: 10, deployMs: 20 });
        const [apiResult, uiResult] = await Promise.all([apiRun, uiRun]);
        assert.equal(world.cancelled, false);
        assert.equal(world.inFlight, 0);
        assert.equal(world.live.api, 'api-1');
        assert.equal(world.live.ui, 'ui-2');
        assert.equal(apiResult.heads.ui, 'ui-2');
        assert.equal(uiResult.heads.ui, 'ui-2');
        assert.ok(world.deploys.length >= 2);
        assert.equal(world.deploys.at(-1).message, 'api=api-1 ui=ui-2');
    });

    it('UI release first, then API merge while UI is deploying', async () => {
        const world = createWorld();
        const uiRun = runRelease(world, {
            deployMs: 50,
            onDeployStart: () => {
                world.masters.api = 'api-2';
            },
        });
        const apiRun = runRelease(world, { startDelay: 10, deployMs: 20 });
        const [uiResult, apiResult] = await Promise.all([uiRun, apiRun]);
        assert.equal(world.cancelled, false);
        assert.equal(world.live.api, 'api-2');
        assert.equal(world.live.ui, 'ui-1');
        assert.equal(uiResult.heads.api, 'api-2');
        assert.equal(apiResult.heads.api, 'api-2');
        assert.equal(world.deploys.at(-1).message, 'api=api-2 ui=ui-1');
    });

    it('does not cancel a deploy midway when the other repo starts a release', async () => {
        const world = createWorld();
        let sawInFlight = false;
        const first = runRelease(world, {
            deployMs: 40,
            onDeployStart: () => {
                sawInFlight = world.inFlight > 0;
            },
        });
        const second = runRelease(world, { startDelay: 5, deployMs: 15 });
        await Promise.all([first, second]);
        assert.equal(sawInFlight, true);
        assert.equal(world.cancelled, false);
        assert.ok(world.deploys.every((entry) => entry.api && entry.ui));
    });
});
