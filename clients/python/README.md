# billconcile-recorder

Billing assertions in your Python tests. A client and pytest plugin for the
[Billconcile](https://billconcile.com/) recording server, which stands in for Stripe, Metronome, Lago, Orb, OpenMeter
or Polar while your tests run, answers as the provider does, and tells you what the provider would bill. Standard
library only; MIT licensed. Not on PyPI yet: `pip install ./clients/python` from a checkout of the repository.

```ini
# pytest.ini: the plugin starts a recording server for the run (needs Node: npx billconcile)
[pytest]
billconcile_config = billing-tests.yml
```

```python
import pytest

def test_billed_once(billconcile):
    stripe.api_base = billconcile.url                  # this test's own session, as if a fresh Stripe account
    report_usage("cus_a", units=3)
    billconcile.assert_billed({"customers": {"cus_a": {"usage": 3, "total": "0.15"}}})

@pytest.mark.billconcile(lose_responses=[2])           # Stripe takes request 2, but its response is lost
def test_retry_is_billed_once(billconcile):
    stripe.api_base = billconcile.url
    report_usage("cus_a", units=3)
    billconcile.assert_billed({"customers": {"cus_a": {"usage": 3}}, "events": {"duplicate": 1}})
```

A failing assertion shows Billconcile's explanation in the pytest output:

```
E   customers.cus_a.usage: expected 3, got 5 (+2)
E   → cus_a's excess of 2 equals one event that repeats an earlier quantity seconds later under a new identifier ...
```

- **Fixtures.** `billconcile` is the test's session: `url` (the SDK's base URL), `headers` (for SDKs with default
  headers), `assert_billed(expect)`, `assert_sent(count, customer=, outcome=)` (how many usage requests were sent;
  the failure lists them), `expect(expect)`, `bill()`, `requests(customer=, outcome=, limit=)`,
  `unmatched()`, `reset(**faults)` and `set_clock(iso)`. `billconcile_recorder` is the server for the run.
- **Faults.** `@pytest.mark.billconcile(...)` takes `lose_responses`, `fail_requests`, `timeout_requests`,
  `rate_limit_requests` (request numbers, 1 = the test's first usage request), `delay_requests={3: 3600}`,
  `outages=[{"from": iso, "to": iso}]` and `preset="flaky-network"`.
- **Requests that are not usage requests** fail the test, naming the route they likely meant. Allow them with
  `@pytest.mark.billconcile(allow_unexpected=True)`.
- **The server.** Under `npx billconcile record --config billing-tests.yml -- pytest`, the plugin uses that server
  (`BILLCONCILE_RECORDER_URL`, and `BILLCONCILE_RECORDER_TOKEN` if set). Otherwise it starts one from
  `billconcile_config` (or `--billconcile-config`), with `billconcile_command` (default `npx --no-install
  billconcile`). To use a container instead, override `billconcile_recorder`: see
  [In a container](https://github.com/billconcile/Billconcile/blob/main/docs/recorder.md#in-a-container).
- **Without pytest.** `Recorder.from_env().session("name")` gives the same methods.

Sessions are named after each test, so tests can run in parallel with pytest-xdist.
