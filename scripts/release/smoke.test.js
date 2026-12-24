import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    MAIN_PAGES,
    STORED_APIS,
    parseCacheVersion,
    runSmokeChecks,
} from './smoke.mjs';

function mockSite({ version = 'tw-v57', overrides = {} } = {}) {
    return async (url) => {
        const path = url.replace('https://example.test', '');
        if (overrides[path] != null) {
            const status = overrides[path];
            return { status, text: async () => '' };
        }
        if (path === '/sw.js') {
            return {
                status: 200,
                text: async () => `const CACHE_VERSION  = '${version}';\n`,
            };
        }
        if (path.startsWith('/.git') || path.startsWith('/.github')) {
            return { status: 404, text: async () => '' };
        }
        return { status: 200, text: async () => 'ok' };
    };
}

describe('smoke checks', () => {
    it('reads CACHE_VERSION from sw.js', () => {
        assert.equal(parseCacheVersion("const CACHE_VERSION  = 'tw-v57';\n"), 'tw-v57');
    });

    it('uses pages and stored-data routes only', () => {
        const feed = /\/api\/(standings|calendar|livescore|hub|fixtures|draws)|playerKey=|tournamentKey=|\/matchup\//;
        for (const path of [...STORED_APIS, ...MAIN_PAGES]) {
            assert.equal(feed.test(path), false, path);
        }
        assert.deepEqual(STORED_APIS, ['/api/rankings-history?tour=ATP&meta=1']);
    });

    it('passes when pages and stored-data routes are 200 and the version matches', async () => {
        const result = await runSmokeChecks({
            origin: 'https://example.test',
            expectedVersion: 'tw-v57',
            fetchImpl: mockSite(),
            retries: 1,
            delayMs: 1,
        });
        assert.equal(result.ok, true);
    });

    it('retries and then fails loudly on a version mismatch', async () => {
        await assert.rejects(
            () => runSmokeChecks({
                origin: 'https://example.test',
                expectedVersion: 'tw-v58',
                fetchImpl: mockSite({ version: 'tw-v57' }),
                retries: 2,
                delayMs: 1,
                sleep: async () => {},
            }),
            /Smoke check failed after 2 attempts/,
        );
    });

    it('fails when a stored-data route is not 200', async () => {
        await assert.rejects(
            () => runSmokeChecks({
                origin: 'https://example.test',
                expectedVersion: 'tw-v57',
                fetchImpl: mockSite({ overrides: { '/api/rankings-history?tour=ATP&meta=1': 500 } }),
                retries: 1,
                delayMs: 1,
            }),
            /rankings-history\?tour=ATP&meta=1 returned 500, expected 200/,
        );
    });
});
