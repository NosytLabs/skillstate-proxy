/** Repeated synthetic workloads. Measures provider-reported usage, never estimates billing. */
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { startProxy } from "../src/proxy.js";
import { parsePaperTransition } from "../src/state.js";

export interface Attempt {
  status?: number;
  model?: string;
  usage?: unknown;
  promptTokens: number | null;
  outputTokens: number | null;
  wallMs: number;
  error?: string;
}
export interface Run {
  workload: "text" | "tools";
  arm: "baseline" | "skillstate";
  steps: number;
  repeat: number;
  promptTokens: number | null;
  outputTokens: number | null;
  retries: number;
  wallMs: number;
  apiCalls: number;
  toolCalls: number;
  completedSteps: number;
  valid: boolean;
  errors: string[];
  attempts: Attempt[];
}
export interface BenchmarkOptions { upstream: string; apiKey: string; model: string; steps: number[]; repeats: number; }
const SYSTEM = `You inspect synthetic TypeScript modules. Maintain step (number) and notes (string) in state.
Use supplied tools when requested. Tool replies may include a state patch in content.
After the observations, respond with exactly a JSON object containing state_patch and action (a string).
Keep notes concise. This workload measures usage, not security-review accuracy.`;
const tokenCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const usageOf = (body: any) => ({
  promptTokens: tokenCount(body?.usage?.prompt_tokens) ? body.usage.prompt_tokens : null,
  outputTokens: tokenCount(body?.usage?.completion_tokens) ? body.usage.completion_tokens : null,
});
const retryable = (status: number) => status === 408 || status === 429 || status >= 500;

/** A loopback forwarding meter sees correction and transport attempts as well as final replies. */
async function meter(options: BenchmarkOptions) {
  const attempts: Attempt[] = [];
  const pending = new Set<Promise<void>>();
  const server = createServer((req, res) => {
    const work = forwardRequest(req, res);
    pending.add(work);
    void work.finally(() => pending.delete(work));
  });
  async function forwardRequest(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
    const start = performance.now();
    const row: Attempt = { promptTokens: null, outputTokens: null, wallMs: 0 };
    // Register at dispatch, so cancelled or unfinished requests cannot disappear.
    attempts.push(row);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("meter request timeout")), 300_000);
    const disconnect = () => { if (!res.writableEnded) controller.abort(new Error("meter client disconnected")); };
    res.once("close", disconnect);
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const response = await fetch(`${options.upstream.replace(/\/$/, "")}/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
        body: Buffer.concat(chunks), signal: controller.signal,
      });
      // Preserve the provider's header timing rather than manufacturing timeouts.
      row.status = response.status;
      res.statusCode = response.status;
      res.setHeader("content-type", "application/json");
      if (response.headers.has("retry-after")) res.setHeader("retry-after", response.headers.get("retry-after")!);
      res.flushHeaders();
      const text = await response.text();
      let body: any;
      try { body = JSON.parse(text); } catch { /* unavailable usage remains null */ }
      Object.assign(row, { status: response.status, model: body?.model, usage: body?.usage, ...usageOf(body) });
      // Error responses often omit usage; keep that absence in raw results.
      res.end(text);
    } catch (error) {
      row.error = error instanceof Error ? error.message : String(error);
      if (!res.destroyed) {
        if (res.headersSent) res.destroy(error instanceof Error ? error : undefined);
        else { res.statusCode = 502; res.end(JSON.stringify({ error: row.error })); }
      }
    } finally { clearTimeout(timeout); res.removeListener("close", disconnect); row.wallMs = performance.now() - start; }
  }
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return {
    attempts, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    settle: () => Promise.allSettled([...pending]),
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

function moduleText(path: string) {
  return `// synthetic fixture ${path}\n` + Array.from({ length: 48 }, (_, i) => `export const item_${i} = { id: ${i}, enabled: ${i % 2 === 0}, label: "fixture-${path}-${i}" };`).join("\n");
}

async function runArm(options: BenchmarkOptions, workload: Run["workload"], arm: Run["arm"], steps: number, repeat: number): Promise<Run> {
  const forwarding = await meter(options);
  const dir = mkdtempSync(join(tmpdir(), "ss-benchmark-"));
  let proxy: Awaited<ReturnType<typeof startProxy>> | undefined;
  const result: Run = { workload, arm, steps, repeat, promptTokens: null, outputTokens: null, retries: 0, wallMs: 0, apiCalls: 0, toolCalls: 0, completedSteps: 0, valid: false, errors: [], attempts: forwarding.attempts };
  try {
    if (arm === "skillstate") proxy = await startProxy({ listenPort: 0, upstreams: [{ name: "meter", url: forwarding.url, priority: 0 }], stateDir: join(dir, "state"), costLedgerPath: join(dir, "cost.jsonl"), initialState: { step: 0, notes: "" }, schema: ["step", "notes"], maxRetries: 2, retryMaxAttempts: 3 });
    const url = proxy ? `http://127.0.0.1:${proxy.port}/v1` : forwarding.url;
    const history: any[] = [{ role: "system", content: SYSTEM }];
    const start = performance.now();
    for (let step = 1; step <= steps; step++) {
      const user = { role: "user", content: workload === "text" ? `Step ${step}: inspect this module, retain relevant notes, and advance step.\n${moduleText(`module-${step}.ts`)}` : `Step ${step}: read module-${step}-a.ts and module-${step}-b.ts with read_file, then retain relevant notes and advance step.` };
      const messages = arm === "baseline" ? history : [history[0]];
      messages.push(user);
      const chat = async (extra: Record<string, unknown>) => {
        result.apiCalls++;
        // Proxy owns its transport retries; baseline uses the same attempt limit.
        for (let attempt = 1; attempt <= (proxy ? 1 : 3); attempt++) {
          let response: Response;
          try {
            response = await fetch(`${url}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", "x-skillstate-session": "benchmark" }, body: JSON.stringify({ model: options.model, stream: false, temperature: 0, max_tokens: 500, messages, ...extra }), signal: AbortSignal.timeout(300_000) });
          } catch (error) { if (!proxy && attempt < 3) continue; throw error; }
          const text = await response.text();
          if (!response.ok) {
            if (!proxy && retryable(response.status) && attempt < 3) {
              const seconds = Number(response.headers.get("retry-after") ?? "0.1");
              await new Promise(resolve => setTimeout(resolve, Math.min(5000, Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : 100))));
              continue;
            }
            throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
          }
          const body = JSON.parse(text);
          const message = body?.choices?.[0]?.message;
          if (!message || body.error) throw new Error("provider omitted assistant message");
          if (proxy && response.headers.get("x-skillstate-transition") === "invalid") throw new Error("proxy rejected transition after corrections");
          return { role: "assistant", content: message.content ?? null, ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}) };
        }
        throw new Error("attempts exhausted");
      };
      try {
        if (workload === "tools") {
          // Two enforced local reads and one final transition per step, in both arms.
          for (const suffix of ["a", "b"]) {
            const path = `module-${step}-${suffix}.ts`;
            const message = await chat({ tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string", enum: [path] } }, required: ["path"], additionalProperties: false } } }], tool_choice: { type: "function", function: { name: "read_file" } } });
            const calls = message.tool_calls;
            if (!Array.isArray(calls) || calls.length !== 1 || typeof calls[0]?.id !== "string" || !calls[0].id || calls[0]?.function?.name !== "read_file" || JSON.parse(calls[0].function.arguments).path !== path) throw new Error(`expected one read_file call for ${path}`);
            result.toolCalls++;
            messages.push(message, { role: "tool", tool_call_id: calls[0].id, content: moduleText(path) });
          }
        }
        const message = await chat(workload === "tools" ? { tool_choice: "none", tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } } }] } : {});
        const transition = parsePaperTransition(message.content ?? "");
        if (!transition.ok || message.tool_calls) throw new Error("final response is not a state_patch/action transition");
        messages.push(message);
        result.completedSteps++;
      } catch (error) { result.errors.push(`step ${step}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    await forwarding.settle();
    result.wallMs = performance.now() - start;
    result.retries = Math.max(0, result.attempts.length - result.apiCalls);
    const completeUsage = result.attempts.length > 0 && result.attempts.every(a => a.promptTokens !== null && a.outputTokens !== null);
    if (completeUsage) {
      result.promptTokens = result.attempts.reduce((sum, a) => sum + a.promptTokens!, 0);
      result.outputTokens = result.attempts.reduce((sum, a) => sum + a.outputTokens!, 0);
    } else result.errors.push("provider usage incomplete; totals unavailable (raw attempts retained)");
    result.valid = result.errors.length === 0 && result.completedSteps === steps;
    return result;
  } finally {
    if (proxy) await proxy.close();
    await forwarding.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export function statistics(values: number[]) {
  if (!values.length) return { n: 0, mean: null, variance: null };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return { n: values.length, mean, variance: values.length > 1 ? values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1) : null };
}

export async function runBenchmark(options: BenchmarkOptions) {
  if (!Number.isSafeInteger(options.repeats) || options.repeats < 3) throw new Error("repeats must be an integer of at least 3");
  if (!options.steps.length || options.steps.some(n => !Number.isSafeInteger(n) || n < 1)) throw new Error("steps must be positive integers");
  const runs: Run[] = [];
  for (const steps of options.steps) for (const workload of ["text", "tools"] as const) for (let repeat = 1; repeat <= options.repeats; repeat++) {
    // Alternate order so one arm does not always receive a cold provider.
    const arms: Run["arm"][] = repeat % 2 ? ["baseline", "skillstate"] : ["skillstate", "baseline"];
    for (const arm of arms) {
      const run = await runArm(options, workload, arm, steps, repeat);
      runs.push(run);
      console.log(`${workload} ${steps} steps ${arm} repeat ${repeat}: ${run.valid ? "valid" : "INVALID"}, ${run.attempts.length} attempts`);
    }
  }
  const summary = options.steps.flatMap(steps => (["text", "tools"] as const).flatMap(workload => (["baseline", "skillstate"] as const).map(arm => {
    const selected = runs.filter(r => r.steps === steps && r.workload === workload && r.arm === arm);
    return { steps, workload, arm, runs: selected.length, validRuns: selected.filter(r => r.valid).length,
      promptTokens: statistics(selected.flatMap(r => r.promptTokens === null ? [] : [r.promptTokens])), outputTokens: statistics(selected.flatMap(r => r.outputTokens === null ? [] : [r.outputTokens])),
      retries: statistics(selected.map(r => r.retries)), wallMs: statistics(selected.map(r => r.wallMs)) };
  })));
  const comparisons = options.steps.flatMap(steps => (["text", "tools"] as const).map(workload => {
    const selected = runs.filter(r => r.steps === steps && r.workload === workload);
    const baseline = selected.filter(r => r.arm === "baseline");
    const skill = selected.filter(r => r.arm === "skillstate");
    const comparable = selected.every(r => r.valid) && baseline.every(b => skill.some(s => s.repeat === b.repeat && s.apiCalls === b.apiCalls && s.toolCalls === b.toolCalls));
    const base = baseline.reduce((sum, r) => sum + (r.promptTokens ?? 0), 0);
    const saved = skill.reduce((sum, r) => sum + (r.promptTokens ?? 0), 0);
    return { steps, workload, comparable, promptSavingsPct: comparable && base > 0 ? 100 * (base - saved) / base : null };
  }));
  let revision = "unknown", dirty: boolean | null = null;
  try {
    revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    dirty = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim().length > 0;
  } catch { /* packed/source export */ }
  return { schemaVersion: 1, generatedAt: new Date().toISOString(), revision, dirty, node: process.version, model: options.model, upstream: new URL(options.upstream).origin + new URL(options.upstream).pathname, repeats: options.repeats, stateSchema: ["step", "notes"], initialState: { step: 0, notes: "" }, workloadVersion: 1, settings: { temperature: 0, max_tokens: 500, correctionMaxRetries: 2, transportMaxAttempts: 3 }, limitations: "Synthetic modules and forced local reads; no task-accuracy score, provider invoice reconciliation or extrapolation. Every forwarded attempt requires complete input/output usage, including errors, for totals to be available.", runs, summary, comparisons };
}

function format(stats: ReturnType<typeof statistics>) { return stats.mean === null ? "unavailable" : `${stats.mean.toFixed(2)} (var ${stats.variance?.toFixed(2) ?? "n/a"}; n=${stats.n})`; }
async function main() {
  const args = process.argv.slice(2);
  const steps = (args[0] && !args[0].startsWith("--") ? args.shift()! : "50").split(",").map(Number);
  let repeats = 3, output: string | undefined;
  while (args.length) {
    const flag = args.shift();
    const value = args.shift();
    if (!value || value.startsWith("--")) throw new Error(`missing value for ${flag}`);
    if (flag === "--repeats") repeats = Number(value);
    else if (flag === "--output") output = value;
    else throw new Error(`unknown option ${flag}`);
  }
  const upstream = process.env.SKILLSTATE_UPSTREAM;
  const apiKey = process.env.SKILLSTATE_API_KEY;
  const model = process.env.SKILLSTATE_MODEL;
  if (!upstream || !apiKey || !model) throw new Error("Set SKILLSTATE_UPSTREAM, SKILLSTATE_API_KEY and SKILLSTATE_MODEL explicitly (live runs may incur charges).");
  const report = await runBenchmark({ upstream, apiKey, model, steps, repeats });
  if (output) writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log("\nMeans and sample variances across repeats (all times measured):");
  console.table(report.summary.map(row => ({ Workload: row.workload, Steps: row.steps, Arm: row.arm, Valid: `${row.validRuns}/${row.runs}`, "Prompt tokens": format(row.promptTokens), "Output tokens": format(row.outputTokens), Retries: format(row.retries), "Wall ms": format(row.wallMs) })));
  console.table(report.comparisons);
  console.log(report.limitations);
  if (report.runs.some(r => !r.valid)) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
