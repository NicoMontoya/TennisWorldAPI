import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertDeploySecrets, missingDeploySecrets, redact } from './secrets.mjs';

describe('deploy secrets', () => {
    it('fails clearly when production secrets are missing', () => {
        assert.deepEqual(missingDeploySecrets({}), [
            'CLOUDFLARE_API_TOKEN',
            'CLOUDFLARE_ACCOUNT_ID',
        ]);
        assert.throws(
            () => assertDeploySecrets({}),
            /Release stopped before deploy: missing CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID/,
        );
        assert.throws(() => assertDeploySecrets({}), /Nothing was deployed/);
    });

    it('redacts secret values from logs', () => {
        const env = {
            CLOUDFLARE_API_TOKEN: 'token-value',
            CLOUDFLARE_ACCOUNT_ID: 'account-value',
        };
        assert.equal(redact('token-value and account-value', env), '[redacted] and [redacted]');
    });
});
