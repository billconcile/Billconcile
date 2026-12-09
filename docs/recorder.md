# Recorder: test what your app actually sends

The recorder stands in for a billing provider while your test suite runs, so billing assertions can live next to the code that produces usage, in any language. In production, the same package writes a send log and a usage ledger that `assure` matches event by event ([Revenue assurance](revenue-assurance.md#getting-the-data-in)).

Hand-written events test your billing rules. Recorded events test your **code**. The recommended setup puts the
billing assertions in your app's own tests, next to the code that produced the usage, in any language.

`billconcile record` starts a local server that stands in for Stripe or Metronome. Run your tests under it, with the
SDK's base URL pointed at it, and give it the file holding your meter and plans:

```bash
npx billconcile record -o recordings/usage.jsonl --config billing-tests.yml -- pytest
```

The command gets `BILLCONCILE_RECORDER_URL` (default `http://127.0.0.1:12111`). Set the SDK's base URL from it:

| SDK | Setting |
|---|---|
| Python | `stripe.api_base = url` · `Metronome(base_url=url)` |
| Ruby | `Stripe.api_base = url` |
| Go | `stripe.GetBackendWithConfig(stripe.APIBackend, &stripe.BackendConfig{URL: stripe.String(url)})` |
| Java | `Stripe.overrideApiBase(url)` |
| PHP | `new \Stripe\StripeClient(['api_key' => $key, 'api_base' => $url])` |

Then a test injects the failure it is about, drives your code, and asks what the provider would bill:

```python
def test_retry_after_a_lost_response_is_billed_once(self):
    post("/__billconcile/reset", {"loseResponses": [2]})        # Stripe accepts request 2; the response is lost
    reporter.record_request("cus_a", "r1", units=1)
    reporter.record_request("cus_a", "r2", units=2)
    result = post("/__billconcile/expect", {"expect": {"customers": {"cus_a": {"usage": 3, "total": "0.15"}}}})
    assert result["passed"], result["report"]
```

A failure appears in your normal test output with Billconcile's explanation:

```
✗ test_retry_after_a_lost_response_is_billed_once (api)
    customers.cus_a.usage: expected 3, got 5 (+2)
    → cus_a's excess of 2 equals one event that repeats an earlier quantity seconds later under a new
      identifier: ... If these are retries, the identifier must stay the same across attempts.
```

| Endpoint | Purpose |
|---|---|
| `POST /__billconcile/reset` | Start a fresh session, as if against a new account. Optional body `{"loseResponses": [n], "failRequests": [n], "timeoutRequests": [n], "rateLimitRequests": [n], "delayRequests": {"n": seconds}, "outages": [{"from": iso, "to": iso}], "preset": "flaky-network"}`, numbered from the session's first usage request. Presets: `lost-response`, `server-error`, `timeout`, `rate-limited`, `late-delivery`, `flaky-network`. |
| `POST /__billconcile/expect` | Body `{"expect": {...}}`, the same shape as a scenario's `expect`; optional `plan`, `period`, `name`. Returns `passed`, `mismatches`, `hints` and a printable `report`. |
| `GET /__billconcile/bill` | What each customer would be billed so far, and why any event was not counted. `?plan=&start=&end=` optional. |
| `PUT /__billconcile/clock` | `{"now": "<ISO>"}`: for tests that fake time, so arrival times match the timestamps your app sends. |

The server listens on 127.0.0.1, where these endpoints need no sign-in. To listen elsewhere (`--host 0.0.0.0` in a
container), choose: `--control-token <token>` (or `BILLCONCILE_RECORDER_TOKEN`), and every `/__billconcile/*` request
must send `Authorization: Bearer <token>` (your command gets the token in `BILLCONCILE_RECORDER_TOKEN`); or
`--allow-remote-control`, which leaves them open to anyone who can reach the port. Without one of the two, `record`
does not start on that interface.

The session's requests are priced exactly as a scenario with `eventsFile` would price them. With no period, the
whole session is one billing period. `--customer-key`, `--value-key` and `--quantity-property` set the payload
fields if your meter uses other names. A file with only a meter and plans is valid; `billconcile stripe import`
writes one.

A lost response closes the connection after recording, which SDKs treat as a network error (the official Python
SDK retries it with the same body, as Stripe's would). Any other request gets a 404 that names it, so nothing is
silently faked. The server binds to 127.0.0.1 only. The command's exit code is your test run's.

**Alternatively, assert in the scenario file.** The recording is also written to the `-o` file, and a scenario can
read it:

```yaml
scenarios:
  - name: every request is billed once
    plan: api
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    eventsFile: recordings/usage.jsonl   # relative to this file; or { path, customerKey, valueKey, quantityProperty }
    expect:
      customers: { cus_a: { usage: 6 } }
      events: { duplicate: 1 }
```

This keeps the expectation away from the test that produced the traffic, so the two must be kept in sync by hand.
Node apps can also record in-process: give `createRecorder({ file, loseResponses })`'s `fetch` from
`@billconcile/recorder` to the Stripe or Metronome SDK.

Examples with three bugs each catches: [examples/recorder-demo-python](../examples/recorder-demo-python/README.md)
(assertions in the app's own tests) and [examples/recorder-demo](../examples/recorder-demo/README.md) (Node, scenario
file).
