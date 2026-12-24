import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkoutHead, readCheckoutHeads } from './heads.mjs';
import { decideRecheck } from './recheck.mjs';

function git(args, cwd) {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (result.status !== 0) {
        throw new Error(result.stderr || `git ${args.join(' ')} failed`);
    }
    return result.stdout.trim();
}

function initRepo(dir) {
    git(['init', '-b', 'master'], dir);
    git(['config', 'user.email', 'release@example.test'], dir);
    git(['config', 'user.name', 'Release'], dir);
}

function commitFile(dir, name, body) {
    writeFileSync(join(dir, name), body);
    git(['add', name], dir);
    git(['commit', '-m', body], dir);
    return git(['rev-parse', 'HEAD'], dir);
}

describe('released commit recording', () => {
    it('records the checked-out commits, not a later remote master', () => {
        const apiRemote = mkdtempSync(join(tmpdir(), 'tw-api-remote-'));
        const uiRemote = mkdtempSync(join(tmpdir(), 'tw-ui-remote-'));
        initRepo(apiRemote);
        initRepo(uiRemote);
        const apiFirst = commitFile(apiRemote, 'api.txt', 'api-1');
        const uiFirst = commitFile(uiRemote, 'ui.txt', 'ui-1');

        const apiCheckout = mkdtempSync(join(tmpdir(), 'tw-api-co-'));
        const uiCheckout = mkdtempSync(join(tmpdir(), 'tw-ui-co-'));
        git(['clone', apiRemote, apiCheckout]);
        git(['clone', uiRemote, uiCheckout]);

        commitFile(apiRemote, 'api.txt', 'api-2');
        commitFile(uiRemote, 'ui.txt', 'ui-2');

        const recorded = readCheckoutHeads({ apiDir: apiCheckout, uiDir: uiCheckout });
        assert.equal(recorded.api, apiFirst);
        assert.equal(recorded.ui, uiFirst);
        assert.notEqual(recorded.api, git(['rev-parse', 'master'], apiRemote));
        assert.notEqual(recorded.ui, git(['rev-parse', 'master'], uiRemote));
        assert.equal(checkoutHead(apiCheckout), apiFirst);
    });

    it('starts a new run when master moves during the tests', () => {
        const recorded = { api: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ui: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' };
        const current = { api: 'cccccccccccccccccccccccccccccccccccccccc', ui: recorded.ui };
        assert.deepEqual(
            decideRecheck({ deployed: recorded, current, attempt: 1 }),
            { action: 'rerun', attempt: 2 },
        );
    });

    it('continues when master did not move', () => {
        const recorded = { api: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ui: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' };
        assert.deepEqual(
            decideRecheck({ deployed: recorded, current: recorded, attempt: 1 }),
            { action: 'continue', attempt: 1 },
        );
    });
});
