# @billconcile/recorder

Records the usage requests your app sends to its billing provider, simulates the provider's ingest rules for tests, and writes a production send log (createUsageLedger).

This is a library inside [Billconcile](https://www.npmjs.com/package/billconcile). Most people want the CLI:

```
npx billconcile scan
```

## What the usage ledger guarantees

`createUsageLedger` appends one JSON line per billable event. What "written" means depends on what you ask for:

| | `record()` resolves when | Survives the process dying | Survives power loss or a kernel crash |
|---|---|---|---|
| default | the operating system has accepted the whole line | yes | not for the last seconds of lines |
| `durable: true` | the line is forced to the disk (fsync), and a new file's directory entry too | yes | yes |
| `await ledger.sync()` | (on demand) everything written so far is forced to the disk | yes | yes, up to that call |

`durable` costs one disk flush per event, one after another: milliseconds each. Use it when losing the last seconds
of usage records to a power cut matters more than that; otherwise call `sync()` at checkpoints and before exit.

- A write that fails (disk full, no permission) rejects `record()`: do not send that event as if it were recorded.
- `flush()` waits for every `record()` so far and rejects with `UsageLedgerWriteError` if any failed since the last
  flush, even when nobody awaited those `record()` calls. Each failure is reported once. One failed write does not
  stop the ledger: later records are still written.
- After a crash the file is whole lines, except that the last one may be cut short. `billconcile assure` and
  `billconcile ledger check` stop on a line that is not JSON and name it; they never skip it. Delete the cut line
  (`record()` had not resolved, so the event was not sent) and run again.
- Lines are written one at a time, in the order `record()` was called. Several processes may append to one file.

## The recording server beyond this machine

`startRecordingServer` (and `billconcile record`) listen on 127.0.0.1, where the control endpoints
(`/__billconcile/reset`, `clock`, `bill`, `expect`, `health`) need no sign-in. On any other interface it refuses to
start (`RecorderExposureError`) unless you set `controlToken` (control requests must then send
`Authorization: Bearer <token>`) or `allowRemoteControl: true` (open to whoever can reach the port). Usage requests
need no token either way.

MIT licensed.
