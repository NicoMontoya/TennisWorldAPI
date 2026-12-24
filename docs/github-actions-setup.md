# GitHub Actions setup

The owner does this setup. Merging the workflow pull request does not create environments, secrets, or branch protection. If `production` or its secrets are missing, the release stops before deploy.

## Cloudflare token

Create a custom API token. Minimum permissions for this Worker (`tennisworld-api`) and its bindings (KV `TENNIS_CACHE`, D1 `tennisworld`, static assets, cron):

| Permission | Why |
| --- | --- |
| Account → Workers Scripts → Edit | Deploy the existing Worker, upload assets, keep cron triggers, roll back |
| Account → Account Settings → Read | Wrangler account lookup |

Bindings do not need separate KV or D1 Edit just to deploy. Add Account → D1 → Read only if you want to run the read-only migration list below. This site uses `workers.dev`, so Zone Workers Routes is not required.

Also copy the account id. Wrangler reads `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

## Where to paste each value

Create a GitHub environment named `production` in **both** repositories:

- `NicoMontoya/TennisWorldAPI`
- `NicoMontoya/TennisWorldUI`

In each environment, add:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

Do not put these values in repository secrets, workflow files, or vars. The release job reads them only from `production`, and only the secret-check and deploy steps receive them.

### Why both repos

TennisWorldUI calls the reusable workflow in TennisWorldAPI. GitHub runs that workflow in the **caller** repository. The `production` environment, its branch rule, and its secrets therefore resolve in whichever repo started the run:

- Merge to TennisWorldAPI → API `production`
- Merge to TennisWorldUI → UI `production`

The caller job cannot set `environment`. The reusable job does. No cross-repo personal access token is used. Both repos are public, so each release checks out the other with a normal public clone.

`secrets: inherit` is documented for callers in the same organization or enterprise. These repositories belong to a user account, so the UI caller should pass the two secrets by name. GitHub still requires that pass-through even when the values live only on the environment.

## Environment branch limits

On each `production` environment, set Deployment branches to **Selected branches and tags** and allow only `master`.

## Recommended branch protection

On `master` in both repos:

- Require a pull request before merging
- Require the Tests check to pass
- Do not allow force pushes

## Confirm migrations (read-only)

From the API folder, with your own Wrangler login:

```bash
npx wrangler d1 migrations list tennisworld --remote
```

Expect no unapplied migrations. Files `0001` through `0004` must already be applied. A release never runs `wrangler d1 migrations apply`. If a new `.sql` file is not listed in `migrations/applied.txt`, the release stops.

## Safe first run

1. Finish the environment, secrets, and branch limits above.
2. Merge this API pull request.
3. Watch the Release run. It tests both repos, dry-runs the Worker, then deploys.
4. If secrets are still missing, the run fails at "Require production secrets before deploy" and does not call `wrangler deploy`.

## UI caller

Add this file to TennisWorldUI as `.github/workflows/release.yml`:

```yaml
name: Release

on:
  push:
    branches: [master]

permissions:
  contents: read

jobs:
  release:
    uses: NicoMontoya/TennisWorldAPI/.github/workflows/release.yml@master
    permissions:
      contents: read
    secrets:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

Until that file is on TennisWorldUI `master`, only API merges release the site.

## Rollback

A failed smoke check does **not** roll back automatically. Overlapping API and UI releases can finish close together, and an automatic rollback could undo a newer good deploy. Smoke checks already retry. If they still fail, a person inspects the live site and rolls back:

```bash
cd TennisWorldAPI
npx wrangler rollback --name tennisworld-api --yes --message "manual rollback after failed smoke"
```

Without `--yes`, Wrangler asks for confirmation. `npx wrangler rollback --help` works without credentials.
