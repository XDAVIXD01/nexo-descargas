import { createWriteStream, existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { finished } from "node:stream/promises";
import type { AddResult, DownloadItem, Settings } from "./types.js";
import { JsonStore } from "./store.js";
import { BrowserVerificationRequiredError, extractSupportedUrls, resolveLink, supportsUrl, unwrapUrl } from "./resolvers.js";
import { fetch } from "./http-client.js";
import { expandGofile, isGofile, getGofileBlock, invalidateGofile, retryGofile, noteGofileFailure, restoreGofileWait } from "./gofile.js";
import { GofileError, gofileError } from "./gofile-client.js";
import { diagnostics, type DiagnosticLogger } from "./logger.js";
import { isTransientNetworkError } from "./network-errors.js";

class DownloadHttpError extends Error {
  constructor(readonly status: number) {
    super(`El servidor respondió ${status}`);
  }
}

class TransientDownloadError extends Error {}

function uniquePath(directory: string, name: string, current?: string): string {
  const base = path.join(directory, name);
  if (current === base || !existsSync(base)) return base;
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  for (let i = 2; ; i++) {
    const candidate = path.join(directory, `${stem} (${i})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
}

export class DownloadManager extends EventEmitter {
  private controllers = new Map<string, AbortController>();
  private retryTimers = new Map<string, NodeJS.Timeout>();
  private pumping = false;
  private gofileWakeTimer?: NodeJS.Timeout;

  constructor(private readonly store: JsonStore, private readonly logger: DiagnosticLogger = diagnostics) {
    super();
  }

  snapshot(): { downloads: DownloadItem[]; settings: Settings } {
    return {
      downloads: this.store.downloads.map(item => ({ ...item })),
      settings: { ...this.store.settings }
    };
  }

  async add(rawText: string): Promise<AddResult> {
    const rawUrls = [...new Set(rawText.match(/https?:\/\/[^\s<>"')\]]+/gi) || [])];
    const urls = extractSupportedUrls(rawText);
    const result: AddResult = { added: 0, rejected: [] };
    const addedItems: DownloadItem[] = [];
    for (const rawUrl of rawUrls) {
      const normalized = unwrapUrl(rawUrl).replace(/[),.;\]]+$/g, "");
      if (!supportsUrl(normalized)) result.rejected.push({ url: rawUrl, reason: "Sitio no compatible" });
    }
    const candidates: Array<{ sourceUrl: string; resolved?: Awaited<ReturnType<typeof resolveLink>> }> = [];
    for (const sourceUrl of urls) {
      if (isGofile(sourceUrl)) {
        try {
          const files = await expandGofile(sourceUrl);
          candidates.push(...files.map(resolved => ({ sourceUrl: resolved.sourceUrl, resolved })));
        } catch (error: any) {
          this.logger.log("error", "folder.inspect.failed", { host: "GoFile", error });
          result.rejected.push({ url: sourceUrl, reason: error?.message || "No se pudo consultar GoFile" });
        }
      } else candidates.push({ sourceUrl });
    }
    for (const { sourceUrl, resolved } of candidates) {
      if (this.store.downloads.some(item => item.sourceUrl === sourceUrl && item.status !== "cancelled")) {
        result.rejected.push({ url: sourceUrl, reason: "El enlace ya está en la lista" });
        continue;
      }
      const item: DownloadItem = {
        id: randomUUID(),
        sourceUrl,
        name: resolved?.fileName || "Consultando archivo…",
        host: resolved?.host || new URL(sourceUrl).hostname,
        totalBytes: resolved?.size,
        status: resolved ? "queued" : "checking",
        downloadedBytes: 0,
        speed: 0,
        addedAt: Date.now()
      };
      this.store.downloads.push(item);
      this.logItem("info", "download.added", item);
      if (!resolved) addedItems.push(item);
      result.added++;
    }
    this.changed();
    addedItems.forEach(item => void this.inspect(item));
    this.logger.log("info", "queue.add", { added: result.added, rejected: result.rejected.map(entry => ({ reason: entry.reason })) });
    if (this.store.settings.startAutomatically) void this.pump();
    return result;
  }

  async start(id: string): Promise<void> {
    const item = this.find(id);
    if (!item || item.status === "completed" || item.status === "downloading") return;
    if (isGofile(item.sourceUrl)) retryGofile();
    this.clearRetry(id);
    this.logItem("info", "download.start.requested", item);
    item.status = "queued";
    item.error = undefined;
    this.changed();
    await this.pump();
  }

  pause(id: string): void {
    const item = this.find(id);
    if (!item) return;
    this.logItem("info", "download.pause.requested", item);
    this.controllers.get(id)?.abort();
    this.clearRetry(id);
    if (item.status !== "completed") item.status = "paused";
    item.speed = 0;
    item.waitingForHost = undefined;
    item.retryAt = undefined;
    this.changed();
    void this.pump();
  }

  async retry(id: string): Promise<void> {
    const item = this.find(id);
    if (!item) return;
    this.logItem("info", "download.retry.requested", item);
    if (isGofile(item.sourceUrl)) retryGofile();
    this.clearRetry(id);
    item.status = "queued";
    item.error = undefined;
    item.directUrl = undefined;
    item.retryAttempt = 0;
    item.retryAt = undefined;
    this.changed();
    await this.pump();
  }

  async remove(id: string, deleteFile = false): Promise<void> {
    const index = this.store.downloads.findIndex(item => item.id === id);
    if (index < 0) return;
    const [item] = this.store.downloads.splice(index, 1);
    this.logItem("info", "download.removed", item, { deleteFile });
    this.controllers.get(id)?.abort();
    this.clearRetry(id);
    if (deleteFile && item.savePath) await fs.rm(item.savePath, { force: true }).catch(() => undefined);
    this.changed();
    void this.pump();
  }

  async clearCompleted(): Promise<void> {
    for (let i = this.store.downloads.length - 1; i >= 0; i--) {
      if (this.store.downloads[i].status === "completed") this.store.downloads.splice(i, 1);
    }
    this.changed();
  }

  reorder(id: string, targetId: string, after = false): void {
    if (id === targetId) return;
    const fromIndex = this.store.downloads.findIndex(item => item.id === id);
    if (fromIndex < 0) return;
    const [item] = this.store.downloads.splice(fromIndex, 1);
    const targetIndex = this.store.downloads.findIndex(value => value.id === targetId);
    if (targetIndex < 0) {
      this.store.downloads.splice(fromIndex, 0, item);
      return;
    }
    this.store.downloads.splice(targetIndex + (after ? 1 : 0), 0, item);
    this.changed();
  }

  updateSettings(patch: Partial<Settings>): Settings {
    const settings = this.store.setSettings(patch);
    this.logger.log("info", "settings.saved", {
      concurrentDownloads: settings.concurrentDownloads, speedLimitKbps: settings.speedLimitKbps,
      startAutomatically: settings.startAutomatically, directoryChanged: Boolean(patch.downloadDirectory)
    });
    void this.pump();
    this.changed();
    return settings;
  }

  resumePending(): void {
    for (const item of this.store.downloads) this.logItem("info", "download.restored", item, { interrupted: Boolean(item.resumeOnLaunch), previousError: item.error });
    for (const item of this.store.downloads) {
      if (item.status === "queued" && item.retryAttempt && isTransientNetworkError(item.error)) item.error = undefined;
      if (!isGofile(item.sourceUrl)) continue;
      if (item.status === "queued" && item.retryAt && item.retryAt > Date.now()) restoreGofileWait(item.retryAt, item.error);
      if (item.status === "error" && item.error) {
        const mapped = gofileError(item.error);
        if (mapped.code !== "GOFILE_ACCESS") item.error = mapped.message;
      }
    }
    if (this.store.settings.startAutomatically) {
      for (const item of this.store.downloads) {
        if (item.status === "error" && (isTransientNetworkError(item.error) || (isGofile(item.sourceUrl) && gofileError(item.error).retryable))) {
          this.logItem("info", "download.network-error.recovered", item);
          item.status = "queued";
          item.error = undefined;
          item.directUrl = undefined;
          item.retryAt = undefined;
        }
      }
    }
    const wasInterrupted = this.store.downloads.some(item => item.resumeOnLaunch);
    this.store.downloads.forEach(item => { item.resumeOnLaunch = undefined; });
    if (this.store.settings.startAutomatically || wasInterrupted) void this.pump();
  }

  private find(id: string): DownloadItem | undefined {
    return this.store.downloads.find(item => item.id === id);
  }

  private logItem(level: "info" | "warn" | "error", event: string, item: DownloadItem, extra: Record<string, unknown> = {}): void {
    this.logger.log(level, event, {
      id: item.id, name: item.name, host: item.host, status: item.status,
      downloadedBytes: item.downloadedBytes, totalBytes: item.totalBytes, ...extra
    });
  }

  private changed(): void {
    this.store.schedule();
    this.emit("changed", this.snapshot());
  }

  private clearRetry(id: string): void {
    const timer = this.retryTimers.get(id);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(id);
  }

  private isRetryable(error: any): boolean {
    if (error instanceof GofileError) return error.retryable;
    if (error instanceof DownloadHttpError) {
      return [401, 403, 408, 409, 425, 429].includes(error.status) || error.status >= 500;
    }
    if (error instanceof TransientDownloadError) return true;
    return isTransientNetworkError(error);
  }

  private queueRetry(item: DownloadItem, error: any): void {
    const attempt = (item.retryAttempt || 0) + 1;
    const delaySeconds = Math.max(Math.min(60, 5 * 2 ** Math.min(attempt - 1, 4)), error instanceof GofileError ? Math.ceil(error.retryAfterMs / 1000) : 0);
    item.retryAttempt = attempt;
    item.retryAt = Date.now() + delaySeconds * 1000;
    item.status = "retrying";
    item.error = `${error?.message || "Fallo de red"}. Reintentando automáticamente`;
    this.logItem("warn", "download.retry.scheduled", item, { attempt, delaySeconds, error });
    this.clearRetry(item.id);
    const timer = setTimeout(() => {
      this.retryTimers.delete(item.id);
      if (!this.find(item.id) || item.status !== "retrying") return;
      item.status = "queued";
      item.retryAt = undefined;
      item.directUrl = undefined;
      item.error = undefined;
      this.logItem("info", "download.retry.ready", item);
      this.changed();
      void this.pump();
    }, delaySeconds * 1000);
    this.retryTimers.set(item.id, timer);
  }

  private async inspect(item: DownloadItem): Promise<void> {
    try {
      const resolved = await resolveLink(item.sourceUrl);
      if (!this.find(item.id)) return;
      Object.assign(item, {
        directUrl: resolved.directUrl,
        name: resolved.fileName,
        host: resolved.host,
        totalBytes: resolved.size,
        status: "queued" as const,
        error: undefined
      });
      this.logItem("info", "download.metadata", item);
    } catch (error: any) {
      if (!this.find(item.id)) return;
      this.logItem("error", "download.inspect.failed", item, { error });
      if (error instanceof BrowserVerificationRequiredError && error.resolved) {
        const resolved = error.resolved;
        Object.assign(item, {
          directUrl: resolved.directUrl,
          name: resolved.fileName,
          host: resolved.host,
          totalBytes: resolved.size
        });
      }
      item.status = "error";
      item.error = `No se pudieron consultar los datos: ${error?.message || "error desconocido"}`;
    }
    this.changed();
    if (this.store.settings.startAutomatically && item.status === "queued") void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      clearTimeout(this.gofileWakeTimer);
      const blocked = getGofileBlock();
      let waiting = false;
      let updated = false;
      for (const item of this.store.downloads) {
        if (item.status !== "queued" || !isGofile(item.sourceUrl)) continue;
        if (blocked) {
          waiting = true;
          if (!item.waitingForHost || item.error !== blocked.error.message) updated = true;
          item.waitingForHost = true;
          item.error = blocked.error.message;
          item.retryAt = Number.isFinite(blocked.until) ? blocked.until : undefined;
        } else if (item.waitingForHost) {
          item.waitingForHost = undefined;
          item.error = undefined;
          item.retryAt = undefined;
          updated = true;
        }
      }
      if (waiting && blocked && Number.isFinite(blocked.until)) {
        this.gofileWakeTimer = setTimeout(() => void this.pump(), Math.max(100, blocked.until - Date.now()));
      }
      if (updated) this.changed();
      while (true) {
        // A partial transfer keeps its slot during a short retry delay. Do not
        // start the next multi-GB file and leave the interrupted file behind.
        // Host-wide cooldowns still allow downloads from other sites.
        const reserved = this.store.downloads.filter(item => item.status === "retrying"
          && item.downloadedBytes > 0 && this.retryTimers.has(item.id)
          && !this.controllers.has(item.id) && !(isGofile(item.sourceUrl) && getGofileBlock())).length;
        const active = this.controllers.size + reserved;
        const slots = Math.max(0, this.store.settings.concurrentDownloads - active);
        if (!slots) break;
        const next = this.store.downloads.filter(item => item.status === "queued" && !this.controllers.has(item.id)
          && !(isGofile(item.sourceUrl) && getGofileBlock())).slice(0, slots);
        if (!next.length) break;
        next.forEach(item => void this.run(item).finally(() => void this.pump()));
        break;
      }
    } finally {
      this.pumping = false;
    }
  }

  private async run(item: DownloadItem): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(item.id, controller);
    let output: ReturnType<typeof createWriteStream> | undefined;
    let outputError: Error | undefined;
    try {
      item.status = "resolving";
      item.error = undefined;
      item.retryAt = undefined;
      item.waitingForHost = undefined;
      this.logItem("info", "download.resolving", item, { attempt: (item.retryAttempt || 0) + 1 });
      this.changed();
      const resolved = await resolveLink(item.sourceUrl);
      if (controller.signal.aborted) return;
      Object.assign(item, {
        directUrl: resolved.directUrl,
        name: resolved.fileName,
        host: resolved.host,
        totalBytes: resolved.size || item.totalBytes
      });
      await fs.mkdir(this.store.settings.downloadDirectory, { recursive: true });
      item.savePath = uniquePath(this.store.settings.downloadDirectory, item.name, item.savePath);
      let existing = 0;
      try {
        existing = (await fs.stat(item.savePath)).size;
      } catch {}
      item.downloadedBytes = existing;
      this.logItem("info", "download.request", item, { resumeFrom: existing, server: new URL(resolved.directUrl).hostname });
      const headers: Record<string, string> = { ...(resolved.headers || {}) };
      if (existing > 0) headers.range = `bytes=${existing}-`;
      let response = await fetch(resolved.directUrl, {
        redirect: "follow",
        headers,
        signal: controller.signal
      });
      this.logItem("info", "download.response", item, {
        httpStatus: response.status, contentLength: response.headers.get("content-length"),
        contentRange: response.headers.get("content-range"), contentType: response.headers.get("content-type")
      });
      if (isGofile(item.sourceUrl)) {
        if ([401, 403].includes(response.status)) invalidateGofile(item.sourceUrl);
        if (response.status === 429) {
          const header = response.headers.get("retry-after");
          const wait = header ? (/^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()) : 0;
          const failure = gofileError({ httpStatus: 429 });
          if (Number.isFinite(wait)) failure.retryAfterMs = Math.max(failure.retryAfterMs, wait);
          await response.body?.cancel();
          throw noteGofileFailure(failure);
        }
      }
      if (response.status === 416 && item.totalBytes && existing >= item.totalBytes) {
        item.status = "completed";
        item.downloadedBytes = item.totalBytes;
        item.speed = 0;
        item.error = undefined;
        this.logItem("info", "download.completed", item, { alreadyOnDisk: true });
        return;
      }
      if (!response.ok && response.status !== 206) throw new DownloadHttpError(response.status);
      const contentLength = Number(response.headers.get("content-length")) || 0;
      const serverSupportsResume = existing > 0 && response.status === 206;
      let bytesToSkip = existing > 0 && response.status === 200 ? existing : 0;
      item.totalBytes = response.status === 206
        ? existing + contentLength || item.totalBytes
        : contentLength || item.totalBytes;
      item.recoveryBytesRemaining = bytesToSkip || undefined;
      item.status = bytesToSkip ? "recovering" : "downloading";
      this.logItem("info", "download.transfer.started", item, { serverSupportsResume, bytesToSkip });
      this.changed();

      output = createWriteStream(item.savePath, { flags: existing ? "a" : "w" });
      output.on("error", error => {
        outputError = error;
        controller.abort();
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("El servidor no entregó datos");
      const transferStartedAt = Date.now();
      let networkBytes = 0;
      let lastUiUpdate = transferStartedAt;
      let lastLogUpdate = transferStartedAt;
      let samples = [{ at: transferStartedAt, bytes: networkBytes }];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (controller.signal.aborted) throw new DOMException("Abortado", "AbortError");
        networkBytes += value.byteLength;
        let writable = value;
        if (!serverSupportsResume && bytesToSkip > 0) {
          const skipped = Math.min(bytesToSkip, writable.byteLength);
          bytesToSkip -= skipped;
          writable = writable.subarray(skipped);
          item.recoveryBytesRemaining = bytesToSkip || undefined;
          if (bytesToSkip === 0) {
            item.status = "downloading";
            this.changed();
          }
        }
        if (writable.byteLength > 0) {
          if (!output.write(writable)) await once(output, "drain", { signal: controller.signal });
          item.downloadedBytes += writable.byteLength;
        }
        const limit = this.store.settings.speedLimitKbps * 1024;
        if (limit > 0) {
          const expectedElapsed = (networkBytes / limit) * 1000;
          const delay = expectedElapsed - (Date.now() - transferStartedAt);
          if (delay > 1) await new Promise(resolve => setTimeout(resolve, delay));
        }
        const now = Date.now();
        if (now - lastLogUpdate >= 30_000) {
          this.logItem("info", "download.progress", item, { networkBytes, recoveryBytesRemaining: item.recoveryBytesRemaining });
          lastLogUpdate = now;
        }
        samples.push({ at: now, bytes: networkBytes });
        samples = samples.filter(sample => sample.at >= now - 5000);
        if (now - lastUiUpdate >= 1000) {
          const oldest = samples[0];
          const elapsed = now - oldest.at;
          item.speed = elapsed > 0 ? ((networkBytes - oldest.bytes) * 1000) / elapsed : 0;
          lastUiUpdate = now;
          this.changed();
        }
      }
      await new Promise<void>((resolve, reject) => {
        output!.once("error", reject);
        output!.end(resolve);
      });
      output = undefined;
      if (item.totalBytes && item.downloadedBytes < item.totalBytes) {
        throw new TransientDownloadError(
          `La conexión terminó antes de completar el archivo (${item.downloadedBytes} de ${item.totalBytes} bytes)`
        );
      }
      item.status = "completed";
      item.speed = 0;
      item.retryAttempt = 0;
      item.retryAt = undefined;
      item.recoveryBytesRemaining = undefined;
      item.error = undefined;
      if (!item.totalBytes) item.totalBytes = item.downloadedBytes;
      this.logItem("info", "download.completed", item);
    } catch (error: any) {
      if (output) {
        // Flush accepted chunks and wait for the handle to close before retrying
        // or reopening the partial file. A disk failure still stays permanent.
        const closed = finished(output, { cleanup: true }).catch(writeError => { outputError ||= writeError; });
        if (outputError || output.destroyed) output.destroy();
        else output.end();
        await closed;
        output = undefined;
        if (item.savePath) {
          try { item.downloadedBytes = (await fs.stat(item.savePath)).size; } catch {}
        }
      }
      if (outputError) {
        item.status = "error";
        item.error = `No se pudo escribir el archivo: ${outputError.message}`;
      } else if (error?.name === "AbortError" || controller.signal.aborted) {
        if (item.status !== "paused") item.status = "paused";
      } else if (this.isRetryable(error)) {
        this.queueRetry(item, error);
      } else {
        item.status = "error";
        item.error = error?.message || "Error desconocido";
      }
      item.speed = 0;
      this.logItem(item.status === "paused" ? "info" : "error", "download.interrupted", item, {
        error: outputError || error, retryable: this.isRetryable(error), retryScheduled: item.status === "retrying"
      });
    } finally {
      this.controllers.delete(item.id);
      this.changed();
    }
  }
}
