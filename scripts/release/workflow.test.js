import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const TOKEN = 'CLOUDFLARE_API_TOKEN';
const DEPLOY_COMMAND = './node_modules/.bin/wrangler deploy --var "RELEASED_API_SHA:${RELEASED_API_SHA}" --var "RELEASED_UI_SHA:${RELEASED_UI_SHA}"';
const DRY_RUN_COMMAND = './node_modules/.bin/wrangler deploy --dry-run --var "RELEASED_API_SHA:${RELEASED_API_SHA}" --var "RELEASED_UI_SHA:${RELEASED_UI_SHA}"';

function load(name) {
    return readFileSync(join(root, '.github/workflows', name), 'utf8');
}

function stepBlocks(yaml) {
    const lines = yaml.split(/\r?\n/);
    const steps = [];
    let current = null;
    for (const line of lines) {
        if (/^      - name:/.test(line)) {
            if (current) steps.push(current);
            current = { name: line.replace(/^      - name:\s*/, ''), body: [line] };
            continue;
        }
        if (current) {
            if (/^  [A-Za-z]/.test(line) || /^      - /.test(line)) {
                steps.push(current);
                current = /^      - name:/.test(line)
                    ? { name: line.replace(/^      - name:\s*/, ''), body: [line] }
                    : null;
                if (current) continue;
            } else {
                current.body.push(line);
            }
        }
    }
    if (current) steps.push(current);
    return steps.map((step) => ({ name: step.name, text: step.body.join('\n') }));
}

function runScript(stepText) {
    const block = stepText.match(/^\s+run:\s*\|\n((?:          .*\n?)*)/m);
    if (block) {
        return block[1]
            .split('\n')
            .map((line) => line.replace(/^          /, ''))
            .join('\n')
            .trim();
    }
    const match = stepText.match(/^\s+run:\s*(.+)$/m);
    return match ? match[1].trim() : '';
}

describe('release workflow token placement', () => {
    it('keeps the Cloudflare token off workflow and job env, and only on the wrangler deploy step', () => {
        const release = load('release.yml');
        const tests = load('test.yml');
        assert.equal(tests.includes(TOKEN), false);

        const beforeJobs = release.split(/^jobs:/m)[0];
        assert.equal(beforeJobs.includes(TOKEN), false);

        const jobHeaders = [...release.matchAll(/^  [A-Za-z0-9_-]+:\n(?:    .*\n)*/gm)];
        for (const block of jobHeaders) {
            const header = block[0].split(/^    steps:/m)[0];
            assert.equal(header.includes(TOKEN), false, 'token must not appear in a job header');
        }

        const steps = stepBlocks(release);
        const tokenSteps = steps.filter((step) => step.text.includes(TOKEN));
        assert.equal(tokenSteps.length, 1);
        assert.equal(tokenSteps[0].name, 'wrangler deploy');
        const script = runScript(tokenSteps[0].text);
        assert.match(script, /CLOUDFLARE_API_TOKEN/);
        assert.match(script, /CLOUDFLARE_ACCOUNT_ID/);
        assert.equal(script.includes('node '), false);
        assert.equal(script.trim().endsWith(DEPLOY_COMMAND), true);
        assert.equal(script.includes('${{'), false);
        assert.match(tokenSteps[0].text, /RELEASED_API_SHA: \$\{\{ steps\.heads\.outputs\.api \}\}/);
        assert.match(tokenSteps[0].text, /RELEASED_UI_SHA: \$\{\{ steps\.heads\.outputs\.ui \}\}/);

        const dryRuns = steps.filter((step) => step.name === 'Dry-run the Worker with lockfile Wrangler');
        assert.equal(dryRuns.length, 2);
        for (const step of dryRuns) {
            assert.equal(runScript(step.text), DRY_RUN_COMMAND);
            assert.match(step.text, /RELEASED_API_SHA: \$\{\{ steps\.heads\.outputs\.api \}\}/);
            assert.match(step.text, /RELEASED_UI_SHA: \$\{\{ steps\.heads\.outputs\.ui \}\}/);
            assert.equal(step.text.includes(TOKEN), false);
        }
    });

    it('records the checked-out commits before installing and testing', () => {
        const release = load('release.yml');
        const deploy = release.split(/^  deploy:/m)[1];
        const recordAt = deploy.indexOf('Record the checked-out commits');
        const installAt = deploy.indexOf('Install API dependencies from the lockfile');
        const testAt = deploy.indexOf('Run the API suite');
        assert.ok(recordAt > 0);
        assert.ok(recordAt < installAt);
        assert.ok(recordAt < testAt);
        assert.match(deploy, /git -C "\$API_DIR" rev-parse HEAD/);
        assert.match(deploy, /git -C "\$UI_DIR" rev-parse HEAD/);
    });

    it('stops a bad release attempt before the deploy', () => {
        const release = load('release.yml');
        assert.match(release, /attempt:\n(?:        .*\n)*        type: number/);

        const jobs = [
            release.split(/^  deploy:/m)[0],
            release.split(/^  deploy:/m)[1],
        ];
        for (const job of jobs) {
            const attemptAt = job.indexOf('Check the release attempt');
            const installAt = job.indexOf('Install API dependencies from the lockfile');
            const deployAt = job.indexOf('name: wrangler deploy');
            assert.ok(attemptAt > 0);
            assert.ok(attemptAt < installAt);
            if (deployAt > 0) assert.ok(attemptAt < deployAt);
        }

        const steps = stepBlocks(release);
        const checks = steps.filter((step) => step.name === 'Check the release attempt');
        assert.equal(checks.length, 2);
        for (const step of checks) {
            const script = runScript(step.text);
            assert.equal(script.includes('${{'), false);
            assert.match(step.text, /RELEASE_ATTEMPT: \$\{\{ inputs\.attempt \}\}/);
            for (const bad of ['abc', '0', '-1', '1.5']) {
                const result = spawnSync('bash', ['-c', script], {
                    encoding: 'utf8',
                    env: { ...process.env, RELEASE_ATTEMPT: bad },
                });
                assert.equal(result.status, 1, `${bad} should stop`);
            }
            const ok = spawnSync('bash', ['-c', script], {
                encoding: 'utf8',
                env: { ...process.env, RELEASE_ATTEMPT: '1' },
            });
            assert.equal(ok.status, 0, ok.stderr || ok.stdout);
        }
    });

    it('runs the smoke check after a successful deploy even if the recheck fails', () => {
        const release = load('release.yml');
        const deploy = release.split(/^  deploy:/m)[1];
        const steps = stepBlocks(release);
        const deployStep = steps.find((step) => step.name === 'wrangler deploy');
        const smokeStep = steps.find((step) => step.name === 'Smoke-check the live site');
        assert.ok(deployStep);
        assert.ok(smokeStep);
        assert.match(deployStep.text, /^\s+id: deploy$/m);
        assert.match(smokeStep.text, /^\s+if: always\(\) && steps\.deploy\.outcome == 'success'$/m);
        assert.ok(deploy.indexOf('name: wrangler deploy') < deploy.indexOf('name: Recheck both master heads'));
        assert.ok(deploy.indexOf('name: Recheck both master heads') < deploy.indexOf('name: Smoke-check the live site'));
    });
});
