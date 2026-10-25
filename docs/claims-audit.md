# Performance and accuracy claim audit

Checked 2026-10-25 against source base
`01686cf7c8492e81baf71a4d6bbe5d0b141341ce`, the npm registry, and the published
`skillstate-proxy@0.1.2` tarball. The paper's abstract was read at
<https://arxiv.org/abs/2608.26263>. No live inference, historical benchmark rerun,
provider invoice reconciliation, or independent paper-table replication was done.

Classification:

- **measured-here:** checked against this source with offline HTTP tests or
  direct inspection. This label alone does not imply live-model measurement.
- **from-paper:** attributed research design or results, not this implementation.
- **extrapolated:** a conditional inference beyond an observation; not a result.

## Current README and package metadata

| Statement or scope | Classification | Evidence and limit |
| --- | --- | --- |
| Context uses spec, JSON state and current observation; valid patches merge | measured-here | State, transition and HTTP integration tests; concrete trace in tool-loop-trace.md |
| Removing history may reduce token use | extrapolated | Conditional; no live savings number established for this revision |
| Facts not retained can disappear; arrays replace and null deletes | measured-here | State tests and four-request tool trace; no lossless retention claim |
| Schema key count implies neither fixed token budget nor constant latency | extrapolated | Size and billing depend on values, observations, output and provider; no constant-time measurement |
| Implemented routes and OpenAI/Anthropic translation | measured-here | Local HTTP/adapter tests only; universal compatibility is explicitly disclaimed |
| Savings, latency, accuracy, compatibility and current costs | extrapolated | No guaranteed outcome; per-workload measurement and provider reconciliation required |
| Benchmark repeats, attempt usage, variances, retries and time | measured-here | benchmark-repeat.test.ts verifies the method with assigned fixture usage, not live inference |
| Historical measurements in Git | measured-here (existence only) | Not reproduced or carried forward as current performance claims |
| SKILL.state design and linked research results | from-paper | Research attribution only; paper quality does not establish proxy accuracy |
| package.json description: local structured-state proxy for selected workflows | measured-here | Implemented mechanism; qualifiers about savings/compatibility are conditional extrapolation |
| Keywords llm, agent, skillstate, structured-state, context-management, proxy, typescript | measured-here (scope only) | Describe implementation; no performance or accuracy promise |

The description already qualified outcomes and needed no stronger claim. Removed
token-savings, long-horizon, openai-compatible, anthropic and prompt-compression
keywords to avoid implying measured savings or broad provider validation.
There are still no runtime dependencies. Source README performance statements
are now explicitly labeled; non-performance installation and API instructions
are outside this classification.

## Published npm divergence

At audit time the latest dist-tag is still `0.1.2`. Its immutable tarball is:
<https://registry.npmjs.org/skillstate-proxy/-/skillstate-proxy-0.1.2.tgz>

Registry SHA-1: `28020608c1f11bd51a61339d7bd51a2e031adcfc`.
Downloaded tarball SHA-256:
`7382c868d179055a57652d9ad854c07194d8865598a1440b60280c520a3cfe62`.

| Published claim family | Classification | Audit conclusion |
| --- | --- | --- |
| General 60–95% savings and guaranteed bill reduction | extrapolated | Generalizes selected workloads; not reproduced here and absent from current source claims |
| High accuracy and research accuracy figures applied to the proxy | from-paper, then extrapolated to proxy | Attribution does not validate this implementation; no accuracy score produced here |
| Historical 50-step and short tool-loop usage totals | measured-here as historically self-reported, unverified in this audit | No raw run replication performed; do not substitute for current repeated results |
| Constant response time, fixed prompt size, any context window or provider | extrapolated | Unsupported as universal statements; state/observations/output/provider behavior vary |
| Projected 100/200/500-step and other-provider costs | extrapolated | Not measured workloads or invoices; removed from the canonical benchmark |

Inspection commands:

```sh
npm view skillstate-proxy@0.1.2 version description keywords dist.tarball --json
npm view skillstate-proxy dist-tags --json
npm pack skillstate-proxy@0.1.2 --ignore-scripts --pack-destination .. --json
tar -xOf ../skillstate-proxy-0.1.2.tgz package/README.md
```

Editing this checkout cannot update the published archive. Release work remains:
choose a new package version, pack and inspect it, run the full tests/build and
installed CLI checks, then publish through the maintainer's release process.
Neither npm publication nor remote repository changes were performed here.
