import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

export interface AuditRecord {
  version: 1;
  ts: string;
  session: string;
  requestId: string;
  attempt: number;
  stepBefore: number;
  stepAfter: number;
  status: "valid" | "invalid" | "tool-noop";
  committed: boolean;
  observation: string;
  stateBefore: Record<string, unknown>;
  statePatch: Record<string, unknown> | null;
  stateAfter: Record<string, unknown>;
  response: { content: string; toolCalls: unknown[] };
  errors: string[];
}

/** Opt-in diagnostic sidecar. Parent directories must be trusted. */
export class AuditLog {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.withFile(() => {}); // Fail unusable destinations before accepting requests.
  }

  private withFile(write: (fd: number) => void): void {
    let before;
    try { before = lstatSync(this.path); }
    catch (error: any) { if (error?.code !== "ENOENT") throw error; }
    if (before && (!before.isFile() || before.isSymbolicLink())) throw new Error("audit destination must be a regular file");
    const fd = openSync(this.path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || (before && (info.dev !== before.dev || info.ino !== before.ino))) throw new Error("audit destination changed or is not a regular file");
      write(fd);
    } finally { closeSync(fd); }
  }

  append(record: AuditRecord): void {
    const line = JSON.stringify(record) + "\n";
    this.withFile(fd => appendFileSync(fd, line, "utf8"));
  }
}
