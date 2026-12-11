# Recorder: test what your app actually sends

The recorder stands in for a billing provider while your test suite runs, so billing assertions can live next to the code that produces usage, in any language. In production, the same package writes a send log and a usage ledger that `assure` matches event by event ([Revenue assurance](revenue-assurance.md#getting-the-data-in)).

Hand-written events test your billing rules. Recorded events test your **code**. The recommended setup puts the
billing assertions in your app's own tests, next to the code that produced the usage, in any language.

`billconcile record` starts a local server that stands in for your billing provider. Run your tests under it, with
the SDK's base URL pointed at it, and give it the file holding your meter and plans:

```bash
npx billconcile record --config billing-tests.yml -- pytest
```

The requests are written to `recordings/usage.jsonl` (`-o` names another file). The command gets
`BILLCONCILE_RECORDER_URL` (default `http://127.0.0.1:12111`). Set the SDK's base URL from it:

| SDK | Setting |
|---|---|
| Node | `new Stripe(key, { host: '127.0.0.1', port: 12111, protocol: 'http' })` · `new Metronome({ baseURL: url })` |
| Python | `stripe.api_base = url` · `Metronome(base_url=url)` |
| Ruby | `Stripe.api_base = url` |
| Go | `stripe.GetBackendWithConfig(stripe.APIBackend, &stripe.BackendConfig{URL: stripe.String(url)})` |
| Java | `Stripe.overrideApiBase(url)` |
| PHP | `new \Stripe\StripeClient(['api_key' => $key, 'api_base' => $url])` |

It records these requests, and tells the providers apart by path and body:

| Provider | Request | `meter.profile` |
|---|---|---|
| Stripe | `POST /v1/billing/meter_events`, `POST /v1/billing/meter_event_adjustments` | `stripe` |
| Metronome | `POST /v1/ingest` (a bare array) | `metronome` |
| Orb | `POST /v1/ingest` (`{ "events": [...] }`) | `orb` |
| Lago | `POST /api/v1/events`, `POST /api/v1/events/batch` | `lago` |
| OpenMeter | `POST /api/v1/events` (CloudEvents) | `openmeter` |
| Polar | `POST /v1/events/ingest` | `polar` |

Stripe's v2 API (the meter event stream) is not simulated: the recorder answers it 404. Stripe checks v2 events after
it has answered, so there is no reply to stand in for; test that path against Stripe's test mode, and in production
log it with the send log, which does record v2 requests.

The recording decides whose rules judge it. A file with no `meter.profile` is judged by the provider the requests
were sent to; a `meter.profile` that names another provider is an error, not a silent choice. Set `meter.profile`
anyway in every file that is not for Stripe: `run` on hand-written events has no recording to go by and uses Stripe's
rules when the profile is missing.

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
| `POST /__billconcile/reset` | Start a fresh session, as if against a new account. Optional body `{"loseResponses": [n], "failRequests": [n], "timeoutRequests": [n], "rateLimitRequests": [n], "delayRequests": {"n": seconds}, "outages": [{"from": iso, "to": iso}], "preset": "flaky-network", "session": "name"}`, numbered from the session's first usage request. Presets: `lost-response`, `server-error`, `timeout`, `rate-limited`, `late-delivery`, `flaky-network`. Answers `{"ok": true, "session": "<label>"}`. |
| `POST /__billconcile/expect` | Body `{"expect": {...}}`, the same shape as a scenario's `expect`; optional `plan`, `period`, `name`, `credits`, `meter` (as in a scenario) and `eventName` (which meter). Returns `passed`, `mismatches`, `hints` and a printable `report`. |
| `GET /__billconcile/bill` | What each customer would be billed so far, and why any event was not counted. `?plan=&start=&end=&eventName=` optional. |
| `PUT /__billconcile/clock` | `{"now": "<ISO>"}`: for tests that fake time, so arrival times match the timestamps your app sends. |
| `GET /__billconcile/requests` | Every usage request of the session and what happened to it: `recorded`, `refused`, `lost`, `replayed`, `failed`, `outage`, `rate_limited` or `timeout`, with its status, arrival time, customers and the body as sent. `?customer=&outcome=&limit=` optional. |
| `GET /__billconcile/requests/unmatched` | Requests of the session that were not usage requests, each with the usage request it most likely meant (`"hint": "POST /v1/billing/meter_events"`). `?all=1` for every session. |
| `GET /__billconcile/health` | `{"ok": true, "requests": n, "recorded": n, "session": "<label>"}`. |

The server listens on 127.0.0.1, where these endpoints need no sign-in. To listen elsewhere (`--host 0.0.0.0` in a
container), choose: `--control-token <token>` (or `BILLCONCILE_RECORDER_TOKEN`), and every `/__billconcile/*` request
must send `Authorization: Bearer <token>` (your command gets the token in `BILLCONCILE_RECORDER_TOKEN`); or
`--allow-remote-control`, which leaves them open to anyone who can reach the port. Without one of the two, `record`
does not start on that interface.

The session's requests are priced exactly as a scenario with `eventsFile` would price them. With no period, the
whole session is one billing period. `--customer-key`, `--value-key` and `--quantity-property` set the payload
fields if your meter uses other names. A file with only a meter and plans is valid; `billconcile stripe import`
writes one.

## What the recorder answers

A request the provider would refuse gets the provider's refusal, so your error handling runs in the test too. The
reply and the bill come from the same rules, so they agree: an event the recorder refused is an event `/bill` does not
count, with the reason. Every request that reached the recorder is in the file, refused ones too, with the `status` it
was answered. A request whose body could not be read as events at all (a Metronome body wrapped in an object, text
that is not JSON) also carries `"unreadable"` with the reason: `/bill` and a scenario that reads the file list it as
one event that was not counted, under the customer `(unreadable request)`.

| Provider | Refused | Accepted, though never billed | Evidence |
|---|---|---|---|
| Stripe | 400: an identifier Stripe already holds, a timestamp over 35 days old or over 5 minutes ahead, a timestamp that is not whole unix seconds (an ISO-8601 string, milliseconds, a fraction), an identifier over 100 characters. With `--config`, also an event name that is none of the file's meters, and a missing or non-numeric value | Without `--config`: any event name and value | Measured in test mode ([stripe-verification.md](stripe-verification.md)); that the timestamp must be whole unix seconds is from Stripe's API reference, not measured |
| Metronome | 400 for the whole request: one event over 34 days old or over 24 hours ahead, or a `transaction_id` over 128 characters. Also a missing `transaction_id` and a body that is not a bare array | A repeated `transaction_id` (200, dropped), an unknown customer or event type | Limits and the accepted repeat measured in a sandbox ([metronome-verification.md](metronome-verification.md)); the missing ID and the body shape from Metronome's API reference, not measured |
| Lago | 422 for the whole request: a `transaction_id` the subscription already has, a timestamp that is not unix seconds | An unknown subscription or metric, a non-numeric value | Measured on Lago v1.57.0 ([open-source-verification.md](open-source-verification.md)) |
| Orb | 400 listing each failing event: a timestamp over 5 minutes ahead, a missing `idempotency_key` | A repeated `idempotency_key` (200, counted once) | Orb's documentation only; nothing measured |
| OpenMeter | Nothing: always 204 | Duplicates and malformed events (dropped afterwards) | OpenMeter's source; not run |
| Polar | 422 for the whole request: a timestamp over 5 seconds ahead or without a time zone | A repeated `external_id` (200, counted as a duplicate) | Polar's source; not run |

`billconcile providers <name>` prints the same, with what is not simulated.

### What a passing test does not prove

The recorder is a model of the provider, not the provider. A green test says your code sends what the model bills
as you expect. It does not say:

- **That the real provider answers the same.** Only the rows marked measured were run against the provider, and only
  for the cases listed in the verification documents. Orb, OpenMeter and Polar replies were never compared with a real
  account.
- **That your customers, meters and prices exist.** The recorder does not know your customers: Stripe's 404 for an
  unknown customer, and its 400 for a payload without the customer key, are not simulated. Without `--config` it does
  not know your meters either.
- **That the exact error text matches.** Stripe's "An event already exists with identifier …" and "must be at most
  100 characters" are as measured; other messages are Billconcile's wording. Match on status and `error.type`.
- **That Stripe's v2 stream, authentication, API versions, or rate limits behave as in production.** None is
  simulated (rate limits only as the faults you inject).
- **That usage reached the provider in production.** That is what `assure` measures, from your ledger, your send log
  and the provider's own count.

Run `billconcile stripe probe` (test mode) to compare the Stripe rules with your own account, and keep one test
against the provider's sandbox for anything in this list your billing depends on.

## Retries, lost responses and Idempotency-Key

A lost response closes the connection after recording, which SDKs treat as a network error. What the retry gets
depends on how it is sent, as at Stripe:

- **An official Stripe SDK** retries a network error with the same `Idempotency-Key` header. The recorder answers a
  repeated key and body with the first answer again (header `Idempotent-Replayed: true`) and ingests nothing twice,
  even when the event has no `identifier`. The same key with another body gets a 400 `idempotency_error`. A refused
  request (a 400) saves no answer, so a retry under its key is judged again. This follows Stripe's documentation of
  idempotent requests; it was not measured for meter events.
- **Your own retry, without that header**, reaches the meter again: with the same `identifier`, Stripe answers 400
  "An event already exists with identifier …". The usage was counted the first time, so treat that 400 after an
  unanswered attempt as delivered, not as an error. Without an identifier the event is counted twice.

Metronome accepts the repeat (200) and drops it. Lago refuses it (422) together with everything else in that request,
so a batch that is retried whole is refused whole, and a batch that mixes a repeat with new events loses the new ones
until they are sent again without it.

## Sessions and tests that run in parallel

A session is one test against a fresh account: its own identifiers, fault numbering, lines and, if you set one,
clock. `reset` starts a new one. Every line in the file carries its session's label (`"session": "1"`, `"2"`, … in
order, or the name you gave).

Tests that run at the same time must not share a session, or they would share fault numbers and identifiers. Each
names its own, either in the base URL or in a header, and uses the same name on control requests:

```python
url = os.environ["BILLCONCILE_RECORDER_URL"] + "/session/checkout-retry"   # the SDK's base URL for this test
post(url + "/__billconcile/reset", {"loseResponses": [2]})
...
result = post(url + "/__billconcile/expect", {"expect": {...}})
```

`X-Billconcile-Session: checkout-retry` does the same for SDKs that take default headers; control requests also
accept `?session=` or `"session"` in the body. A name that is reset again gets a new label (`checkout-retry#2`), so
two runs never merge in the file.

## Requests that are not usage

Any other request (creating a customer, reading an invoice) gets a 404 that names it, so nothing is silently faked.
When it is a few characters from a usage request, or one sent with the wrong method, the 404 names the one it most
likely meant: `Did you mean POST /v1/billing/meter_events?`. `GET /__billconcile/requests/unmatched` lists them.

Like an unmatched request in a mock server, they fail the run: `record` exits 1 when the command succeeded, and lists
them. A usage request sent to the wrong path is otherwise easy to miss, since an app that logs and swallows the error
passes its own tests. `--allow-unexpected` accepts them. If your suite already runs a mock of the rest of the provider's API (for Stripe, [stripe-mock](https://github.com/stripe/stripe-mock)), `--forward http://127.0.0.1:<port>` passes those
requests to it and returns its answer; usage requests are still recorded and answered here. Only an address on this
machine is accepted. The recorder never sends anything to a billing provider.

## Several meters

One file can hold several meters (Stripe meters, Metronome event types): `meter.eventName` is the main one, and
`dimension: { key: event_name, plans: { <event name>: <plan> } }` lists the others with the plan that prices each.

```yaml
meter: { eventName: api_calls, profile: stripe }
dimension: { key: event_name, plans: { tokens: per_token } }
plans:
  per_call:  { currency: usd, usage: { type: per_unit, unitPrice: "0.10" } }
  per_token: { currency: usd, usage: { type: per_unit, unitPrice: "0.001" } }
```

`/bill` prices the main meter and returns the others under `meters`; `/expect` checks one meter, the main one unless
`"eventName"` says otherwise. An event for another of the file's meters is left out of a check; an event for no meter
at all is still reported (and, for Stripe, refused when it arrives).

## Asserting in the scenario file instead

The recording is also a file, and a scenario can read it:

```yaml
scenarios:
  - name: every request is billed once
    plan: api
    period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }
    eventsFile: recordings/usage.jsonl   # relative to this file
    expect:
      customers: { cus_a: { usage: 6 } }
      events: { duplicate: 1 }
```

`eventsFile` also takes `{ path, session, provider, customerKey, valueKey, quantityProperty }`. A file that holds
several sessions must say which one (`session: "2"` or the name): sessions are separate accounts, and reading them as
one would report duplicates that never happened. This keeps the expectation away from the test that produced the
traffic, so the two must be kept in sync by hand.

## What was sent

`GET /__billconcile/requests` lists every usage request of the session and what happened to it, for debugging a test
and for checks the bill does not cover: `recorded`, `refused` (the provider answered 4xx), `lost` (accepted, the
response dropped), `replayed` (a repeated Idempotency-Key), or a fault that kept it from the provider (`failed`,
`outage`, `rate_limited`, `timeout`). Each entry has the request's number in the session (the number faults use),
the status the app got, when it arrived, the customers its events are for, and the body as sent.
`?customer=cus_a&outcome=refused&limit=5` filters it. In process, `recorder.journal({ customer, outcome, limit })`.

## In your test framework

Like a mock server's test extension, these give each test a fresh session, faults per test, and assertions that fail
with Billconcile's explanation.

**pytest.** The `billconcile-recorder` package ([clients/python](../clients/python/README.md); standard library only;
not on PyPI yet, so `pip install ./clients/python` from a checkout). The plugin starts a recording server for the run, on a free port, from the scenario file in your
pytest ini, or uses the one the run is under (`npx billconcile record -- pytest`):

```ini
[pytest]
billconcile_config = billing-tests.yml
```

```python
import pytest

def test_billed_once(billconcile):
    reporter = UsageReporter(api_base=billconcile.url)   # this test's session; or stripe.api_base = billconcile.url
    reporter.record_request("cus_a", "r1", units=3)
    billconcile.assert_billed({"customers": {"cus_a": {"usage": 3, "total": "0.15"}}})

@pytest.mark.billconcile(lose_responses=[2])              # the faults this test is about
def test_retry_after_a_lost_response(billconcile):
    ...
    assert [r["outcome"] for r in billconcile.requests()] == ["recorded", "lost", "refused"]
```

`billconcile.assert_sent(1, customer="cus_a")` checks how many usage requests the test sent (optionally with an
`outcome`), like a mock server's `verify(exactly(1), ...)`; when the count is wrong it lists every request the test
sent. Sessions are named after the test, so tests can run in parallel (pytest-xdist). A test whose code sent a request that
is not a usage request fails, naming it and the route it likely meant; `@pytest.mark.billconcile(allow_unexpected=True)`
allows it. `billconcile.headers` names the session in a header, for SDKs that take default headers. The plugin runs
the CLI with `npx --no-install billconcile`; `billconcile_command` changes that.

**Go.** The `github.com/billconcile/Billconcile/clients/go` package ([clients/go](../clients/go/README.md); standard
library only; not tagged yet, so use a `replace` to a checkout). `Main` starts a recording server for the run from the
scenario file, or uses the one the run is under (`npx billconcile record -- go test ./...`):

```go
func TestMain(m *testing.M) {
	os.Exit(billconcile.Main(m, billconcile.ServerOptions{Config: "testdata/billing-tests.yml"}))
}

func TestRetryAfterALostResponse(t *testing.T) {
	s := billconcile.Start(t, billconcile.WithFaults(billconcile.Faults{LoseResponses: []int{1}}))
	reportUsage(s.URL(), "cus_a", "r1", 3)                     // this test's session
	s.AssertBilled(t, billconcile.Expect{"customers": billconcile.Expect{"cus_a": billconcile.Expect{"usage": 3}}})
	s.AssertSent(t, 2, billconcile.Filter{Customer: "cus_a"})
}
```

Sessions are named after the test, so `t.Parallel()` is fine. A test whose code sent a request that is not a usage
request fails at cleanup, naming the route it likely meant; `billconcile.AllowUnexpected()` allows it.

**Node (Vitest, Jest, Mocha, node:test).** In process, no server. Pass your framework's `beforeEach`:

```ts
import { beforeEach } from 'vitest';
import { useRecorder } from '@billconcile/recorder';

const billing = useRecorder({ file: 'recordings/usage.jsonl', config: 'billing-tests.yml' }, { beforeEach });

it('bills a retried request once', async () => {
  billing.reset({ loseResponses: [2] });
  const stripe = new Stripe(key, { httpClient: Stripe.createFetchHttpClient(billing.fetch) });
  await reportUsage(stripe);
  billing.assertBilled({ customers: { cus_a: { usage: 3 } } });   // throws BillingAssertionError with the report
  billing.assertSent(3, { customer: 'cus_a' });                    // how many usage requests were sent for cus_a
});
```

A request that is not a usage request makes the SDK call reject, naming the route it likely meant (or pass
`fallback` to answer it).

Underneath, `createRecorder` is the same without the hooks: give its `fetch` to the SDK and assert in the same test:

```js
import { createRecorder } from '@billconcile/recorder';
import { loadTestFile } from '@billconcile/core';

const recorder = createRecorder({ file: 'recordings/usage.jsonl', billing: { file: loadTestFile('billing-tests.yml') } });
const stripe = new Stripe(key, { httpClient: Stripe.createFetchHttpClient(recorder.fetch) });

recorder.reset({ loseResponses: [2] });
await reportUsage(stripe);
const result = recorder.expect({ customers: { cus_a: { usage: 3 } } });
assert.ok(result.passed, result.report);
```

`recorder.bill()` returns what each customer would be billed; `reset(faults, session)`, `bill(options, session)` and
`expect(expectation, options, session)` take a session name for parallel tests, and requests name theirs with the
`X-Billconcile-Session` header.

**Any other language.** The endpoints are the whole interface: reset in your test setup, assert on `passed` from
`/__billconcile/expect` and print `report`, and check `/__billconcile/requests/unmatched` in teardown.

## In a container

For suites that should not need Node, the recording server runs as a container. Build it from the repository root:

```bash
docker build -f packages/recorder/Dockerfile -t billconcile-recorder .
docker run --rm -p 127.0.0.1:12111:12111 -e BILLCONCILE_RECORDER_TOKEN=<16 or more characters> \
  -v "$PWD/billing-tests.yml:/config/billing-tests.yml:ro" -v "$PWD/recordings:/recordings" billconcile-recorder
```

Inside the container it listens on 0.0.0.0, so the control endpoints need the token (`Authorization: Bearer
<token>`); without one it does not start, unless you pass `--allow-remote-control` for a network that is itself
private. Arguments after the image name go to `billconcile record` (`--faults flaky-network`). The scenario file is
read from `/config/billing-tests.yml` when mounted (`BILLCONCILE_CONFIG` changes the path); the recording goes to
`/recordings/usage.jsonl`, which must be writable by the image's user (uid 1000). The health check calls
`/__billconcile/health` with the token (with Podman, build with `--format docker`, or the health check is dropped).
`scripts/verify.sh recorder-image` builds the image and checks all of this. The pytest plugin uses it with
`BILLCONCILE_RECORDER_URL` and
`BILLCONCILE_RECORDER_TOKEN` set.

With [Testcontainers](https://testcontainers.com/) in Python, override the plugin's server fixture in `conftest.py`
(checked with testcontainers 4.15):

```python
import os, secrets
import pytest
from billconcile_recorder import Recorder
from testcontainers.core.container import DockerContainer
from testcontainers.core.wait_strategies import HttpWaitStrategy

@pytest.fixture(scope="session")
def billconcile_recorder():
    token = secrets.token_hex(16)
    container = (
        DockerContainer("billconcile-recorder")
        .with_env("BILLCONCILE_RECORDER_TOKEN", token)
        .with_volume_mapping(os.path.abspath("billing-tests.yml"), "/config/billing-tests.yml", "ro")
        .with_exposed_ports(12111)
        .waiting_for(HttpWaitStrategy(12111, "/__billconcile/health").with_header("Authorization", f"Bearer {token}"))
    )
    with container:
        yield Recorder(f"http://{container.get_container_host_ip()}:{container.get_exposed_port(12111)}", token)
```

In other languages, Testcontainers' generic container does the same: expose 12111, set the token, mount the scenario
file, and wait for `/__billconcile/health` with the `Authorization` header.

## Which tool for which question

| Question | Use | What it reads | What it cannot tell you |
|---|---|---|---|
| Are my billing rules and prices what I think they are? | A scenario with hand-written `events` (`billconcile run`) | The events you wrote | Whether your code sends those events |
| Does my code send the right usage, and survive retries, outages and lost responses? | The recorder (`billconcile record`, or `createRecorder`) | What your app really sent in its tests | Whether the real provider agrees with the model, and what happens in production |
| Did production usage reach the provider and the invoice? | `billconcile assure` with the usage ledger, the send log and the provider's own count | Production records and read-only provider data | Why your code sent what it sent |

Scenarios and recordings are judged by one engine, so a rule learned from one holds in the other. Hand-written
scenarios stay the right place for pricing rules and for provider behaviour your tests cannot produce on demand (a
late event at a period boundary, a price change mid-period).

Examples with three bugs each catches: [examples/recorder-demo-python](../examples/recorder-demo-python/README.md)
(assertions in the app's own tests) and [examples/recorder-demo](../examples/recorder-demo/README.md) (Node, scenario
file). With the official Stripe SDK: [examples/stripe-guide](../examples/stripe-guide/README.md) runs Stripe's
pay-as-you-go guide against the recorder, with every other call of the guide forwarded to stripe-mock.
