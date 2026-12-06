import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export type LogLevel = "info" | "warn" | "error";
export interface DiagnosticLogger {
  log(level: LogLevel, event: string, details?: unknown): void;
}

const sensitiveKey = /token|password|passwd|secret|cookie|authorization|headers|sourceUrl|directUrl/i;

function redactText(value: string): string {
  let text = value.replace(/https?:\/\/[^\s<>"'`]+/gi, raw => {
    try { return `${new URL(raw).origin}/[oculto]`; } catch { return "[URL oculta]"; }
  });
  text = text.replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer [oculto]");
  text = text.replace(/\b(?:set-cookie|cookie)\s*[:=][^\r\n]*/gi, "cookie=[oculto]");
  text = text.replace(/(["']?\b(?:[a-z]*token|password|passwd|secret|authorization)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[oculto]");
  for (const directory of [process.env.USERPROFILE, process.env.HOME]) {
    if (directory) text = text.split(directory).join("[usuario]");
  }
  return text.slice(0, 8000);
}

export function sanitize(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactText(value);
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object") return redactText(String(value));
  if (depth > 6) return "[profundidad limitada]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (value instanceof Error) {
    const error = value as Error & { code?: unknown; status?: unknown };
    return sanitize({ name: error.name, message: error.message, code: error.code, status: error.status, stack: error.stack, cause: error.cause }, depth + 1, seen);
  }
  if (Array.isArray(value)) return value.slice(0, 50).map(item => sanitize(item, depth + 1, seen));
  return Object.fromEntries(Object.entries(value).slice(0, 50).map(([key, item]) => [
    key, sensitiveKey.test(key) ? "[oculto]" : sanitize(item, depth + 1, seen)
  ]));
}

export class FileLogger implements DiagnosticLogger {
  private file?: string;
  private bytes = 0;
  private failureReported = false;
  private readonly session = randomUUID();

  constructor(private readonly maxBytes = 5 * 1024 * 1024, private readonly backups = 3) {}

  init(directory: string): boolean {
    try {
      mkdirSync(directory, { recursive: true });
      this.file = path.join(directory, "nexo.log");
      this.bytes = existsSync(this.file) ? statSync(this.file).size : 0;
      return true;
    } catch (error) {
      this.reportFailure(error);
      return false;
    }
  }

  // Events are infrequent; synchronous append also preserves the last error
  // before an unexpected exit. Logging failures must never stop a download.
  log(level: LogLevel, event: string, details?: unknown): void {
    if (!this.file) return;
    try {
      const entry = { time: new Date().toISOString(), session: this.session, level, event: redactText(event), details: sanitize(details) };
      let line = JSON.stringify(entry) + "\n";
      if (Buffer.byteLength(line) > this.maxBytes) {
        line = JSON.stringify({ ...entry, details: { truncated: true } }) + "\n";
      }
      const length = Buffer.byteLength(line);
      if (this.bytes + length > this.maxBytes && this.bytes > 0) {
        for (let index = this.backups; index >= 1; index--) {
          const source = index === 1 ? this.file : `${this.file}.${index - 1}`;
          const destination = `${this.file}.${index}`;
          if (existsSync(source)) {
            rmSync(destination, { force: true });
            renameSync(source, destination);
          }
        }
        this.bytes = 0;
      }
      appendFileSync(this.file, line, "utf8");
      this.bytes += length;
    } catch (error) {
      this.reportFailure(error);
    }
  }

  private reportFailure(error: unknown): void {
    if (this.failureReported) return;
    this.failureReported = true;
    process.stderr.write(`No se pudo escribir el registro de NexoDescargas: ${String(sanitize(error))}\n`);
  }
}

export const diagnostics = new FileLogger();

export function captureConsoleErrors(): void {
  for (const level of ["warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      diagnostics.log(level, `console.${level}`, args);
      original(...args);
    };
  }
}
