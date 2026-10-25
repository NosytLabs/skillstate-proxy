# Tool-loop audit

The original diagnosis does not apply to ordinary complete client transcripts
at source revision `01686cf7c8492e81baf71a4d6bbe5d0b141341ce`:
`latestObservation` already included the preceding assistant calls and parallel
tool results as JSON inside the rewritten user message. The tools definition
remains at request top level. Native assistant/tool messages are not replayed.

The failing case was results followed by user text: only that text survived.
This also occurs when Anthropic user content contains tool_result blocks and
a trailing text block. Observation selection now retains the active environment
turn's results and user text, together with the preceding calls.

## Concrete trace

`test/tool-loop.test.ts` captures actual requests at a local HTTP upstream.
Each request contains exactly a system message and a user message. The system
message is `Review imports.` followed by `Skill Execution State:` and fenced
JSON. The user message starts with `Latest Observation:` and ends with the
unchanged strict state_patch/action response instructions.

| Request | State JSON | Observation (exact content, shown below for tool turns) |
| --- | --- | --- |
| 1 | `{"notes":""}` | `Read a.ts and b.ts` |
| 2 | `{"notes":""}` | Parallel results, correlated by IDs even when returned in reverse order |
| 3 | `{"notes":""}` | Dependent read result |
| 4 | `{"notes":"a imports c; b is independent"}` | `Finish the review` |

Request 2 observation:

```json
{"assistant":{"role":"assistant","content":"","tool_calls":[{"id":"read_a","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"a.ts\"}"}},{"id":"read_b","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"b.ts\"}"}}]},"tool_results":[{"role":"tool","tool_call_id":"read_b","content":"export const b = 1;"},{"role":"tool","tool_call_id":"read_a","content":"import c from './c';"}]}
```

Request 3 observation:

```json
{"assistant":{"role":"assistant","content":"","tool_calls":[{"id":"read_c","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"c.ts\"}"}}]},"tool_results":[{"role":"tool","tool_call_id":"read_c","content":"export default 42;"}]}
```

The mixed tool/text test adds `"user_messages":[{"role":"user","content":"Compare these results"}]`
to the parallel observation. Both OpenAI and Anthropic input paths are covered.
Before the fix, those two cases failed with observation `Compare these results`.

## Limits

The client must send its active assistant calls and results. No pending calls
are persisted independently, and unknown IDs are not authenticated or repaired.
Tool-call-only replies advance the step with unchanged state; details must be
copied into a later valid patch to survive a new ordinary user turn. These are
offline HTTP contract tests, not evidence of a model's tool-selection quality
or every provider's compatibility.
