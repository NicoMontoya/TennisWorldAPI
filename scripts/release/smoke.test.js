import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    ENTITY_PAGES,
    HTML_PAGES,
    MAIN_PAGES,
    MISSING_ENTITY_PAGES,
    STORED_APIS,
    parseCacheVersion,
    runSmokeChecks,
} from './smoke.mjs';

function mockSite({ version = 'tw-v57', overrides = {} } = {}) {
    return async (url) => {
        const path = url.replace('https://example.test', '');
        if (overrides[path] != null) {
            const value = overrides[path];
            if (typeof value === 'object') {
                return {
                    status: value.status,
                    headers: { get: () => value.contentType || '' },
                    text: async () => value.body || '',
                };
            }
            return { status: value, headers: { get: () => '' }, text: async () => '' };
        }
        if (path === '/sw.js') {
            return {
                status: 200,
                headers: { get: () => 'application/javascript' },
                text: async () => `const CACHE_VERSION  = '${version}';\n`,
            };
        }
        if (path === '/manifest.json') {
            return {
                status: 200,
                headers: { get: () => 'application/json' },
                text: async () => '{"name":"TennisWorld"}',
            };
        }
        if (path === '/api/rankings-history?tour=ATP&meta=1') {
            return {
                status: 200,
                headers: { get: () => 'application/json' },
                text: async () => '{"ok":true,"data":{}}',
            };
        }
        if (MISSING_ENTITY_PAGES.includes(path) || path.startsWith('/.git') || path.startsWith('/.github')) {
            return { status: 404, headers: { get: () => 'text/html' }, text: async () => '' };
        }
        if (HTML_PAGES.includes(path) || ENTITY_PAGES.includes(path) || path === '/robots.txt') {
            return {
                status: 200,
                headers: { get: () => (path === '/robots.txt' ? 'text/plain' : 'text/html') },
                text: async () => (path === '/robots.txt' ? 'User-agent: *' : '<!doctype html>'),
            };
        }
        return { status: 200, headers: { get: () => 'text/plain' }, text: async () => 'ok' };
    };
}

describe('smoke checks', () => {
    it('reads CACHE_VERSION from sw.js', () => {
        assert.equal(parseCacheVersion("const CACHE_VERSION  = 'tw-v57';\n"), 'tw-v57');
    });

    it('uses pages and stored-data routes only', () => {
        const feed = /\/api\/(standings|calendar|livescore|hub|fixtures|draws|tournaments)|playerKey=|tournamentKey=/;
        for (const path of [...STORED_APIS, ...MAIN_PAGES, ...ENTITY_PAGES, ...MISSING_ENTITY_PAGES]) {
            assert.equal(feed.test(path), false, path);
        }
        assert.deepEqual(STORED_APIS, ['/api/rankings-history?tour=ATP&meta=1']);
    });

    it('passes when pages are html, manifest is JSON, and rankings-history is ok', async () => {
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

    it('fails when a page is not text/html', async () => {
        await assert.rejects(
            () => runSmokeChecks({
                origin: 'https://example.test',
                expectedVersion: 'tw-v57',
                fetchImpl: mockSite({
                    overrides: { '/today': { status: 200, contentType: 'text/plain', body: 'nope' } },
                }),
                retries: 1,
                delayMs: 1,
            }),
            /\/today content-type is text\/plain, expected text\/html/,
        );
    });
});
