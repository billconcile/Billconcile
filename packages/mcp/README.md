# @billconcile/mcp

A read-only [MCP](https://modelcontextprotocol.io) server for Billconcile findings. An assistant (Claude, an IDE, an
internal agent) can list billing findings, read revenue at risk and have a finding explained, from a report file or
from the Billconcile hub.

It narrates what Billconcile computed. Every amount and confidence comes from Billconcile, and every answer says so:
a potential or investigate finding is never presented as a confirmed loss, and the assistant is told not to
recompute amounts. No tool changes anything: the server sends the hub GET requests only, and never uploads,
changes a status or approves.

## Run it

From a report file (`billconcile assure -o report.json`):

```sh
npx @billconcile/mcp --report report.json
```

From the hub (the token's project):

```sh
BILLCONCILE_HUB_URL=https://hub.example.com BILLCONCILE_HUB_TOKEN=bck_... npx @billconcile/mcp --hub
```

In a client's MCP configuration:

```json
{ "mcpServers": { "billconcile": { "command": "npx", "args": ["-y", "@billconcile/mcp", "--report", "/path/to/report.json"] } } }
```

Use a **read-only** token (Settings → API access → API tokens, Access: Read only): the hub then refuses any upload made with it.
The hub address must use https (plain http only for localhost). The token is sent as a bearer header and never
printed, in errors included.

Each request to the hub has 30 seconds to answer completely, and an answer larger than 64 MiB is refused instead of
read into memory. Change either with `BILLCONCILE_HUB_TIMEOUT_MS` and `BILLCONCILE_HUB_MAX_RESPONSE_BYTES` (whole
numbers). A hub that stalls ends the tool call with an error that says so; nothing is retried.

## Tools

| Tool | What it returns |
|---|---|
| `findings_summary` | Findings open and by confidence, and Billconcile's revenue at risk (confirmed and potential apart) |
| `list_findings` | ID, title, customer, confidence, amount as Billconcile priced it, status; filters by confidence, status, customer, category |
| `explain_finding` | The finding in plain words, written by Billconcile (`explainFinding` in `@billconcile/core`): what happened, how sure, the money, the evidence, what to do next |
| `get_finding` | The finding as recorded: expected and actual, how the amount was worked out, evidence, recovery advice |

All four are marked read-only (`readOnlyHint`).
