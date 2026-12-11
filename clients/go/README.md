# Billconcile recorder for Go tests

Drives Billconcile's recording server from `go test`:

- a fresh session for every test;
- faults per test;
- billing assertions that fail with Billconcile's explanation;
- a failure when the code under test sent a request that was not a usage request.

It uses only the standard library.

It isn't tagged as a Go module release yet. Until it is, point at a checkout:

```sh
go mod edit -require=github.com/billconcile/Billconcile/clients/go@v0.0.0 \
  -replace=github.com/billconcile/Billconcile/clients/go=../Billconcile/clients/go
```

```go
import billconcile "github.com/billconcile/Billconcile/clients/go"

func TestMain(m *testing.M) {
	// Starts `npx billconcile record` for the run from the scenario file whose meter and plans price what was
	// sent. Under `npx billconcile record -- go test ./...` it uses that server instead.
	os.Exit(billconcile.Main(m, billconcile.ServerOptions{Config: "testdata/billing-tests.yml"}))
}

func TestRetryIsBilledOnce(t *testing.T) {
	s := billconcile.Start(t, billconcile.WithFaults(billconcile.Faults{LoseResponses: []int{1}}))
	sc := stripe.NewClient(key, stripe.WithBackends(backendsFor(s.URL())))  // this test's session
	reportUsage(sc)

	s.AssertBilled(t, billconcile.Expect{
		"customers": billconcile.Expect{"cus_a": billconcile.Expect{"usage": 3}},
		"events":    billconcile.Expect{"duplicate": 1},
	})
	s.AssertSent(t, 2, billconcile.Filter{Customer: "cus_a"})               // like verify(exactly(2), ...)
}
```

| | |
|---|---|
| `Start(t, opts...)` | The test's session, named after the test (so `t.Parallel()` is fine), reset with `WithFaults(...)`. At cleanup, the test fails if it sent a request that is not a usage request, naming the route it likely meant. `AllowUnexpected()` turns that off. |
| `s.URL()`, `s.Header()` | The base URL to give the SDK, or the `X-Billconcile-Session` header for SDKs that take default headers. |
| `s.AssertBilled(t, expect)` | Checks a scenario `expect`. If it doesn't hold, fails with Billconcile's report: what differs, and why. `AssertCheck(t, Check{...})` adds plan, period, credits and meter. |
| `s.AssertSent(t, n, Filter{Customer, Outcome})` | How many usage requests the test sent. A wrong count lists every one. |
| `s.Requests(Filter)` | Every usage request and what happened to it: `Recorded`, `Refused`, `Lost`, `Replayed`, `Failed`, `OutageHit`, `RateLimited` or `TimedOut`. Each comes with its status, customers and the body as sent. |
| `s.Bill(BillQuery{})`, `s.Expect(Check{})` | The same without failing the test. |
| `s.SetClock(t0)` | For tests that fake time. |
| `New(url, token)`, `FromEnv()`, `StartServer(...)` | Without `Main`: pass the server with `WithRecorder(r)`. |

`Main` runs the CLI with `npx --no-install billconcile`; `ServerOptions.Command` or `BILLCONCILE_COMMAND` changes
that. For a server in a container with a control token, use `New(url, token)`.

Details: [docs/recorder.md](https://github.com/billconcile/Billconcile/blob/main/docs/recorder.md). MIT licensed.
