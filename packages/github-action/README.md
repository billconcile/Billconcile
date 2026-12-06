# Billconcile GitHub Action

Runs your Billconcile billing scenarios on every push and pull request. It fails the check when a scenario fails, or when an invoice total moves away from your committed baseline. On pull requests it posts a single comment and keeps it updated:

> ### ❌ Billconcile — billing-tests.yml
> 16 passed · 2 invoices changed (largest +14.17%)
>
> | | Scenario | Customer | Field | Before | After | Change |
> |---|---|---|---|---|---|---|
> | ❌ | usage crosses a graduated tier boundary | cus_a | total | 127.00 | 145.00 | +18.00 (+14.17%) |
> | ❌ | customer exceeds free allowance | cus_a | total | 44.00 | 47.00 | +3.00 (+6.82%) |

Everything runs inside the job. Nothing is sent anywhere except the PR comment, which goes to GitHub's own API.

## Usage

```yaml
name: Billing tests
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  pull-requests: write   # only needed for the PR comment

jobs:
  billing:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: billconcile/action@v1
        with:
          config: billing-tests.yml
          baseline: billing-baseline.json   # optional
```

Create the baseline locally and commit it:

```bash
npx billconcile run billing-tests.yml --baseline billing-baseline.json --update-baseline
```

When a PR changes pricing on purpose, run the same command in the PR branch and commit the updated baseline. The diff to the baseline file then shows reviewers exactly which invoices changed.

## Inputs

| Input | Default | Description |
|---|---|---|
| `config` | `billing-tests.yml` | Scenario file |
| `baseline` | — | Baseline JSON. If set, changes beyond `tolerance` fail the check |
| `tolerance` | `0` | Allowed percent change vs the baseline. A change away from zero always fails |
| `comment` | `true` | Comment on PRs. A comment is created only when something failed or changed; an existing one is always updated |
| `junit-path` | `billconcile-results.xml` | Where to write the JUnit report (empty to skip) |
| `working-directory` | `.` | Base directory for the paths above |
| `github-token` | `${{ github.token }}` | Token for the PR comment |

## Outputs

`passed`, `failed`, `errored`, `regressions`, `invoices-changed`, `largest-change` (e.g. `+14.17%`), `junit-path`.

## Behavior notes

- Failures and invoice changes appear as annotations, plus a report in the job summary.
- **Fork PRs:** GitHub gives fork PRs a read-only token, so the comment cannot be posted. The action logs a warning and the check result still reflects only your billing tests.
- One comment per config file, so you can run several configs in a single PR.

## Development

`dist/index.cjs` is an esbuild bundle of `src/` plus `@billconcile/core`, and it is committed because GitHub runs actions without installing dependencies. Rebuild with `npm run build` from the repo root. CI fails if the committed bundle is stale.

**Publishing:** GitHub Marketplace requires `action.yml` at the root of a dedicated public repository. The release step copies `action.yml`, `dist/` and this README into `billconcile/action` and tags `v1`. That step isn't automated yet. Until it is, this action can be used from the monorepo as `uses: <owner>/<repo>/packages/github-action@<ref>`.
