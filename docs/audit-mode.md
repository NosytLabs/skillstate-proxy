# Audit retained and discarded information

Audit mode is off by default. Enable a dedicated local JSONL destination with
any one of these settings:

```sh
skillstate --audit-log ./audit/steps.jsonl
```

Or set `SKILLSTATE_AUDIT_LOG`, or add `"auditLogPath":"./audit/steps.jsonl"`
to the configuration file. Precedence is CLI, environment, configuration file.
The source API accepts `startProxy({ auditLogPath: "./audit/steps.jsonl", ... })`.
Parent directories are created if needed. Choose a destination separate from
session data and the cost ledger.

Each compact line has version 1 and records:

- Timestamp, session ID, request UUID, attempt number, and step before/after.
- The selected observation and state before the request.
- Model content and native tool calls, including reasoning normally discarded.
- Parsed state_patch (null if no strict envelope), transition status and errors.
- State after the attempt and `committed`, which is true only after session save
  succeeds. A valid proposal whose save failed is not recorded as committed.

Diff the observation and response against stateAfter to inspect what was retained.
For example, an observation containing a fact absent from stateAfter is evidence
to review; the log does not decide semantic equivalence or prove no information
was lost. Older client transcript messages are not copied into every record.
The immutable specification is not duplicated. Audit data never enters the next
model prompt or repairs missing state.

Invalid proposals and corrections are separate records under the same request
UUID. Tool-call-only replies record unchanged state and an advanced step.
Completed streams, interrupted streams and bounded-response failures are recorded;
partial content may be unavailable. Terminal transport errors are recorded, but
the audit is not a record of every internal transport retry. Requests rejected
before session acquisition are outside this log. The benchmark's forwarding meter
is the separate source for per-HTTP-attempt usage.

## Failure behavior

An unusable destination prevents startup. Later append failures print an error
and return `x-skillstate-audit: failed`; already saved state remains saved. A normal
buffered reply returns `written` when all its audit writes succeeded. Browser
clients can read this header when CORS is enabled. Streams begin with `pending`
and supply `written` or `failed` in an HTTP trailer after completion. Some clients
do not expose trailers, and disconnected streams cannot deliver one; inspect the
file and server errors in those cases. With auditing disabled, these headers,
state snapshots, records and audit-file writes are absent.

## Storage boundaries

Audit logs contain potentially sensitive observations, reasoning, tool arguments
and state. Request headers and API credentials are not recorded, but credentials
included in model content or observations are not redacted. New files request
mode 0600 and directories 0700 where supported; existing files and Windows ACLs
are not rewritten. Keep the destination and its parent directories trusted.
Final-component links and non-regular files are rejected; this is not protection
against hostile administrators or cross-process writers.

There is no automatic rotation or retention policy. Stop the proxy to archive or
remove logs. State save and audit append are separate operations, without a shared
transaction or fsync guarantee. A crash or disk-full event may leave missing or
partial lines. This diagnostic log is not a tamper-evident or lossless archive.
