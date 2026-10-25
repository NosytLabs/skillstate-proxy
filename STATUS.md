# Project status

Verified locally 2026-10-25 on Windows with Node.js 24.20.0. This is a TypeScript/Node local proxy with source,
tests, documentation, a lockfile, and an npm package. It runs against a
configured upstream provider; the documentation site is not a hosted API.

Verification: npm ci, TypeScript build, and the full suite with
`npm test`: 309 passing tests, 12 opt-in live tests skipped.
The CLI's existing 1.5-second subprocess deadline intermittently expired during
parallel Windows runs. Its test deadline is now 10 seconds; it checks behavior,
not startup latency. One intermediate run returned HTTP 500 in the 100-step
bounded-horizon test; that failure was not reproduced in targeted or later full
runs. Its cause remains unverified.
The packed source CLI installs and both executable aliases report the version;
help includes audit mode. No live savings or accuracy measurement was performed.
Node.js 20/22 and documentation layout were not rerun in this audit.
No paid upstream or live chain checks were run. CI and Pages publication
remain manually dispatched under the current cost-containment policy.

Readiness: installable open-source tool; savings and model quality depend on
the workload and provider configuration. The tool-loop trace, repeated benchmark
method, claim audit and opt-in audit-mode guide are in docs/. These changes are
local source work; the npm registry still serves the older 0.1.2 release.
