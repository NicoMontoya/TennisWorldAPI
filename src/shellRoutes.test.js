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

        const classic = await worker.fetch(new Request('https://example.test/classic'), env);
        const classicHtml = await classic.text();
        expect(classic.status).toBe(200);
        expect(classicHtml).toContain('Career Trajectories');
        expect(classicHtml).toContain('<meta name="robots" content="noindex,nofollow">');
        expect(classic.headers.get('x-robots-tag')).toBe('noindex, nofollow');
        expect(classic.headers.get('x-content-type-options')).toBe('nosniff');

        const classicScores = await worker.fetch(new Request('https://example.test/classic/scores'), env);
        expect(await classicScores.text()).toContain('Scores');
        expect(classicScores.headers.get('x-robots-tag')).toBe('noindex, nofollow');

        const classicRankings = await worker.fetch(new Request('https://example.test/classic/rankings'), env);
        expect(await classicRankings.text()).toContain('Rankings');

        const scores = await worker.fetch(new Request('https://example.test/scores'), env);
        expect(await scores.text()).toContain('Scores');
        expect(scores.headers.get('x-robots-tag')).toBe('noindex, nofollow');

        const unknown = await worker.fetch(new Request('https://example.test/no-such-page'), env);
        expect(unknown.status).toBe(404);
        expect(await unknown.json()).toEqual({ error: 'Unknown route: /no-such-page' });
        expect(unknown.headers.get('x-robots-tag')).toBe('noindex, nofollow');

        expect(fetched.filter(path => path === '/sprint1.html').length).toBeGreaterThan(0);
        expect(fetched).toContain('/');
        expect(fetched).toContain('/scores');
        expect(fetched).toContain('/rankings');
        expect(fetched).not.toContain('/classic');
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
        ];
        for (const path of bad) {
            const res = await worker.fetch(new Request(`https://example.test${path}`), env);
            const text = await res.text();
            expect(res.status, path).toBe(404);
            expect(JSON.parse(text), path).toEqual({ error: 'Not found' });
            expect(text, path).not.toContain('not-an-id');
            expect(text, path).not.toContain('script');
            expect(text, path).not.toContain('SINNER');
            expect(res.headers.get('x-robots-tag'), path).toBe('noindex, nofollow');
        }
    });
});
