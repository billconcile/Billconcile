# Command reference

Every `billconcile` command and its main options. `billconcile <command> --help` lists them all. Guides per task: [revenue assurance](revenue-assurance.md), [billing tests](billing-tests.md), [migrations](migrations.md).

## Commands

| Command | Purpose |
|---|---|
| `billconcile init [--provider name] [--force]` | Set up `billconcile.yml` for revenue assurance with any of the eight providers (asks a few questions in a terminal) |
| `billconcile init --tests` or `billconcile init <file>` | Write a starter scenario file |
| `billconcile run [file] [-f text\|json\|junit] [-o path] [--only name...] [-v]` | Run scenarios. With `-o`, a text summary still goes to stdout. |
| `billconcile run ... -b baseline.json [-u] [-t percent]` | Compare against a saved baseline (see below) |
| `billconcile run ... -f markdown` | Markdown report (the same one the GitHub Action posts) |
| `billconcile simulate [file] -p <plan> -u <usage> [-c credits] [--json]` | Show a plan's invoice for a given usage quantity, line by line |
| `billconcile scan [--days n] [--allow-live-read]` | No config: read Stripe (GET only), the past year by default, and find usage the meters counted but finalized invoices did not bill, and meters that went silent |
| `billconcile scan --upload` | The same, and send the findings to the hub (one report per currency; never the key) |
| `billconcile assure ... [--customer <ids...>] [--summary] [--limit n]` | What the terminal shows: only some customers' findings, totals and causes only, or how many findings per cause (default 20, `0` for all). Files, the upload and the exit code always cover every customer. When findings are open, the report ends with the next flags worth running (`Next:`) |
| `billconcile drafts [--test-clock id]` | Stripe's draft invoices and the time left before Stripe finalizes each, from Stripe's own schedule (GET only) |
| `billconcile assure --ledger <file> -c <file> --start <iso> --end <iso> [--recording] [--provider-usage \| --usage-from <provider>] [--invoices \| --invoices-from <provider>] [--previous] [-o]` | Revenue assurance: reconcile ledger, sent usage, provider totals and invoices (see below). `--usage-from`/`--invoices-from` take stripe, metronome, lago, orb, openmeter, polar or chargebee |
| `billconcile ledger export --table <name> [--dialect postgres\|bigquery\|snowflake] [--totals] [--customers-from report.json]` | Run the `ledger sql` query read-only and save the usage as CSV: Postgres in a read-only transaction, BigQuery after a dry run that refuses anything but one SELECT, Snowflake one statement. Credentials from the environment only. `--totals` sums per customer in the database, so the rows never leave it; `--customers-from` exports only the rows of the customers with an open finding |
| `billconcile ledger provider-sql --provider stripe\|metronome\|orb --dialect bigquery\|snowflake\|postgres --meter <id>` | Write the query that reads what the provider counted per customer from the provider's own warehouse export (Stripe Data Pipeline, Metronome or Orb data export), for `--provider-usage`. From the providers' documentation, not run against a real export. Prints the query; runs nothing |
| `billconcile migrate map --from stripe --to metronome [-o map.csv]` | Pair customers between the two providers for `migrate compare`, through the fields with the most exact one-to-one matches (never ambiguous values, never names unless asked) |
| `billconcile migrate compare --from <provider\|file> --to <provider\|file> --map map.csv [--period 2026-11]` | Switching billing providers: compare both providers' invoices per customer before cutting over, and write a sign-off report (`-f markdown`). Read-only; exit 1 until every customer matches |
| `billconcile customers suggest [ledger] [--from stripe\|metronome] [-o map.csv]` | Find which field on the provider's customers holds your customer IDs and write the map |
| `billconcile drift [--from stripe\|metronome\|lago]` | Check that the provider's prices still charge what the plans say, at every tier boundary. `billconcile stripe drift` is the same command for Stripe |
| `billconcile import --from stripe\|metronome\|lago --plan name=<ref> [--base-price name=price_...]` | Write plans into the config from Stripe prices (creates the file if missing), a Metronome rate card or a Lago plan. `billconcile stripe import` is the same command for Stripe |
| `billconcile explain [id] [-r report.json] [--json]` | One finding of a saved report (`assure -o`) in full: what happened, how sure, the amount and its calculation, the evidence, what to do. The ID can be shortened; without one, lists the findings |

Exit codes: `0` all passed · `1` scenario failed or errored, or a baseline change exceeded the tolerance · `2` invalid config or arguments · `3` internal error.

JUnit output (`-f junit -o results.xml`) works with the GitHub Actions, GitLab, Jenkins and CircleCI test reporters.
