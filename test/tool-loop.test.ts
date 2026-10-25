import { afterEach, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startProxy, type ProxyResult } from "../src/proxy.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of cleanup.reverse()) await close(); cleanup.length = 0; });

const call = (id: string, name: string, args: string) => ({ id, type: "function", function: { name, arguments: args } });
const calls = [call("read_a", "read_file", '{"path":"a.ts"}'), call("read_b", "read_file", '{"path":"b.ts"}')];
const tools = [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
const patch = (notes: string) => JSON.stringify({ state_patch: { notes }, action: "continue" });
const observation = (request: any) => request.messages[1].content.split("Latest Observation:\n")[1].split("\n\nProvide your response with:")[0];
const state = (request: any) => JSON.parse(request.messages[0].content.split("Skill Execution State:\n```json\n")[1].split("\n```")[0]);

async function fixture(replies: any[]) {
  const seen: any[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    seen.push(JSON.parse(Buffer.concat(chunks).toString()));
    const message = replies[seen.length - 1];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model: "fixture", choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 20, completion_tokens: 10 } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const dir = mkdtempSync(join(tmpdir(), "ss-tool-loop-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const address = server.address() as { port: number };
  const proxy: ProxyResult = await startProxy({ listenPort: 0, stateDir: join(dir, "state"), costLedgerPath: join(dir, "cost.jsonl"), upstreams: [{ name: "fixture", url: `http://127.0.0.1:${address.port}/v1`, priority: 0 }], initialState: { notes: "" }, schema: ["notes"], maxRetries: 0 });
  cleanup.push(() => proxy.close());
  const send = async (messages: any[], path = "/v1/chat/completions", extra = {}) => {
    const response = await fetch(`http://127.0.0.1:${proxy.port}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-skillstate-session": "loop" }, body: JSON.stringify({ model: "fixture", messages, ...extra }) });
    expect(response.status).toBe(200);
    return response.json();
  };
  return { seen, send };
}

it("traces a full OpenAI loop: parallel reads, dependent read, patch, then a fresh turn", async () => {
  const dependent = [call("read_c", "read_file", '{"path":"c.ts"}')];
  const { seen, send } = await fixture([
    { role: "assistant", content: null, tool_calls: calls },
    { role: "assistant", content: null, tool_calls: dependent },
    { role: "assistant", content: patch("a imports c; b is independent") },
    { role: "assistant", content: patch("review complete") },
  ]);
  const history: any[] = [{ role: "system", content: "Review imports." }, { role: "user", content: "Read a.ts and b.ts" }];
  const first = await send(history, undefined, { tools });
  history.push(first.choices[0].message,
    { role: "tool", tool_call_id: "read_b", content: "export const b = 1;" },
    { role: "tool", tool_call_id: "read_a", content: "import c from './c';" });
  const second = await send(history, undefined, { tools });
  history.push(second.choices[0].message, { role: "tool", tool_call_id: "read_c", content: "export default 42;" });
  const third = await send(history, undefined, { tools });
  history.push(third.choices[0].message, { role: "user", content: "Finish the review" });
  await send(history, undefined, { tools });

  expect(seen.map(r => r.messages.map((m: any) => m.role))).toEqual(Array(4).fill(["system", "user"]));
  for (const request of seen) expect(request.tools).toEqual(tools);
  expect(observation(seen[0])).toBe("Read a.ts and b.ts");
  expect(JSON.parse(observation(seen[1]))).toEqual({ assistant: { role: "assistant", content: "", tool_calls: calls }, tool_results: [
    { role: "tool", tool_call_id: "read_b", content: "export const b = 1;" },
    { role: "tool", tool_call_id: "read_a", content: "import c from './c';" },
  ] });
  expect(JSON.parse(observation(seen[2]))).toEqual({ assistant: { role: "assistant", content: "", tool_calls: dependent }, tool_results: [{ role: "tool", tool_call_id: "read_c", content: "export default 42;" }] });
  expect(observation(seen[3])).toBe("Finish the review");
  expect(seen.map(state)).toEqual([{ notes: "" }, { notes: "" }, { notes: "" }, { notes: "a imports c; b is independent" }]);
  expect(JSON.stringify(seen[3])).not.toContain("export default 42");
});

it.each(["openai", "anthropic"])("keeps parallel tool correlations when %s results are followed by user text", async protocol => {
  const { seen, send } = await fixture([
    { role: "assistant", content: null, tool_calls: calls },
    { role: "assistant", content: patch("reviewed both") },
  ]);
  if (protocol === "openai") {
    const history: any[] = [{ role: "system", content: "Review imports." }, { role: "user", content: "Read both" }];
    const first = await send(history, undefined, { tools });
    history.push(first.choices[0].message, { role: "tool", tool_call_id: "read_a", content: "A" }, { role: "tool", tool_call_id: "read_b", content: "B" }, { role: "user", content: "Compare these results" });
    await send(history, undefined, { tools });
  } else {
    const extra = { system: "Review imports.", tools: [{ name: "read_file", input_schema: tools[0].function.parameters }] };
    const history: any[] = [{ role: "user", content: "Read both" }];
    const first = await send(history, "/v1/messages", extra);
    history.push({ role: "assistant", content: first.content }, { role: "user", content: [
      { type: "tool_result", tool_use_id: "read_a", content: "A" },
      { type: "tool_result", tool_use_id: "read_b", content: "B" },
      { type: "text", text: "Compare these results" },
    ] });
    await send(history, "/v1/messages", extra);
  }
  expect(observation(seen[1])).toContain('"tool_call_id":"read_a"');
  expect(JSON.parse(observation(seen[1]))).toEqual({ assistant: { role: "assistant", content: "", tool_calls: calls }, tool_results: [
    { role: "tool", tool_call_id: "read_a", content: "A" }, { role: "tool", tool_call_id: "read_b", content: "B" },
  ], user_messages: [{ role: "user", content: "Compare these results" }] });
});
