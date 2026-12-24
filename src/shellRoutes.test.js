import { afterEach, describe, expect, it } from 'vitest';
import worker from './index.js';

const HTML = '<!doctype html><html data-tw-preview="sprint1"><title>TennisWorld — Preview</title></html>';
const HTML_WITH_META = '<!doctype html><html data-tw-preview="sprint1"><meta name="robots" content="noindex,nofollow"><title>TennisWorld — Preview</title></html>';

function assetsEnv(headers) {
    const fetched = [];
    return {
        env: {
            CORS_ORIGIN: '*',
            ASSETS: {
                async fetch(request) {
                    fetched.push(request.url);
                    return new Response(HTML, {
                        status: 200,
                        headers,
                    });
                },
            },
        },
        fetched,
    };
}

describe('sprint1 shell routes', () => {
    afterEach(() => {
        delete globalThis.caches;
    });

    it('serves sprint1.html for the four shell paths, including a trailing slash and query', async () => {
        const { env, fetched } = assetsEnv({
            'Content-Type': 'text/html; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
        });
        const paths = [
            '/',
            '/today',
            '/schedule',
            '/picks',
            '/rankings',
            '/me',
            '/today/',
            '/schedule/?week=1',
            '/picks?tour=WTA',
            '/me/?x=1',
        ];
        for (const path of paths) {
            const res = await worker.fetch(new Request(`https://example.test${path}`), env);
            const body = await res.text();
            expect(res.status, path).toBe(200);
            expect(res.headers.get('content-type'), path).toMatch(/text\/html/i);
            expect(body, path).toBe(HTML_WITH_META);
            expect(res.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
            expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
            expect(res.headers.get('referrer-policy'), path).toBe('no-referrer');
        }
        expect(fetched.length).toBe(paths.length);
        expect(fetched.every(url => url.endsWith('/sprint1.html'))).toBe(true);
    });

    it('follows a 307 from /sprint1.html on the server and keeps the shell URL', async () => {
        const fetched = [];
        const env = {
            CORS_ORIGIN: '*',
            ASSETS: {
                async fetch(request) {
                    const url = new URL(request.url);
                    fetched.push(url.pathname);
                    if (url.pathname === '/sprint1.html') {
                        return new Response(null, {
                            status: 307,
                            headers: { Location: '/sprint1' },
                        });
                    }
                    if (url.pathname === '/sprint1') {
                        return new Response(HTML, {
                            status: 200,
                            headers: {
                                'Content-Type': 'text/html; charset=utf-8',
                                'X-Content-Type-Options': 'nosniff',
                            },
                        });
                    }
                    return new Response('missing', { status: 404 });
                },
            },
        };
        const res = await worker.fetch(new Request('https://example.test/today?tour=ATP'), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('location')).toBeNull();
        expect(res.headers.get('content-type')).toMatch(/text\/html/i);
        expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(await res.text()).toBe(HTML_WITH_META);
        expect(fetched).toEqual(['/sprint1.html', '/sprint1']);
    });

    it('sets X-Robots-Tag noindex, nofollow even when the asset sent a weaker tag', async () => {
        const { env } = assetsEnv({
            'Content-Type': 'text/html; charset=utf-8',
            'X-Robots-Tag': 'noindex',
        });
        const res = await worker.fetch(new Request('https://example.test/today'), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
        expect(await res.text()).toContain('<meta name="robots" content="noindex,nofollow">');
    });

    it('HEAD on the HTML tab paths matches GET', async () => {
        const { env } = assetsEnv({ 'Content-Type': 'text/html; charset=utf-8' });
        for (const path of ['/', '/today', '/schedule', '/picks', '/me']) {
            const get = await worker.fetch(new Request(`https://example.test${path}`), env);
            const head = await worker.fetch(new Request(`https://example.test${path}`, { method: 'HEAD' }), env);
            expect(head.status, path).toBe(get.status);
            expect(head.status, path).not.toBe(404);
            expect(await head.text(), path).toBe('');
            expect(head.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
        }
    });

    it('stamps X-Robots-Tag on an asset served through the ASSETS binding', async () => {
        const env = {
            CORS_ORIGIN: '*',
            ASSETS: {
                async fetch() {
                    return new Response('body{color:red}', {
                        status: 200,
                        headers: { 'Content-Type': 'text/css' },
                    });
                },
            },
        };
        const res = await worker.fetch(new Request('https://example.test/app.css'), env);
        expect(res.status).toBe(200);
        expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
        expect(await res.text()).toBe('body{color:red}');
    });

    it('leaves /rankings and unknown paths on the existing JSON 404 when no asset matches', async () => {
        const fetched = [];
        const env = {
            CORS_ORIGIN: '*',
            ASSETS: {
                async fetch(request) {
                    fetched.push(new URL(request.url).pathname);
                    return new Response('missing', { status: 404 });
                },
            },
        };
        const paths = ['/todayx', '/api/today', '/foo', '/today//', '/today/extra', '/classic/nope'];
        for (const path of paths) {
            const res = await worker.fetch(new Request(`https://example.test${path}`), env);
            expect(res.status, path).toBe(404);
            expect(await res.json(), path).toEqual({ error: `Unknown route: ${path}` });
            expect(res.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
        }
        const post = await worker.fetch(new Request('https://example.test/today', { method: 'POST' }), env);
        expect(post.status).toBe(404);
        expect(await post.json()).toEqual({ error: 'Unknown route: /today' });
        expect(fetched).not.toContain('/sprint1.html');
        expect(fetched).not.toContain('/api/today');
        expect(fetched).toContain('/foo');
    });

    it('serves the mobile shell at / and the old home at /classic', async () => {
        const fetched = [];
        const env = {
            CORS_ORIGIN: '*',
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
                    if (path === '/shared.js') {
                        return new Response('shared-js', {
                            status: 200,
                            headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
                        });
                    }
                    if (path === '/' || path === '/scores' || path === '/rankings') {
                        const title = path === '/'
                            ? 'Career Trajectories'
                            : (path === '/scores' ? 'Scores' : 'Rankings');
                        return new Response(`<html><title>${title}</title></html>`, {
                            status: 200,
                            headers: {
                                'Content-Type': 'text/html; charset=utf-8',
                                'X-Content-Type-Options': 'nosniff',
                            },
                        });
                    }
                    return new Response('missing', { status: 404 });
                },
            },
        };

        const root = await worker.fetch(new Request('https://example.test/'), env);
        expect(root.status).toBe(200);
        expect(root.headers.get('location')).toBeNull();
        expect(await root.text()).toBe(HTML_WITH_META);
        expect(root.headers.get('x-robots-tag')).toBe('noindex, nofollow');
        expect(root.headers.get('x-content-type-options')).toBe('nosniff');
        expect(root.headers.get('referrer-policy')).toBe('no-referrer');

        const rankings = await worker.fetch(new Request('https://example.test/rankings'), env);
        expect(rankings.status).toBe(200);
        expect(await rankings.text()).toBe(HTML_WITH_META);
        expect(rankings.headers.get('x-robots-tag')).toBe('noindex, nofollow');

        const scores = await worker.fetch(new Request('https://example.test/scores'), env);
        expect(await scores.text()).toContain('Scores');
        expect(scores.headers.get('x-robots-tag')).toBe('noindex, nofollow');

        const shared = await worker.fetch(new Request('https://example.test/shared.js'), env);
        expect(shared.status).toBe(200);
        expect(await shared.text()).toBe('shared-js');
        expect(shared.headers.get('content-type')).toMatch(/javascript/i);
        expect(fetched).toContain('/shared.js');

        const unknown = await worker.fetch(new Request('https://example.test/no-such-page'), env);
        expect(unknown.status).toBe(404);
        expect(await unknown.json()).toEqual({ error: 'Unknown route: /no-such-page' });
        expect(unknown.headers.get('x-robots-tag')).toBe('noindex, nofollow');

        const nope = await worker.fetch(new Request('https://example.test/classic/nope'), env);
        expect(nope.status).toBe(404);
        expect(await nope.json()).toEqual({ error: 'Unknown route: /classic/nope' });
        expect(nope.headers.get('location')).toBeNull();

        expect(fetched.filter(path => path === '/sprint1.html').length).toBeGreaterThan(0);
        expect(fetched).toContain('/scores');
        expect(fetched).not.toContain('/classic');
    });

    it('redirects /classic to a fixed html path and drops the query', async () => {
        const cases = [
            ['/classic', '/index.html'],
            ['/classic/', '/index.html'],
            ['/classic/scores', '/scores.html'],
            ['/classic/scores/', '/scores.html'],
            ['/classic/rankings', '/rankings.html'],
            ['/classic/rankings/', '/rankings.html'],
        ];
        for (const [path, location] of cases) {
            const res = await worker.fetch(new Request(`https://example.test${path}`), { CORS_ORIGIN: '*' });
            expect(res.status, path).toBe(302);
            expect(res.headers.get('location'), path).toBe(location);
            expect(res.headers.get('cache-control'), path).toBe('no-store');
            expect(res.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
        }

        const poisoned = await worker.fetch(
            new Request('https://example.test/classic/scores?next=https://evil.example'),
            { CORS_ORIGIN: '*' },
        );
        expect(poisoned.status).toBe(302);
        expect(poisoned.headers.get('location')).toBe('/scores.html');
        expect(poisoned.headers.get('location')).not.toContain('evil');
        expect(poisoned.headers.get('cache-control')).toBe('no-store');

        const doubled = await worker.fetch(
            new Request('https://example.test/classic//evil.example'),
            { CORS_ORIGIN: '*' },
        );
        expect(doubled.status).toBe(404);
        expect(doubled.headers.get('location')).toBeNull();
        expect(JSON.stringify(doubled.headers)).not.toContain('evil.example');
    });

    it('serves the shell for /matchup/{idA}-{idB} and does not echo a bad segment', async () => {
        const { env, fetched } = assetsEnv({
            'Content-Type': 'text/html; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
        });
        const good = [
            '/matchup/100-200',
            '/matchup/200-100/',
            '/matchup/s103819-47275',
            '/matchup/47275-s206173?tour=ATP',
        ];
        for (const path of good) {
            const res = await worker.fetch(new Request(`https://example.test${path}`), env);
            expect(res.status, path).toBe(200);
            expect(res.headers.get('content-type'), path).toMatch(/text\/html/i);
            expect(await res.text(), path).toBe(HTML_WITH_META);
            expect(res.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
            expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
            expect(res.headers.get('referrer-policy'), path).toBe('no-referrer');
        }
        const head = await worker.fetch(new Request('https://example.test/matchup/100-200', { method: 'HEAD' }), env);
        expect(head.status).toBe(200);
        expect(await head.text()).toBe('');
        expect(head.headers.get('x-robots-tag')).toBe('noindex, nofollow');
        expect(fetched.every(url => url.endsWith('/sprint1.html'))).toBe(true);

        const bad = [
            '/matchup/not-an-id',
            '/matchup/100',
            '/matchup/100-200-300',
            '/matchup/100-<script>',
            '/matchup/SINNER-200',
            '/matchup/itf/100-200',
            '/matchup/atp/s100-200',
            '/matchup/atp/100-100',
        ];
        for (const path of bad) {
            const res = await worker.fetch(new Request(`https://example.test${path}`), env);
            const text = await res.text();
            expect(res.status, path).toBe(404);
            expect(text, path).toContain("We couldn't find this matchup.");
            expect(text, path).toContain('See rankings');
            expect(text, path).toContain('href="/rankings"');
            expect(text, path).not.toContain('not-an-id');
            expect(text, path).not.toContain('script');
            expect(text, path).not.toContain('SINNER');
            expect(text, path).not.toContain('itf');
            expect(res.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
        }
    });

    it('serves tour matchup pages and redirects the swapped id order', async () => {
        const { env } = assetsEnv({
            'Content-Type': 'text/html; charset=utf-8',
        });
        for (const path of ['/matchup/atp/100-200', '/matchup/wta/36558-38911']) {
            const res = await worker.fetch(new Request(`https://example.test${path}`), env);
            expect(res.status, path).toBe(200);
            expect(await res.text(), path).toBe(HTML_WITH_META);
        }
        const swapped = await worker.fetch(new Request('https://example.test/matchup/atp/200-100'), env);
        expect(swapped.status).toBe(302);
        expect(swapped.headers.get('location')).toBe('/matchup/atp/100-200');
        const upper = await worker.fetch(new Request('https://example.test/matchup/WTA/38911-36558'), env);
        expect(upper.status).toBe(302);
        expect(upper.headers.get('location')).toBe('/matchup/wta/36558-38911');
        const old = await worker.fetch(new Request('https://example.test/matchup/200-100'), env);
        expect(old.status).toBe(200);
        expect(old.headers.get('location')).toBeNull();
    });
});
