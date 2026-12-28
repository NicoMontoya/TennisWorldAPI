#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseCacheVersion, runSmokeChecks } from './smoke.mjs';

const uiDir = process.env.UI_DIR || resolve(process.cwd(), '../TennisWorldUI');
const version = parseCacheVersion(readFileSync(resolve(uiDir, 'sw.js'), 'utf8'));
console.log(`Smoke-checking live site for service worker ${version}`);
runSmokeChecks({ expectedVersion: version })
    .then(() => {
        console.log('Smoke check passed.');
    })
    .catch((err) => {
        console.error(err.message);
        process.exit(1);
    });
