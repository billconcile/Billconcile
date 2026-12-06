"""Demo application code in Python: reports API usage to Stripe Billing Meters, retrying on network errors
and 5xx/429. Standard library only, so the demo runs anywhere; with the official SDK the test would set
stripe.api_base to the recording server instead of passing api_base here.
"""
import time
import urllib.error
import urllib.parse
import urllib.request


class UsageReporter:
    def __init__(self, api_key, api_base="https://api.stripe.com", now=time.time, max_attempts=3):
        self.api_key = api_key
        self.api_base = api_base.rstrip("/")
        self.now = now
        self.max_attempts = max_attempts

    def record_request(self, customer_id, request_id, units=1):
        """Report `units` API calls made by `customer_id` while serving request `request_id`."""
        last_error = None
        for _attempt in range(self.max_attempts):
            # Derived from the request, so a retry after a lost response is deduplicated. It includes the
            # customer because Stripe identifiers are unique across the whole account.
            identifier = f"{customer_id}_{request_id}"
            body = urllib.parse.urlencode({
                "event_name": "api_requests",
                "identifier": identifier,
                "timestamp": str(int(self.now())),
                "payload[stripe_customer_id]": customer_id,
                "payload[value]": str(units),
            }).encode()
            req = urllib.request.Request(
                f"{self.api_base}/v1/billing/meter_events",
                data=body,
                method="POST",
                headers={"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/x-www-form-urlencoded"},
            )
            try:
                with urllib.request.urlopen(req, timeout=10):
                    return
            except urllib.error.HTTPError as err:
                last_error = err
                if err.code < 500 and err.code != 429:
                    raise  # not retryable
            except (urllib.error.URLError, ConnectionError) as err:
                last_error = err  # network error (including a lost response): retry
        raise last_error
