import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    assertPublicAssetsSafe,
    findForbiddenPublishedAssets,
    hasForbiddenSegment,
    listPublishedAssets,
} from './assets.mjs';

function write(dir, rel, body = 'x') {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
}

describe('published asset list', () => {
    it('flags .git and .github path segments', () => {
        assert.equal(hasForbiddenSegment('.git/config'), true);
        assert.equal(hasForbiddenSegment('.github/workflows/release.yml'), true);
        assert.equal(hasForbiddenSegment('sw.js'), false);
    });

    it('keeps .git and .github off the dry-run list when .assetsignore lists them', () => {
        const dir = mkdtempSync(join(tmpdir(), 'tw-assets-'));
        write(dir, '.assetsignore', '.git\n.github\n');
        write(dir, 'sw.js', "const CACHE_VERSION  = 'tw-v57';\n");
        write(dir, '.git/config', 'secret');
        write(dir, '.github/workflows/ci.yml', 'name: ci');
        write(dir, 'index.html', '<html></html>');
        const published = listPublishedAssets(dir);
        assert.deepEqual(published, ['index.html', 'sw.js']);
        assert.deepEqual(findForbiddenPublishedAssets(dir), []);
        assertPublicAssetsSafe(dir);
    });

    it('fails the release when the dry-run list would publish .git or .github', () => {
        const dir = mkdtempSync(join(tmpdir(), 'tw-assets-bad-'));
        write(dir, '.assetsignore', '# nothing ignored\n');
        write(dir, 'sw.js', "const CACHE_VERSION  = 'tw-v57';\n");
        write(dir, '.git/HEAD', 'ref: refs/heads/master\n');
        write(dir, '.github/workflows/release.yml', 'name: Release\n');
        assert.throws(() => assertPublicAssetsSafe(dir), /\.git|\.github/);
    });

    it('confirms the real side-by-side UI checkout does not publish .git or .github', () => {
        const uiDir = join(new URL('../../..', import.meta.url).pathname, 'TennisWorldUI');
        try {
            const published = assertPublicAssetsSafe(uiDir);
            assert.ok(published.includes('sw.js'));
            assert.equal(published.some((rel) => hasForbiddenSegment(rel)), false);
        } catch (err) {
            if (err && err.code === 'ENOENT') return;
            throw err;
        }
    });
});
