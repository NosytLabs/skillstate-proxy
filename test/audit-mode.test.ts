import { afterEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { startProxy, type ProxyConfig } from "../src/proxy.js";
import { normalizeConfigValues } from "../src/config.js";
import { SessionStore } from "../src/session-store.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.reverse()) await close(); cleanup.length = 0; });
const transition = '{"state_patch":{"notes":"retained"},"action":"next"}';
const rows = (path: string) => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
function directory() {
  const dir = mkdtempSync(join(tmpdir(), "ss-audit-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function fixture(contents: (string | { role: string; content: string | null; tool_calls: unknown[] })[] = [transition], streaming: boolean | "interrupted" = false, failAt?: number) {
  let index = 0;
  const dir = directory();
  const auditLogPath = join(dir, "audit.jsonl");
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) { /* consume request */ }
    const content = contents[Math.min(index++, contents.length - 1)];
    if (index === failAt) res.statusCode = 400;
    if (streaming) {
      const text = typeof content === "string" ? content : content.content ?? "";
      res.setHeader("content-type", "text/event-stream");
      if (streaming === "interrupted") {
        res.write('data: {"choices":{}}');
        setTimeout(() => res.destroy(new Error("interrupted fixture")), 50);
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text.slice(0, 20) } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text.slice(20) }, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    } else {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model: "fixture", choices: [{ index: 0, message: typeof content === "string" ? { role: "assistant", content } : content, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 5 } }));
    }
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const config: Partial<ProxyConfig> = { listenPort: 0, stateDir: join(dir, "state"), costLedgerPath: join(dir, "cost.jsonl"), initialState: { notes: "before" }, schema: ["notes"], upstreams: [{ name: "fixture", url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, priority: 0 }], maxRetries: 1 };
  const start = async (enabled = true, overrides: Partial<ProxyConfig> = {}) => {
    const proxy = await startProxy({ ...config, ...(enabled ? { auditLogPath } : {}), ...overrides });
    cleanup.push(async () => { proxy.server.closeAllConnections(); await proxy.close(); });
    return proxy;
  };
  const post = (port: number, sid = "audit", observation = "keep retained; forget UNIQUE-DROPPED-FACT") => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", signal: AbortSignal.timeout(5000), headers: { "content-type": "application/json", "x-skillstate-session": sid, authorization: "Bearer MUST-NOT-LOG" }, body: JSON.stringify({ model: "fixture", stream: streaming !== false, messages: [{ role: "system", content: "record notes" }, { role: "user", content: observation }] }) });
  return { dir, auditLogPath, start, post, config };
}

it("records the observation, patch, retained state and save outcome as compact JSONL", async () => {
  const f = await fixture();
  const proxy = await f.start();
  const response = await f.post(proxy.port);
  expect(response.headers.get("x-skillstate-audit")).toBe("written");
  expect(response.headers.get("access-control-expose-headers")).toContain("x-skillstate-audit");
  const [row] = rows(f.auditLogPath);
  expect(row).toMatchObject({ version: 1, session: "audit", attempt: 1, stepBefore: 0, stepAfter: 1, status: "valid", committed: true, observation: "keep retained; forget UNIQUE-DROPPED-FACT", stateBefore: { notes: "before" }, statePatch: { notes: "retained" }, stateAfter: { notes: "retained" }, response: { content: transition, toolCalls: [] }, errors: [] });
  expect(row.requestId).toMatch(/^[a-f0-9-]{36}$/);
  expect(readFileSync(f.auditLogPath, "utf8")).not.toContain("MUST-NOT-LOG");
  const next = await f.post(proxy.port, "audit", "next");
  await next.text();
  expect(rows(f.auditLogPath)[1]).toMatchObject({ stepBefore: 1, stepAfter: 2, stateBefore: { notes: "retained" } });
  expect(rows(f.auditLogPath)).toHaveLength(2);
});

it("leaves auditing off by default with the same reply and retained state", async () => {
  const f = await fixture();
  const proxy = await f.start(false);
  const response = await f.post(proxy.port);
  expect(response.headers.has("x-skillstate-audit")).toBe(false);
  expect((await response.json()).choices[0].message.content).toBe(transition);
  expect(existsSync(f.auditLogPath)).toBe(false);
  const saved = await fetch(`http://127.0.0.1:${proxy.port}/state?session=audit`).then(r => r.json());
  expect(saved.state).toEqual({ notes: "retained" });
});

it("records rejected corrections without presenting their patch as retained", async () => {
  const invalid = '{"state_patch":{"unknown":"discard"},"action":"next"}';
  const f = await fixture([invalid, transition]);
  const proxy = await f.start();
  const response = await f.post(proxy.port);
  await response.text();
  expect(response.headers.get("x-skillstate-audit")).toBe("written");
  const [rejected, accepted] = rows(f.auditLogPath);
  expect(rejected).toMatchObject({ attempt: 1, committed: false, status: "invalid", stepBefore: 0, stepAfter: 0, statePatch: { unknown: "discard" }, stateAfter: { notes: "before" } });
  expect(rejected.errors.join(" ")).toContain("outside");
  expect(accepted).toMatchObject({ attempt: 2, committed: true, stateAfter: { notes: "retained" } });
  expect(accepted.requestId).toBe(rejected.requestId);
});

it("audits completed streaming transitions after the state save", async () => {
  const f = await fixture([transition], true);
  const proxy = await f.start();
  const response = await f.post(proxy.port);
  expect(response.headers.get("x-skillstate-audit")).toBe("pending");
  expect(response.headers.get("trailer")).toContain("x-skillstate-audit");
  expect(await response.text()).toContain("[DONE]");
  expect(rows(f.auditLogPath)[0]).toMatchObject({ committed: true, status: "valid", stateAfter: { notes: "retained" }, response: { content: transition, toolCalls: [] } });
});

it("terminates and audits an interrupted malformed SSE frame even if partial finalization throws", async () => {
  const f = await fixture([transition], "interrupted");
  const proxy = await f.start();
  const response = await f.post(proxy.port);
  await expect(response.text()).rejects.toThrow(/terminated/);
  const row = rows(f.auditLogPath)[0];
  expect(row).toMatchObject({ status: "invalid", committed: false, stateAfter: { notes: "before" } });
  expect(row.errors.join(" ")).toContain("partial capture");
});

it("records native tool calls even when they do not update state", async () => {
  const toolCalls = [{ id: "read_a", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }];
  const f = await fixture([{ role: "assistant", content: null, tool_calls: toolCalls }]);
  const proxy = await f.start();
  const response = await f.post(proxy.port);
  await response.text();
  expect(rows(f.auditLogPath)[0]).toMatchObject({ status: "tool-noop", committed: true, statePatch: null, stateAfter: { notes: "before" }, response: { content: "", toolCalls } });
});

it("records bounded-response failures without claiming a state update", async () => {
  const f = await fixture();
  const proxy = await f.start(true, { maxResponseCaptureBytes: 20 });
  const response = await f.post(proxy.port);
  expect(response.status).toBe(502);
  expect(readFileSync(f.auditLogPath, "utf8")).toContain("response read failed");
  expect(rows(f.auditLogPath)[0]).toMatchObject({ committed: false, status: "invalid", stateAfter: { notes: "before" } });
});

it("records a failed correction request after the rejected generation", async () => {
  const f = await fixture(["invalid", transition], false, 2);
  const proxy = await f.start();
  const response = await f.post(proxy.port);
  await response.text();
  const records = rows(f.auditLogPath);
  expect(records).toHaveLength(2);
  expect(records[1]).toMatchObject({ attempt: 2, committed: false, status: "invalid", stateAfter: { notes: "before" } });
  expect(records[1].errors.join(" ")).toContain("HTTP 400");
});

it("keeps concurrent sessions distinct in a shared audit file", async () => {
  const f = await fixture();
  const proxy = await f.start();
  const responses = await Promise.all([f.post(proxy.port, "alpha", "ALPHA"), f.post(proxy.port, "beta", "BETA")]);
  await Promise.all(responses.map(r => r.text()));
  const records = rows(f.auditLogPath);
  expect(records.find(r => r.session === "alpha").observation).toBe("ALPHA");
  expect(records.find(r => r.session === "beta").observation).toBe("BETA");
  expect(new Set(records.map(r => r.requestId)).size).toBe(2);
});

it("reports an audit write failure while accurately preserving an already saved transition", async () => {
  const warning = vi.spyOn(console, "error").mockImplementation(() => {});
  const f = await fixture();
  const proxy = await f.start();
  rmSync(f.auditLogPath, { force: true });
  mkdirSync(f.auditLogPath);
  const response = await f.post(proxy.port);
  expect(response.status).toBe(200);
  expect(response.headers.get("x-skillstate-audit")).toBe("failed");
  expect(response.headers.get("x-skillstate-transition")).toBe("valid");
  const saved = await fetch(`http://127.0.0.1:${proxy.port}/state?session=audit`).then(r => r.json());
  expect(saved).toMatchObject({ step: 1, state: { notes: "retained" } });
  expect(warning).toHaveBeenCalled();
});

it("records a failed state save as uncommitted with the previously retained state", async () => {
  const save = SessionStore.prototype.save;
  vi.spyOn(SessionStore.prototype, "save").mockImplementation(function (id, session) {
    if (session.step > 0) throw new Error("injected disk failure");
    return save.call(this, id, session);
  });
  const f = await fixture();
  const proxy = await f.start();
  const response = await f.post(proxy.port);
  expect(response.status).toBe(500);
  const row = rows(f.auditLogPath)[0];
  expect(row).toMatchObject({ committed: false, stepAfter: 0, stateAfter: { notes: "before" } });
  expect(row.errors.join(" ")).toContain("state save failed");
});

it("rejects an unusable audit path before starting the proxy", async () => {
  const f = await fixture();
  mkdirSync(f.auditLogPath);
  await expect(f.start()).rejects.toThrow(/audit|regular file|EISDIR|EPERM/i);
});

it.each(["", 123, false])("rejects invalid auditLogPath %j", value => {
  expect(() => normalizeConfigValues({ listenPort: 0, stateDir: "state", costLedgerPath: "cost", upstreams: [{ name: "x", url: "http://localhost", priority: 0 }], schema: [], initialState: {}, auditLogPath: value })).toThrow(/auditLogPath/);
});

it("supports CLI audit path precedence over environment and configuration", async () => {
  const f = await fixture();
  const configPath = join(f.dir, "config.json");
  const filePath = join(f.dir, "file.jsonl"), envPath = join(f.dir, "env.jsonl"), flagPath = join(f.dir, "flag.jsonl");
  writeFileSync(configPath, JSON.stringify({ ...f.config, auditLogPath: filePath }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("SKILLSTATE_")) delete env[key];
  env.SKILLSTATE_AUDIT_LOG = envPath;
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "--config", configPath, "--audit-log", flagPath], { env, stdio: ["ignore", "pipe", "pipe"] });
  cleanup.push(() => { child.kill(); });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`CLI startup timed out: ${stderr}`)); }, 10_000);
    child.on("exit", code => { clearTimeout(timer); reject(new Error(`CLI exited ${code}: ${stderr}`)); });
    child.stdout.on("data", chunk => { const match = String(chunk).match(/proxy on http:\/\/127\.0\.0\.1:(\d+)/); if (match) { clearTimeout(timer); resolve(Number(match[1])); } });
  });
  const response = await f.post(port);
  await response.text();
  expect(rows(flagPath)[0].committed).toBe(true);
  expect(existsSync(filePath)).toBe(false);
  expect(existsSync(envPath)).toBe(false);
});
