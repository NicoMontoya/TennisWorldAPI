export const DEFAULT_MAX_ATTEMPTS = 5;

export function headsMatch(a, b) {
    return Boolean(a && b && a.api === b.api && a.ui === b.ui);
}

export function deploymentMessage(heads) {
    return `api=${heads.api} ui=${heads.ui}`;
}

// Deploy the current master pair, then compare both master heads again.
// If either moved, redeploy. Never cancel a deploy that has already started.
export async function convergeRelease({
    readHeads,
    deploy,
    smoke,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    log = () => {},
}) {
    if (typeof readHeads !== 'function' || typeof deploy !== 'function') {
        throw new Error('convergeRelease requires readHeads and deploy');
    }

    let lastHeads = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const heads = await readHeads();
        lastHeads = heads;
        log(`Release attempt ${attempt}: ${deploymentMessage(heads)}`);
        await deploy(heads, { message: deploymentMessage(heads), attempt });
        const after = await readHeads();
        if (!headsMatch(heads, after)) {
            log(
                `Master heads moved during deploy (had ${deploymentMessage(heads)}, now ${deploymentMessage(after)}). Redeploying.`,
            );
            continue;
        }
        if (typeof smoke === 'function') await smoke(heads);
        return { heads, attempt, message: deploymentMessage(heads) };
    }

    throw new Error(
        `Release stopped: live version did not match both master heads after ${maxAttempts} attempts` +
        (lastHeads ? ` (last ${deploymentMessage(lastHeads)})` : '') +
        '. A person should inspect the overlapping runs and redeploy.',
    );
}
