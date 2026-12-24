const REQUIRED = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'];

export function missingDeploySecrets(env = process.env) {
    return REQUIRED.filter((name) => !String(env[name] || '').trim());
}

export function assertDeploySecrets(env = process.env) {
    const missing = missingDeploySecrets(env);
    if (missing.length) {
        throw new Error(
            `Release stopped before deploy: missing ${missing.join(' and ')}. ` +
            'Add both values as secrets on the GitHub environment named production, limited to master. ' +
            'See docs/github-actions-setup.md. Nothing was deployed.',
        );
    }
}

export function redact(text, env = process.env) {
    let out = String(text);
    for (const name of REQUIRED) {
        const value = String(env[name] || '');
        if (value) out = out.split(value).join('[redacted]');
    }
    return out;
}
