# Billconcile documentation

Start with the [README](../README.md) for what Billconcile is and a five-minute quick start. Step-by-step guides
are on [billconcile.com/guides](https://billconcile.com/guides/).

## Using it

| Page | What it covers |
|---|---|
| [Revenue assurance](revenue-assurance.md) | `scan` and `assure`: the four layers, confidence levels, pricing of findings, recovery deadlines, corrections, evidence packs, audit trail, the send log, ledger export, several meters, price changes, discounts and credits |
| [Billing integration tests](billing-tests.md) | Scenario files, meter event rules, regression baselines, the GitHub Action, pricing drift, importing plans from Stripe, webhook handler checks, pricing semantics, what is not supported yet |
| [Recorder](recorder.md) | Record what your app sends during its own tests (any language), inject failures, assert what the provider would bill |
| [Provider migration validation](migrations.md) | `migrate map` and `migrate compare`: parallel-run parity before a cutover |
| [Providers](providers.md) | What is read from Stripe, Metronome, Lago, Orb, OpenMeter, Polar and Chargebee, and how far each is verified |
| [Command reference](cli.md) | Every command, its options and the exit codes |
| [Hub](../apps/hub/README.md) | History, dashboard and alerts for uploaded reports; self-hosting ([deploy.md](deploy.md)) |
| [MCP server](../packages/mcp/README.md) | Read-only access to findings for an assistant |

## How it is checked

| Page | What it covers |
|---|---|
| [Verification](verification.md) | Every check behind a claim, what it proves, and how to re-run it |
| [Accuracy benchmark](accuracy.md) | Detection measured on generated billing months with planted faults |
| [Stripe verification](stripe-verification.md) · [Metronome verification](metronome-verification.md) | Provider rules measured in Stripe test mode and the Metronome sandbox |
| [Reference runs](reference-runs.md) · [Reference integrations](reference-integrations.md) | Real open-source billing integrations run through Billconcile |
| [Security scanning](security-scanning.md) · [security/](security/) | Static analysis and dependency checks; HTML rendering rules, key management, backups, account deletion |

## Working on it

[Architecture and development](architecture.md) · [CONTRIBUTING.md](../CONTRIBUTING.md) · [SECURITY.md](../SECURITY.md) · [CHANGELOG.md](../CHANGELOG.md)
