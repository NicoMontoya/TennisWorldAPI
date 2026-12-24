export const LIVE_ORIGIN = 'https://tennisworld-api.nicomontoya.workers.dev';

export const MAIN_PAGES = [
    '/',
    '/today',
    '/schedule',
    '/picks',
    '/rankings',
    '/me',
    '/index.html',
    '/scores.html',
    '/rankings.html',
    '/draws.html',
    '/analytics.html',
    '/profile.html',
    '/player.html',
    '/sprint1.html',
    '/manifest.json',
    '/robots.txt',
    '/sw.js',
];

// Stored-data only. rankings-history meta reads the KV index and does not
// call a paid feed. Do not add standings, calendar, hub, livescore, or any
// route that can miss cache and spend an upstream call.
export const STORED_APIS = [
    '/api/rankings-history?tour=ATP&meta=1',
];

export const PRIVATE_PATHS = [
    '/.git/HEAD',
    '/.git/config',
    '/.github/workflows/release.yml',
    '/.github/workflows/test.yml',
];

export function parseCacheVersion(swSource) {
    const match = String(swSource).match(/const CACHE_VERSION\s*=\s*'([^']+)'/);
    if (!match) throw new Error('Could not read CACHE_VERSION from sw.js');
    return match[1];
}

async function fetchStatus(fetchImpl, url) {
    const res = await fetchImpl(url, { redirect: 'manual' });
    const body = await res.text();
    return { status: res.status, body };
}

export async function runSmokeChecks({
    origin = LIVE_ORIGIN,
    expectedVersion,
    fetchImpl = fetch,
    retries = 8,
    delayMs = 2000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
    if (!expectedVersion) throw new Error('Smoke check needs the CACHE_VERSION just released');

    let lastError = null;
    for (let attempt = 1; attempt <= retries; attempt += 1) {
        try {
            await checkOnce({ origin, expectedVersion, fetchImpl });
            return { ok: true, attempt, version: expectedVersion };
        } catch (err) {
            lastError = err;
            if (attempt < retries) await sleep(delayMs * attempt);
        }
    }
    throw new Error(
        `Smoke check failed after ${retries} attempts: ${lastError?.message || lastError}. ` +
        'The workflow does not roll back automatically. Inspect the live site, then run ' +
        '`./node_modules/.bin/wrangler rollback --name tennisworld-api --yes --message "manual rollback after failed smoke"`.',
    );
}

async function checkOnce({ origin, expectedVersion, fetchImpl }) {
    const sw = await fetchStatus(fetchImpl, `${origin}/sw.js`);
    if (sw.status !== 200) throw new Error(`/sw.js returned ${sw.status}`);
    const liveVersion = parseCacheVersion(sw.body);
    if (liveVersion !== expectedVersion) {
        throw new Error(`Live service worker is ${liveVersion}, expected ${expectedVersion}`);
    }

    for (const path of MAIN_PAGES) {
        const res = await fetchStatus(fetchImpl, `${origin}${path}`);
        if (res.status !== 200) throw new Error(`${path} returned ${res.status}, expected 200`);
    }
    for (const path of STORED_APIS) {
        const res = await fetchStatus(fetchImpl, `${origin}${path}`);
        if (res.status !== 200) throw new Error(`${path} returned ${res.status}, expected 200`);
    }
    for (const path of PRIVATE_PATHS) {
        const res = await fetchStatus(fetchImpl, `${origin}${path}`);
        if (res.status === 200) throw new Error(`${path} returned 200; .git and .github must not be served`);
    }
}
