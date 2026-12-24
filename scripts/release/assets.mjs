import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ignore from 'ignore';

const DEFAULT_IGNORE = ['/.assetsignore', '/_redirects', '/_headers'];
const FORBIDDEN_SEGMENTS = new Set(['.git', '.github']);

export function toPosix(rel) {
    return String(rel).split(sep).join('/');
}

export function hasForbiddenSegment(rel) {
    return toPosix(rel)
        .split('/')
        .some((part) => FORBIDDEN_SEGMENTS.has(part));
}

export function loadAssetsIgnore(uiDir) {
    const raw = readFileSync(join(uiDir, '.assetsignore'), 'utf8');
    return ignore().add([...DEFAULT_IGNORE, ...raw.split(/\r?\n/)]);
}

function walkFiles(dir, base = dir, out = []) {
    for (const name of readdirSync(dir)) {
        const abs = join(dir, name);
        const st = statSync(abs);
        if (st.isDirectory()) walkFiles(abs, base, out);
        else if (st.isFile()) out.push(toPosix(relative(base, abs)));
    }
    return out;
}

// Mirrors Wrangler 3 buildAssetManifest: walk the assets directory and drop
// paths matched by .assetsignore plus Wrangler's default metafile ignores.
// `wrangler deploy --dry-run` skips the asset upload, so this is the dry-run
// asset list the release checks.
export function listPublishedAssets(uiDir) {
    const ig = loadAssetsIgnore(uiDir);
    return walkFiles(uiDir)
        .filter((rel) => !ig.ignores(rel))
        .sort();
}

export function findForbiddenPublishedAssets(uiDir) {
    return listPublishedAssets(uiDir).filter(hasForbiddenSegment);
}

export function assertPublicAssetsSafe(uiDir) {
    const ignoreText = readFileSync(join(uiDir, '.assetsignore'), 'utf8');
    const patterns = ignoreText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
    for (const required of ['.git', '.github']) {
        if (!patterns.includes(required)) {
            throw new Error(
                `Release stopped: TennisWorldUI/.assetsignore must list ${required} so that directory is never published.`,
            );
        }
    }
    const published = listPublishedAssets(uiDir);
    const forbidden = published.filter(hasForbiddenSegment);
    if (forbidden.length) {
        throw new Error(
            `Release stopped: dry-run asset list contains ${forbidden.join(', ')}. .git and .github must never be served.`,
        );
    }
    if (!published.includes('sw.js')) {
        throw new Error('Release stopped: dry-run asset list is missing sw.js.');
    }
    return published;
}
