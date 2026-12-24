#!/usr/bin/env node
import { assertDeploySecrets } from './secrets.mjs';

try {
    assertDeploySecrets();
    console.log('Production deploy secrets are present.');
} catch (err) {
    console.error(err.message);
    process.exit(1);
}
