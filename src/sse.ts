import { extractUsage } from "./token-estimate.js";

export interface SseFrame {
  event?: string;
  data: string;
}

export class SseParser {
  private buffer = "";
  private readonly decoder = new TextDecoder();
  private started = false;
  // A CR at the end of a chunk already terminated its line; if the next chunk
  // opens with LF, that LF is the second half of the same CRLF, not a blank line.
  private swallowLf = false;
  private event: string | undefined;
  private data: string[] = [];
  private frameBytes = 0;
  private frameLines = 0;

  constructor(private readonly maxFrameBytes = 1024 * 1024) {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) throw new RangeError("invalid SSE frame limit");
  }

  private checkSize(bytes: number): void {
    if (bytes > this.maxFrameBytes) {
      this.buffer = "";
      this.event = undefined;
      this.data = [];
      this.frameBytes = 0;
      this.frameLines = 0;
      this.swallowLf = false;
      throw new RangeError("SSE frame exceeded configured byte limit");
    }
  }

  private append(text: string): void {
    if (this.swallowLf && text.length > 0) {
      if (text.startsWith("\n")) text = text.slice(1);
      this.swallowLf = false;
    }
    this.buffer += text;
    if (!this.started && this.buffer.length > 0) {
      // The event-stream format ignores one leading BOM. Byte chunks lose it in
      // the decoder, but string chunks can still carry it.
      if (this.buffer.startsWith("\uFEFF")) this.buffer = this.buffer.slice(1);
      this.started = true;
    }
  }

  feed(chunk: string | Uint8Array): SseFrame[] {
    this.append(typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true }));
    const frames: SseFrame[] = [];
    // Lines end with CRLF, LF, or a lone CR; a blank line dispatches the frame.
    for (;;) {
      const end = this.buffer.search(/[\r\n]/);
      if (end < 0) break;
      const line = this.buffer.slice(0, end);
      if (this.buffer[end] === "\r") {
        if (this.buffer[end + 1] === "\n") this.buffer = this.buffer.slice(end + 2);
        else {
          this.buffer = this.buffer.slice(end + 1);
          this.swallowLf = this.buffer.length === 0;
        }
      } else {
        this.buffer = this.buffer.slice(end + 1);
      }
      this.line(line, frames);
    }
    this.checkSize(Buffer.byteLength(this.buffer, "utf8"));
    return frames;
  }

  end(): SseFrame[] {
    this.append(this.decoder.decode());
    this.checkSize(Buffer.byteLength(this.buffer, "utf8"));
    const frames: SseFrame[] = [];
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = "";
      this.line(line, frames);
    }
    this.dispatch(frames);
    return frames;
  }

  private line(line: string, frames: SseFrame[]): void {
    if (line === "") {
      this.dispatch(frames);
      return;
    }
    this.frameBytes += Buffer.byteLength(line, "utf8") + (this.frameLines > 0 ? 1 : 0);
    this.frameLines++;
    this.checkSize(this.frameBytes);
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.event = value;
    if (field === "data") this.data.push(value);
  }

  private dispatch(frames: SseFrame[]): void {
    if (this.event || this.data.length > 0) {
      frames.push({ ...(this.event ? { event: this.event } : {}), data: this.data.join("\n") });
    }
    this.event = undefined;
    this.data = [];
    this.frameBytes = 0;
    this.frameLines = 0;
  }
}

export class BoundedCapture {
  private chunks: Buffer[] = [];
  private retained = 0;
  truncated = false;

  constructor(private readonly maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError("invalid capture byte limit");
  }

  append(chunk: string | Uint8Array): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk);
    const room = Math.max(0, this.maxBytes - this.retained);
    if (buf.length > room) this.truncated = true;
    if (room > 0) {
      const kept = Buffer.from(buf.subarray(0, Math.min(room, buf.length)));
      this.chunks.push(kept);
      this.retained += kept.length;
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

export interface ObservedOpenAIStream {
  content: string;
  toolCalls: any[];
  inputTokens: number;
  outputTokens: number;
  truncated: boolean;
  raw: string;
  model: string;
  usageAvailable: boolean;
}

type ToolAccumulator = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

export class OpenAIStreamObserver {
  private readonly parser: SseParser;
  private model = "";
  private usageAvailable = false;
  private readonly capture: BoundedCapture;
  private content = "";
  private inputTokens = 0;
  private outputTokens = 0;
  private readonly tools = new Map<number, ToolAccumulator>();

  constructor(maxCaptureBytes: number) {
    this.capture = new BoundedCapture(maxCaptureBytes);
    this.parser = new SseParser(maxCaptureBytes);
  }

  get truncated(): boolean { return this.capture.truncated; }

  feed(chunk: string | Uint8Array): void {
    if (this.capture.truncated) return;
    this.capture.append(chunk);
    if (this.capture.truncated) return;
    for (const frame of this.parser.feed(chunk)) this.observe(frame);
  }

  end(): void {
    if (this.capture.truncated) return;
    for (const frame of this.parser.end()) this.observe(frame);
  }

  private observe(frame: SseFrame): void {
    if (!frame.data || frame.data === "[DONE]") return;
    let json: any;
    try { json = JSON.parse(frame.data); }
    catch { return; }

    if (typeof json.model === "string") this.model = json.model;
    if (json.usage) {
      const usage = extractUsage(frame.data);
      this.usageAvailable = usage !== null;
      if (usage) {
        this.inputTokens = usage.inputTokens;
        this.outputTokens = usage.outputTokens;
      }
    }
    for (const choice of json.choices ?? []) {
      const delta = choice?.delta ?? {};
      if (typeof delta.content === "string") this.content += delta.content;
      for (const [fallbackIndex, part] of (delta.tool_calls ?? []).entries()) {
        const index = Number.isInteger(part?.index) ? part.index : fallbackIndex;
        const current = this.tools.get(index) ?? {
          id: "",
          type: "function" as const,
          function: { name: "", arguments: "" },
        };
        if (typeof part?.id === "string") current.id = part.id;
        if (typeof part?.function?.name === "string") current.function.name += part.function.name;
        if (typeof part?.function?.arguments === "string") current.function.arguments += part.function.arguments;
        this.tools.set(index, current);
      }
    }
  }

  result(): ObservedOpenAIStream {
    this.end();
    return {
      content: this.content,
      toolCalls: [...this.tools.entries()].sort(([a], [b]) => a - b).map(([, value]) => value),
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      truncated: this.capture.truncated,
      raw: this.capture.text(),
      model: this.model,
      usageAvailable: this.usageAvailable && !this.capture.truncated,
    };
  }
}
