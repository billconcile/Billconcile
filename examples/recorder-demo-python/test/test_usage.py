"""The Python app's own tests, with billing assertions. Run them under the Billconcile recording server, which
stands in for Stripe and prices what the app sends with billing-tests.yml:

    npx billconcile record -o examples/recorder-demo-python/recordings/api-usage.jsonl \
        --config examples/recorder-demo-python/billing-tests.yml -- python3 examples/recorder-demo-python/test/test_usage.py

Each test starts a fresh session (as if against a new Stripe account), injects the failure it is about, drives
the app code, then asks Billconcile what Stripe would bill. Standard library only.
"""
import json
import os
import sys
import unittest
import urllib.request
from datetime import datetime, timezone

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from usage_reporter import UsageReporter  # noqa: E402

RECORDER = os.environ["BILLCONCILE_RECORDER_URL"]
START = datetime(2026, 1, 15, 12, 0, 0, tzinfo=timezone.utc).timestamp()


def billconcile(method, path, body=None):
    """Calls a Billconcile control endpoint. The whole client: no SDK needed, in any language."""
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(f"{RECORDER}{path}", data=data, method=method, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as res:
        return json.load(res)


class BillingTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # These tests fake the clock; tell the recorder, so arrival times line up with the app's timestamps.
        billconcile("PUT", "/__billconcile/clock", {"now": "2026-01-15T12:00:00Z"})

    def start(self, lose_responses=(), fail_requests=()):
        billconcile("POST", "/__billconcile/reset", {"loseResponses": list(lose_responses), "failRequests": list(fail_requests)})
        ticks = iter(range(10_000))
        return UsageReporter(api_key="sk_test_not_a_real_key", api_base=RECORDER, now=lambda: START + next(ticks))

    def assertBilled(self, expect):
        result = billconcile("POST", "/__billconcile/expect", {"name": self.id().split(".")[-1], "expect": expect})
        self.assertTrue(result["passed"], "\n" + result["report"])


class TestUsageBilling(BillingTestCase):
    def test_retry_after_a_lost_response_is_billed_once(self):
        app = self.start(lose_responses=[2])  # Stripe accepts request 2, but the response never arrives
        app.record_request("cus_demo_a", "r1", units=1)
        app.record_request("cus_demo_a", "r2", units=2)
        self.assertBilled({"customers": {"cus_demo_a": {"usage": 3, "total": "0.15"}}, "events": {"duplicate": 1}})

    def test_request_that_failed_with_a_503_is_retried(self):
        app = self.start(fail_requests=[1])
        app.record_request("cus_demo_a", "r3", units=3)
        self.assertBilled({"customers": {"cus_demo_a": {"usage": 3}}, "events": {"counted": 1, "rejected": 0}})

    def test_two_customers_with_the_same_request_id_are_both_billed(self):
        app = self.start()
        app.record_request("cus_demo_a", "r1", units=1)
        app.record_request("cus_demo_b", "r1", units=5)
        self.assertBilled({"customers": {"cus_demo_a": {"usage": 1}, "cus_demo_b": {"usage": 5, "total": "0.25"}}})


if __name__ == "__main__":
    unittest.main()
