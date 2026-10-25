import { afterEach, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of cleanup.reverse()) await close(); cleanup.length = 0; });

async function run(mode: "ok" | "correction" | "missing-usage" | "retry" | "slow-body" | "slow-headers") {
  const seen: any[] = [];
  let corrected = false;
  let retried = false;
  let delayed = false;
  const upstream: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(body);
    if (mode === "retry" && !retried) {
      retried = true;
      res.writeHead(429, { "retry-after": "0", "content-type": "application/json" });
      res.end(JSON.stringify({ usage: { prompt_tokens: 7, completion_tokens: 3 }, error: "retry" }));
      return;
    }
    const isProxy = body.messages[0].content.includes("Skill Execution State:");
    let message: any = { role: "assistant", content: '{"state_patch":{"step":1,"notes":"retained"},"action":"continue"}' };
    if (mode === "correction" && isProxy && !corrected) { corrected = true; message.content = "invalid transition"; }
    if (body.tool_choice?.type === "function") message = { role: "assistant", content: null, tool_calls: [{ id: `call_${seen.length}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: body.tools[0].function.parameters.properties.path.enum[0] }) } }] };
    res.setHeader("content-type", "application/json");
    if ((mode === "slow-body" || mode === "slow-headers") && isProxy && !delayed) {
      delayed = true;
      if (mode === "slow-body") res.flushHeaders();
      // Longer than the proxy's 10s header deadline: headers must not be buffered.
      await new Promise(resolve => setTimeout(resolve, 11_000));
      if (res.destroyed) return;
    }
    res.end(JSON.stringify({ model: "fixture", choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }], usage: mode === "missing-usage" ? { prompt_tokens: 11 } : { prompt_tokens: 11, completion_tokens: 5 } }));
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); }));
  const dir = mkdtempSync(join(tmpdir(), "ss-repeat-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "results.json");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("SKILLSTATE_")) delete env[key];
  Object.assign(env, { SKILLSTATE_API_KEY: "fixture", SKILLSTATE_UPSTREAM: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, SKILLSTATE_MODEL: "fixture" });
  const child = spawn(process.execPath, ["--import", "tsx", "test/benchmark.ts", "2", "--repeats", "3", "--output", output], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill(), 30_000);
  const code = await new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("exit", resolve); });
  clearTimeout(timer);
  expect(existsSync(output), `missing raw report; stdout=${stdout}; stderr=${stderr}`).toBe(true);
  return { code, stdout, report: JSON.parse(readFileSync(output, "utf8")), seen };
}

it("runs three independent repeats of both workloads and reports measured sample variance", async () => {
  const { code, stdout, report, seen } = await run("ok");
  expect(code).toBe(0);
  expect(report.runs).toHaveLength(12);
  for (const workload of ["text", "tools"]) for (const arm of ["baseline", "skillstate"]) {
    const rows = report.runs.filter((r: any) => r.workload === workload && r.arm === arm);
    expect(rows.map((r: any) => r.repeat)).toEqual([1, 2, 3]);
    expect(rows.map((r: any) => r.promptTokens)).toEqual(workload === "text" ? [22, 22, 22] : [66, 66, 66]);
    expect(rows.every((r: any) => r.valid && r.retries === 0 && r.wallMs > 0)).toBe(true);
    const summary = report.summary.find((s: any) => s.workload === workload && s.arm === arm);
    expect(summary.promptTokens).toEqual({ n: 3, mean: workload === "text" ? 22 : 66, variance: 0 });
  }
  expect(report.runs.reduce((n: number, r: any) => n + r.attempts.length, 0)).toBe(seen.length);
  expect(stdout).toContain("Output tokens");
  expect(stdout).toContain("Retries");
  expect(stdout).toContain("Wall ms");
  // A growing tool transcript must retain every assistant/result pair.
  const full = seen.filter(r => !r.messages[0].content.includes("Skill Execution State:") && r.messages.some((m: any) => m.role === "tool"));
  for (const request of full) for (const result of request.messages.filter((m: any) => m.role === "tool")) {
    expect(request.messages.some((m: any) => m.role === "assistant" && m.tool_calls?.some((c: any) => c.id === result.tool_call_id))).toBe(true);
  }
});

it("counts correction attempts and their token usage in the proxy arm", async () => {
  const { report } = await run("correction");
  const row = report.runs.find((r: any) => r.arm === "skillstate" && r.workload === "text");
  expect(row.promptTokens).toBe(33);
  expect(row.outputTokens).toBe(15);
  expect(row.retries).toBe(1);
  expect(report.summary.find((s: any) => s.arm === "skillstate" && s.workload === "text").promptTokens).toEqual({ n: 3, mean: 77 / 3, variance: 121 / 3 });
});

it("counts retried error usage rather than reporting only successful responses", async () => {
  const { report } = await run("retry");
  expect(report.runs[0].retries).toBe(1);
  expect(report.runs[0].promptTokens).toBe(29);
  expect(report.runs[0].outputTokens).toBe(13);
});

it("marks incomplete provider usage unavailable and suppresses savings", async () => {
  const { code, report } = await run("missing-usage");
  expect(code).toBe(1);
  expect(report.runs.every((r: any) => !r.valid && r.promptTokens === null && r.outputTokens === null)).toBe(true);
  expect(report.comparisons.every((r: any) => r.promptSavingsPct === null)).toBe(true);
});

it("forwards provider headers before a slow body and accounts for every dispatched request", async () => {
  const { code, report, seen } = await run("slow-body");
  expect(code).toBe(0);
  expect(report.runs.reduce((n: number, r: any) => n + r.attempts.length, 0)).toBe(seen.length);
  const row = report.runs.find((r: any) => r.arm === "skillstate" && r.workload === "text");
  expect(row.retries).toBe(0);
  expect(row.wallMs).toBeGreaterThanOrEqual(11_000);
  expect(row.promptTokens).toBe(22);
});

it("invalidates cancelled attempts with unknown usage instead of dropping them from savings", async () => {
  const { code, report, seen } = await run("slow-headers");
  expect(code).toBe(1);
  expect(report.runs.reduce((n: number, r: any) => n + r.attempts.length, 0)).toBe(seen.length);
  const row = report.runs.find((r: any) => r.arm === "skillstate" && r.workload === "text");
  expect(row).toMatchObject({ valid: false, retries: 1, promptTokens: null, outputTokens: null });
  expect(row.attempts[0].error).toContain("disconnected");
  expect(report.comparisons.find((c: any) => c.workload === "text").promptSavingsPct).toBeNull();
});
