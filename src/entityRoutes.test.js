import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { entityShellPath } from './index.js';

const HTML = '<!doctype html><html data-tw-preview="sprint1"><title>TennisWorld — Preview</title><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/shell/sprint1.css"><link rel="manifest" href="/manifest.json"><script src="/shared.js"></script><script type="module" src="/shell/sprint1.js"></script></html>';
const HTML_WITH_META = '<!doctype html><html data-tw-preview="sprint1"><meta name="robots" content="noindex,nofollow"><title>TennisWorld — Preview</title><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/shell/sprint1.css"><link rel="manifest" href="/manifest.json"><script src="/shared.js"></script><script type="module" src="/shell/sprint1.js"></script></html>';

function assetsEnv() {
    const fetched = [];
    const kv = { get: 0, put: 0 };
    const d1 = { prepare: 0 };
    return {
        fetched,
        kv,
        d1,
        env: {
            CORS_ORIGIN: '*',
            TENNIS_CACHE: {
                async get() { kv.get += 1; return null; },
                async put() { kv.put += 1; },
            },
            DB: {
                prepare() { d1.prepare += 1; throw new Error('D1 must not run'); },
            },
            ASSETS: {
                async fetch(request) {
                    const path = new URL(request.url).pathname;
                    fetched.push(path);
                    if (path === '/sprint1.html') {
                        return new Response(HTML, {
                            status: 200,
                            headers: {
                                'Content-Type': 'text/html; charset=utf-8',
                                'X-Content-Type-Options': 'nosniff',
                                'Referrer-Policy': 'no-referrer',
                            },
                        });
                    }
                    if (path === '/styles.css' || path === '/shell/sprint1.css') {
                        return new Response('body{}', {
                            status: 200,
                            headers: { 'Content-Type': 'text/css' },
                        });
                    }
                    if (path === '/shared.js' || path === '/shell/sprint1.js' || path === '/sw.js') {
                        return new Response('export {}', {
                            status: 200,
                            headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
                        });
                    }
                    if (path === '/manifest.json') {
                        return new Response('{"name":"TennisWorld"}', {
                            status: 200,
                            headers: { 'Content-Type': 'application/manifest+json' },
                        });
                    }
                    return new Response('missing', { status: 404 });
                },
            },
        },
    };
}

describe('player and tournament shell routes', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        delete globalThis.caches;
    });

    it('classifies new and legacy paths and rejects everything else', () => {
        expect(entityShellPath('/p/atp/47275')).toBe('shell');
        expect(entityShellPath('/p/wta/36558')).toBe('shell');
        expect(entityShellPath('/t/atp/21364')).toBe('shell');
        expect(entityShellPath('/t/wta/21364/')).toBe('shell');
        expect(entityShellPath('/p/88766')).toBe('shell');
        expect(entityShellPath('/t/21364')).toBe('shell');
        expect(entityShellPath('/today')).toBeNull();
        expect(entityShellPath('/p')).toBe('invalid');
        expect(entityShellPath('/p/atp')).toBe('invalid');
        expect(entityShellPath('/p/ATP/47275')).toBe('shell');
        expect(entityShellPath('/p/Atp/47275')).toBe('shell');
        expect(entityShellPath('/p/WTA/36558')).toBe('shell');
        expect(entityShellPath('/t/ATP/21364')).toBe('shell');
        expect(entityShellPath('/t/Atp/21364')).toBe('shell');
        expect(entityShellPath('/t/Wta/17465')).toBe('shell');
        expect(entityShellPath('/p/ITF/47275')).toBe('invalid');
        expect(entityShellPath('/t/CHALLENGER/1')).toBe('invalid');
        expect(entityShellPath('/p/itf/47275')).toBe('invalid');
        expect(entityShellPath('/p/atp/47275/extra')).toBe('invalid');
        expect(entityShellPath('/p/atp/12345678901')).toBe('invalid');
        expect(entityShellPath(`/t/atp/${'1'.repeat(21)}`)).toBe('invalid');
        expect(entityShellPath('/p//atp/47275')).toBe('invalid');
        expect(entityShellPath('/p/atp/../47275')).toBe('invalid');
        expect(entityShellPath('/p/./47275')).toBe('invalid');
        expect(entityShellPath('/p/atp/47275.')).toBe('invalid');
        expect(entityShellPath('/p/atp/<script>')).toBe('invalid');
        expect(entityShellPath('/p/atp/47275\u0000')).toBe('invalid');
        expect(entityShellPath('/p/atp%2F47275')).toBe('invalid');
    });

    it('serves the same page when the tour is capitalised', async () => {
        const { env, kv, d1 } = assetsEnv();
        const paths = [
            '/p/ATP/47275',
            '/p/Atp/47275',
            '/p/WTA/36558',
            '/t/ATP/21364',
            '/t/Atp/21364',
            '/t/WTA/17465',
            '/t/Wta/17465',
        ];
        for (const path of paths) {
            const res = await worker.fetch(new Request(`https://example.test${path}`), env);
            expect(res.status, path).toBe(200);
            expect(await res.text(), path).toBe(HTML_WITH_META);
            expect(entityShellPath(path), path).toBe('shell');
        }
        for (const path of ['/p/ITF/47275', '/t/Challenger/1', '/p/ATPX/47275']) {
            const res = await worker.fetch(new Request(`https://example.test${path}`), env);
            const text = await res.text();
            expect(res.status, path).toBe(404);
            expect(text, path).toContain('This page is not available.');
            expect(text, path).not.toContain(path);
            expect(text, path).not.toContain('47275');
            expect(text, path).not.toContain('ITF');
            expect(text, path).not.toContain('Challenger');
            expect(text, path).not.toContain('ATPX');
            expect(entityShellPath(path), path).toBe('invalid');
        }
        expect(kv.get).toBe(0);
        expect(kv.put).toBe(0);
        expect(d1.prepare).toBe(0);
    });

    it('serves the shell for new and legacy links without storage or upstream', async () => {
        const fetchSpy = vi.fn(async () => {
            throw new Error('upstream must not run');
        });
        vi.stubGlobal('fetch', fetchSpy);
        const { env, fetched, kv, d1 } = assetsEnv();
        const paths = [
            '/p/atp/47275',
            '/p/wta/36558',
            '/t/atp/21364',
            '/t/wta/99/',
            '/p/ATP/47275',
            '/p/Atp/47275',
            '/p/WTA/36558',
            '/t/ATP/21364',
            '/t/Atp/21364',
            '/t/Wta/17465',
            '/p/88766',
            '/t/21364',
            '/p/88766?tour=WTA',
            '/t/21364?tour=WTA',
        ];
        for (const path of paths) {
            const signedOut = await worker.fetch(new Request(`https://example.test${path}`), env);
            const signedIn = await worker.fetch(new Request(`https://example.test${path}`, {
                headers: { Cookie: 'tw_session=member' },
            }), env);
            expect(signedOut.status, path).toBe(200);
            expect(signedIn.status, path).toBe(200);
            expect(signedOut.headers.get('content-type'), path).toMatch(/text\/html/i);
            expect(signedOut.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
            expect(signedOut.headers.get('x-content-type-options'), path).toBe('nosniff');
            expect(signedOut.headers.get('referrer-policy'), path).toBe('no-referrer');
            expect(signedOut.headers.get('location'), path).toBeNull();
            const outBody = await signedOut.text();
            const inBody = await signedIn.text();
            expect(outBody, path).toBe(HTML_WITH_META);
            expect(inBody, path).toBe(outBody);
        }
        expect(fetched.every((url) => url === '/sprint1.html')).toBe(true);
        expect(kv.get).toBe(0);
        expect(kv.put).toBe(0);
        expect(d1.prepare).toBe(0);
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('returns a fixed HTML 404 that never echoes the input', async () => {
        const { env, fetched, kv, d1 } = assetsEnv();
        const fetchSpy = vi.fn(async () => {
            throw new Error('upstream must not run');
        });
        vi.stubGlobal('fetch', fetchSpy);
        const bad = [
            '/p/atp%2F47275',
            '/p//47275',
            '/p/atp//47275',
            '/p/atp/47275.',
            `/p/atp/${'9'.repeat(40)}`,
            '/p/itf/47275',
            '/p/ITF/47275',
            '/t/WTAEXTRA/1',
            '/p/atp/%3Cscript%3Ealert(1)%3C/script%3E',
            '/t/atp/21364%00',
            '/p/atp/%3Cscript%3E',
            '/t/challenger/1',
            '/p/atp/s103819',
        ];
        for (const path of bad) {
            let res;
            try {
                res = await worker.fetch(new Request(`https://example.test${path}`), env);
            } catch {
                expect(entityShellPath(new URL(`https://example.test${path}`, 'https://example.test').pathname)).toBe('invalid');
                continue;
            }
            const text = await res.text();
            expect(res.status, path).toBe(404);
            expect(res.headers.get('content-type'), path).toMatch(/text\/html/i);
            expect(res.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
            expect(res.headers.get('location'), path).toBeNull();
            expect(text, path).toContain('href="/today"');
            expect(text, path).toContain('This page is not available.');
            expect(text, path).not.toContain('Unknown route');
            expect(text, path).not.toContain('47275');
            expect(text, path).not.toContain('21364');
            expect(text, path).not.toContain('script');
            expect(text, path).not.toContain(path);
            expect(text, path).not.toContain('itf');
            expect(text, path).not.toContain('ATP');
            expect(text, path).not.toContain('challenger');
            expect(text, path).not.toContain('s103819');
            expect(text, path).not.toMatch(/\{.*"error"/);
        }
        expect(fetched).not.toContain('/sprint1.html');
        expect(kv.get).toBe(0);
        expect(kv.put).toBe(0);
        expect(d1.prepare).toBe(0);
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('HEAD matches GET on a valid link and on the fixed 404', async () => {
        const { env } = assetsEnv();
        const get = await worker.fetch(new Request('https://example.test/p/atp/47275'), env);
        const head = await worker.fetch(new Request('https://example.test/p/atp/47275', { method: 'HEAD' }), env);
        expect(head.status).toBe(get.status);
        expect(await head.text()).toBe('');
        expect(head.headers.get('x-robots-tag')).toBe('noindex, nofollow');

        const badGet = await worker.fetch(new Request('https://example.test/p/itf/1'), env);
        const badHead = await worker.fetch(new Request('https://example.test/p/itf/1', { method: 'HEAD' }), env);
        expect(badHead.status).toBe(404);
        expect(await badHead.text()).toBe('');
        expect(await badGet.text()).toContain('Today');
    });

    it('keeps root-absolute assets reachable from a nested player path', async () => {
        const { env } = assetsEnv();
        const page = await worker.fetch(new Request('https://example.test/p/atp/47275'), env);
        const html = await page.text();
        expect(html).toContain('href="/styles.css"');
        expect(html).toContain('href="/shell/sprint1.css"');
        expect(html).toContain('href="/manifest.json"');
        expect(html).toContain('src="/shared.js"');
        expect(html).toContain('src="/shell/sprint1.js"');

        for (const path of ['/styles.css', '/shell/sprint1.css', '/manifest.json', '/shared.js', '/shell/sprint1.js', '/sw.js']) {
            const res = await worker.fetch(new Request(`https://example.test${path}`), env);
            expect(res.status, path).toBe(200);
            expect(res.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
        }
    });
});
