import type { ResolvedLink } from "./types.js";
import { isTransientNetworkError } from "./network-errors.js";

export class GofileError extends Error {
  constructor(readonly code: string, message: string, readonly retryable: boolean, public retryAfterMs = 0, cause?: unknown) {
    super(message, { cause });
  }
}

export function gofileError(error: unknown): GofileError {
  if (error instanceof GofileError) return error;
  const detail = error as { message?: string; code?: string; apiStatus?: string; httpStatus?: number };
  const text = typeof error === "string" ? error : [detail?.apiStatus, detail?.code, detail?.message].filter(Boolean).join(" ");
  if (/error-rateLimit|GOFILE_RATE_LIMIT|ha limitado las consultas|HTTP 429/i.test(text) || detail?.httpStatus === 429) {
    return new GofileError("GOFILE_RATE_LIMIT", "GoFile ha limitado las consultas. Nexo esperará antes de reintentar.", true, 120_000, error);
  }
  if (/error-notPremium|GOFILE_PREMIUM|solicita una cuenta Premium/i.test(text)) {
    return new GofileError("GOFILE_PREMIUM", "GoFile solicita una cuenta Premium para esta consulta. Revisa el acceso en GoFile y pulsa reintentar.", false, 0, error);
  }
  if (/dynamically imported module|Website token generator unavailable|appExpired|No se pudo iniciar la sesión|GOFILE_WEB_UNAVAILABLE|componentes de GoFile/i.test(text)) {
    return new GofileError("GOFILE_WEB_UNAVAILABLE", "No se pudieron cargar los componentes de GoFile. Se reintentará tras una espera.", true, 60_000, error);
  }
  if (isTransientNetworkError(error) || /tardó demasiado|Network error|GOFILE_NETWORK|conexión con GoFile falló/i.test(text)) {
    return new GofileError("GOFILE_NETWORK", "La conexión con GoFile falló. Se reintentará tras una espera.", true, 30_000, error);
  }
  return new GofileError("GOFILE_ACCESS", `GoFile: ${detail?.message || text || "no se pudo consultar el contenido"}`, false, 0, error);
}

export function gofileSource(sourceUrl: string): { root: string; selected: string | null } {
  const url = new URL(sourceUrl);
  const id = url.pathname.match(/^\/d\/([A-Za-z0-9-]+)\/?$/)?.[1];
  const selected = new URLSearchParams(url.hash.slice(1)).get("file");
  if (!id || !["gofile.io", "www.gofile.io"].includes(url.hostname) || (selected && !/^[A-Za-z0-9-]+$/.test(selected))) {
    throw new GofileError("GOFILE_URL", "GoFile: usa un enlace https://gofile.io/d/…", false);
  }
  return { root: `https://gofile.io/d/${id}`, selected };
}

export class GofileClient {
  private pending: Promise<unknown> = Promise.resolve();
  private cache = new Map<string, { at: number; files: ResolvedLink[] }>();
  private block?: { until: number; error: GofileError };
  private lastQuery = -Infinity;
  private failures = 0;

  constructor(
    private readonly reader: (root: string) => Promise<ResolvedLink[]>,
    private readonly now = Date.now,
    private readonly sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
  ) {}

  getBlock(): { until: number; error: GofileError } | undefined {
    if (this.block && this.block.until <= this.now()) this.block = undefined;
    return this.block;
  }

  invalidate(sourceUrl: string): void { this.cache.delete(gofileSource(sourceUrl).root); }

  restoreWait(until: number, error: unknown): void {
    const mapped = gofileError(error);
    if (until > this.now() && mapped.retryable) {
      this.block = { until: Math.max(this.block?.until || 0, until), error: mapped };
    }
  }

  manualRetry(): void {
    // A click must not override a server cooldown. Premium/access changes may
    // be checked again only after the user explicitly requests it.
    if (this.block?.until === Infinity) this.block = undefined;
  }

  noteFailure(error: unknown): GofileError {
    const mapped = gofileError(error);
    if (mapped.retryable) {
      this.failures++;
      mapped.retryAfterMs = Math.max(mapped.retryAfterMs, Math.min(900_000, mapped.retryAfterMs * 2 ** Math.min(this.failures - 1, 4)));
      this.block = { until: Math.max(this.block?.until || 0, this.now() + mapped.retryAfterMs), error: mapped };
    } else if (mapped.code === "GOFILE_PREMIUM") {
      this.block = { until: Infinity, error: mapped };
    }
    return mapped;
  }

  expand(sourceUrl: string): Promise<ResolvedLink[]> {
    const task = this.pending.catch(() => undefined).then(async () => {
      const { root, selected } = gofileSource(sourceUrl);
      const blocked = this.getBlock();
      if (blocked) throw new GofileError(blocked.error.code, blocked.error.message, blocked.error.retryable, Math.max(0, blocked.until - this.now()));
      let entry = this.cache.get(root);
      if (!entry || this.now() - entry.at > 15 * 60_000) {
        const delay = 3000 - (this.now() - this.lastQuery);
        if (delay > 0) await this.sleep(delay);
        // Another source (e.g. a download response) may impose a wait while
        // this operation is queued or sleeping.
        const waiting = this.getBlock();
        if (waiting) throw new GofileError(waiting.error.code, waiting.error.message, waiting.error.retryable, Math.max(0, waiting.until - this.now()));
        this.lastQuery = this.now();
        try {
          entry = { at: this.now(), files: await this.reader(root) };
          this.cache.set(root, entry);
          if (this.cache.size > 10) this.cache.delete(this.cache.keys().next().value!);
          this.failures = 0;
        } catch (error) { throw this.noteFailure(error); }
      }
      const files = selected ? entry.files.filter(file => new URLSearchParams(new URL(file.sourceUrl).hash.slice(1)).get("file") === selected) : entry.files;
      if (!files.length) throw new GofileError("GOFILE_NOT_FOUND", "GoFile: el archivo ya no aparece en la carpeta compartida.", false);
      return files.map(file => ({ ...file, headers: { ...file.headers } }));
    });
    this.pending = task;
    return task;
  }
}
