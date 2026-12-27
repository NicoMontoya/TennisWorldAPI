# GitHub Actions setup

The owner does this setup. Merging either workflow pull request does not create environments, secrets, rulesets, or tokens. Later changes to `.github/workflows/` or `wrangler.toml` need a Security pass.

Confirm migrations with `scripts/db/check-db.mjs`.

Do the steps in this order. The ruleset comes before the tokens.

## 1. Ruleset on master, both repos

Create a ruleset on `master` in `NicoMontoya/TennisWorldAPI` and `NicoMontoya/TennisWorldUI`:

- Require a pull request before merging
- Require the test check named `test`
- Block force pushes
- Block deletion
- Allow no bypass
- Do **not** require a GitHub approval. Every pull request is under the same account.

## 2. Production environment in TennisWorldAPI

Create a GitHub environment named `production` in `NicoMontoya/TennisWorldAPI`. Limit deployment branches to `master`.

Store these as **environment** secrets on that `production` environment, not as repository secrets:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

TennisWorldUI does not store the Cloudflare token.

## 3. Cloudflare token

Create a new token for one account with **Workers Scripts Edit** and **no D1 Edit**. This workflow never runs `wrangler d1`, `wrangler secret`, or a migration.

## 4. Production environment in TennisWorldUI

Create a GitHub environment named `production` in `NicoMontoya/TennisWorldUI`. Limit deployment branches to `master`.

Store one environment secret there:

- `TENNISWORLD_API_RELEASE_TOKEN`

That value is a fine-grained GitHub token for `NicoMontoya/TennisWorldAPI` only, with **Actions: Read and write**. It starts the API release workflow after a UI merge. It is not a Cloudflare token.

## Confirm migrations (read-only, outside CI)

```bash
node scripts/db/check-db.mjs
```

This check only reads. `wrangler d1 migrations apply` is not used here.

`migrations/applied.txt` starts with `0001_last_good.sql` and `0002_invites.sql`. Add a later filename only after the check says `DONE` for that file. A release stops before deploy when a `.sql` file is missing from the list, and the message names that file.

## Rollback

A failed smoke check fails the run.

```bash
cd TennisWorldAPI
./node_modules/.bin/wrangler rollback --name tennisworld-api --yes --message "manual rollback after failed smoke"
```

`wrangler rollback` with no version ID goes to the previous version. It does not undo D1 database changes.
