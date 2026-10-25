# Security

## Reporting

Email or open a private GitHub security advisory on [NosytLabs/skillstate-proxy](https://github.com/NosytLabs/skillstate-proxy). Do not file public issues for live credentials.

## Config and keys

- Never commit real API keys. Copy `skillstate.json.example` to `skillstate.json` (gitignored) or use `SKILLSTATE_API_KEY`.
- The proxy binds to `127.0.0.1` by default. Do not expose it on a public interface without auth in front.
- Rotate any key that was ever committed or pasted into a config file in git.

## What this proxy does not do

It rewrites LLM prompts. Side effects (file writes, shell, network) stay in the client. Treat model output as untrusted.

## Optional audit files

`--audit-log`, `SKILLSTATE_AUDIT_LOG` or `auditLogPath` enables sensitive JSONL
records of observations, model content (including reasoning), tool arguments and
state. It is off by default. Request headers are excluded; secrets in content are
not redacted. Use a dedicated file in trusted directories and manage retention.
New files request restrictive permissions where supported; existing permissions
and Windows ACLs are not changed. State saves and audit appends are not a shared
crash-safe transaction. See [audit mode](docs/audit-mode.md) for write-failure
headers, stream trailers, and storage limits.
