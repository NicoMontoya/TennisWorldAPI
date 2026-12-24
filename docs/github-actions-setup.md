# GitHub Actions setup

The owner does this setup. Merging the workflow pull request does not create environments, secrets, rulesets, or tokens. Later changes to `.github/workflows/` or `wrangler.toml` need a Security pass.

Do the steps in this order. The ruleset comes before the token.

## 1. Ruleset on master, both repos

Create a ruleset on `master` in `NicoMontoya/TennisWorldAPI` and `NicoMontoya/TennisWorldUI`:

- Require a pull request before merging
- Require the test check named `test`
- Block force pushes
- Block deletion
- Allow no bypass
- Do **not** require a GitHub approval. Every pull request is under the same account.

## 2. Production environment, both repos

Create a GitHub environment named `production` in both repositories. Limit deployment branches to `master`.

Store these as **environment** secrets on `production`, not as repository secrets:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

TennisWorldUI calls the reusable workflow in TennisWorldAPI. GitHub resolves `production` in the caller repository, so both repos need the environment.

## 3. Cloudflare token

Create a new token for one account with **Workers Scripts Edit** and **no D1 Edit**. Bindings do not need D1 Edit to deploy. This workflow never runs `wrangler d1`, `wrangler secret`, or a migration.

## Confirm migrations (read-only, outside CI)

```bash
npx wrangler d1 migrations list tennisworld --remote
```

`migrations/applied.txt` starts with `0001_last_good.sql` and `0002_invites.sql`. Add `0003_picks.sql` and `0004_matchup.sql` only after that command shows they are applied. A release stops while any `.sql` file is missing from the list.

## UI caller

Shared release steps live in TennisWorldAPI. TennisWorldUI needs only:

`.github/workflows/test.yml` — same pull_request test shape as the API repo, running the UI suite.

`.github/workflows/release.yml`:

```yaml
name: Release

on:
  push:
    branches: [master]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  release:
    if: github.ref == 'refs/heads/master'
    uses: NicoMontoya/TennisWorldAPI/.github/workflows/release.yml@master
    permissions:
      contents: read
    secrets:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

## Rollback

A failed smoke check fails the run and does not roll back. Overlapping API and UI releases can finish close together, and an automatic rollback could undo a newer deploy.

```bash
cd TennisWorldAPI
./node_modules/.bin/wrangler rollback --name tennisworld-api --yes --message "manual rollback after failed smoke"
```
