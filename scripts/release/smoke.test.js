import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    CORE_APIS,
    MAIN_PAGES,
    MEMBER_ROUTES,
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
        if (MEMBER_ROUTES.includes(path)) return { status: 401, text: async () => '' };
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

    it('does not call routes with arbitrary ids', () => {
        for (const path of [...CORE_APIS, ...MEMBER_ROUTES, ...MAIN_PAGES]) {
            assert.equal(/playerKey=|tournamentKey=|\/matchup\/|playerKeyA=/.test(path), false, path);
        }
    });

    it('passes when pages are 200, members are 401, and the version matches', async () => {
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

    it('fails when a members-only route is not 401', async () => {
        await assert.rejects(
            () => runSmokeChecks({
                origin: 'https://example.test',
                expectedVersion: 'tw-v57',
                fetchImpl: mockSite({ overrides: { '/api/auth/me': 200 } }),
                retries: 1,
                delayMs: 1,
            }),
            /\/api\/auth\/me returned 200, expected 401/,
        );
    });
});
