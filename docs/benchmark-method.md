# Repeated usage benchmark

Set `SKILLSTATE_UPSTREAM`, `SKILLSTATE_API_KEY`, and `SKILLSTATE_MODEL` explicitly.
Live runs can incur charges. From a source checkout:

```sh
npm run bench -- 5,20,50 --repeats 3 --output results.json
```

The default is 50 steps, three repeats, both workloads, both arms. Fewer than
three repeats are rejected. Each repeat creates a fresh proxy session and
transcript. Arm order alternates to reduce systematic order effects.

- Text: each step supplies a synthetic 48-line TypeScript module and asks for
  notes and a state transition.
- Tools: each step requests two sequential native read_file calls over local
  synthetic modules and a final transition. The growing baseline preserves all
  assistant/result pairs, including earlier steps. The proxy receives the active
  exchange and retains only the current observation and validated state.

A loopback forwarding meter observes every provider HTTP attempt. Totals include
successful generations, correction retries, and transport retries, including
explicit usage on errors. No price table or token estimate is used. Unknown or
malformed input/output usage makes both run totals unavailable; partial attempts
remain in the JSON. This conservative rule also applies to errors that might not
have been billed. Reconcile with the provider separately.

Attempts are registered when dispatched, provider headers are forwarded promptly,
and in-flight work settles before totals are computed. Client cancellation aborts
the metered provider request. Its missing usage remains an invalidating unknown,
even if a later retry succeeds; abandoned requests cannot disappear from totals.

The final table reports input tokens, output tokens, retries, and wall time as
means and sample variances (denominator n-1). Each statistic shows its available
sample count; Valid reports complete runs. Failed steps are never recorded as
zero-token successes. Savings are suppressed if either arm is invalid or paired
logical call/tool counts differ. All attempts and failure reasons are saved with
`--output`; no API key or authorization header is saved. Keep the exact source
revision (and patch when dirty), model, settings, and JSON together.

Retries are extra forwarded attempts beyond logical client calls. Both arms
allow three transport attempts. The proxy also allows two correction retries;
their usage and elapsed time count in the proxy arm. Wall time includes HTTP,
tool execution, correction and backoff time, but excludes server startup and
cleanup. The forwarding meter adds local overhead to both arms.

## Interpretation limits

Equal call counts do not establish equal answer quality. There is no accuracy
score, invoice reconciliation, stochastic confidence interval, or replay of an
actual repository. Fixed local tools do not represent slow networks, shell side
effects, failures, discovery, cancellation, unconstrained agent tool selection,
or facts that become relevant many turns later. State can grow; a schema alone
does not establish constant token use. A model may lose the first tool result
unless it writes the relevant details to state before moving to the next call.

`test/benchmark-repeat.test.ts` uses a local fixture provider to verify accounting
and repeat isolation. Its assigned usage values test arithmetic; they are not
live-model measurements and support no savings claim.

The older `bench:tools`, `bench:research`, `bench:email`, and `bench:coding` scripts
are separate exploratory harnesses. They do not implement this repeat/accounting
protocol; use `bench` for a reproducible comparison under this method.
