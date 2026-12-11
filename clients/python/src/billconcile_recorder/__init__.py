"""Client for the Billconcile recording server (`billconcile record`), standard library only.

    from billconcile_recorder import Recorder

    session = Recorder.from_env().session("test_retry")      # BILLCONCILE_RECORDER_URL (and _TOKEN)
    session.reset(lose_responses=[2])                          # a fresh account, with the faults this test is about
    stripe.api_base = session.url                              # the SDK talks to this test's session
    ...                                                        # drive your code
    session.assert_billed({"customers": {"cus_a": {"usage": 3}}})   # fails with Billconcile's explanation

With pytest, the plugin gives each test such a session as the `billconcile` fixture (see pytest_plugin.py).
"""
from .client import BillingAssertionError, Recorder, RecorderError, Session

__all__ = ["BillingAssertionError", "Recorder", "RecorderError", "Session"]
__version__ = "0.2.0"
