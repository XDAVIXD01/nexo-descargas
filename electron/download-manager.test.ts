import { describe, expect, it, vi } from "vitest";
import { expandGofile } from "./gofile.js";
import { DownloadManager } from "./download-manager.js";
import { JsonStore } from "./store.js";
import type { DownloadItem } from "./types.js";
import * as resolvers from "./resolvers.js";
import * as http from "./http-client.js";
import { FileLogger } from "./logger.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

vi.mock("./gofile.js", async importOriginal => {
  const original = await importOriginal<typeof import("./gofile.js")>();
  return { ...original, expandGofile: vi.fn() };
});

const item = (id: string): DownloadItem => ({
  id,
  sourceUrl: `https://example.test/${id}`,
  name: id,
  host: "Prueba",
  status: "queued",
  downloadedBytes: 0,
  speed: 0,
  addedAt: 0
});

describe("carpetas GoFile", () => {
  function createManager() {
    const store = new JsonStore("work/gofile-test.json", {
      downloadDirectory: "work", concurrentDownloads: 1, speedLimitKbps: 0, startAutomatically: false
    });
    store.schedule = () => undefined;
    store.downloads.push(item("existente"));
    return { store, manager: new DownloadManager(store) };
  }

  it("añade cada archivo al final con metadatos y conserva el orden sin duplicar", async () => {
    vi.mocked(expandGofile).mockResolvedValue([1, 2].map(part => ({
      sourceUrl: `https://gofile.io/d/folder#file=file${part}`,
      directUrl: `https://store.gofile.io/download/file${part}`,
      fileName: `archivo.part0${part}.rar`, size: 1000 * part, host: "GoFile"
    })));
    const { store, manager } = createManager();
    expect(await manager.add("https://gofile.io/d/folder")).toEqual({ added: 2, rejected: [] });
    expect(store.downloads.map(file => file.name)).toEqual(["existente", "archivo.part01.rar", "archivo.part02.rar"]);
    expect(store.downloads.slice(1).map(file => [file.status, file.totalBytes])).toEqual([["queued", 1000], ["queued", 2000]]);
    expect((await manager.add("https://gofile.io/d/folder")).added).toBe(0);
    expect(store.downloads).toHaveLength(3);
  });

  it("explica los errores de acceso sin alterar la cola existente", async () => {
    vi.mocked(expandGofile).mockRejectedValue(new Error("GoFile: contenido privado"));
    const { store, manager } = createManager();
    expect(await manager.add("https://gofile.io/d/private")).toEqual({
      added: 0, rejected: [{ url: "https://gofile.io/d/private", reason: "GoFile: contenido privado" }]
    });
    expect(store.downloads.map(file => file.id)).toEqual(["existente"]);
  });
});

describe("diagnóstico de descarga", () => {
  it.each([true, false])("recupera errores guardados respetando inicio automático=%s y las pausas", async startAutomatically => {
    const directory = await mkdtemp(path.join(tmpdir(), "nexo-restart-retry-"));
    const payload = Uint8Array.from({ length: 1000 }, (_value, index) => index % 251);
    const file = path.join(directory, "test.rar");
    const settings = { downloadDirectory: directory, concurrentDownloads: 1, speedLimitKbps: 0, startAutomatically };
    const resolveSpy = vi.spyOn(resolvers, "resolveLink").mockResolvedValue({
      sourceUrl: "https://gofile.io/d/test", directUrl: "https://store.gofile.io/file",
      fileName: "test.rar", size: 1000, host: "GoFile"
    });
    const fetchSpy = vi.spyOn(http, "fetch").mockImplementation(async (_url, options) => {
      expect(new Headers(options?.headers).get("range")).toBe("bytes=128-");
      return new Response(payload.subarray(128), { status: 206, headers: { "content-length": "872", "content-range": "bytes 128-999/1000" } });
    });
    try {
      await writeFile(file, payload.subarray(0, 128));
      const original = new JsonStore(path.join(directory, "state.json"), settings);
      original.downloads.push(
        { ...item("network"), status: "error", savePath: file, downloadedBytes: 100, error: "net::ERR_CONNECTION_RESET" },
        { ...item("paused"), status: "paused" },
        { ...item("permanent"), status: "error", error: "El servidor respondió 404" }
      );
      await original.save();
      const restored = new JsonStore(path.join(directory, "state.json"), settings);
      await restored.load();
      restored.schedule = () => undefined;
      expect(restored.downloads[0].downloadedBytes).toBe(128);
      const manager = new DownloadManager(restored);
      const completed = new Promise<void>(resolve => manager.on("changed", state => {
        if (state.downloads[0].status === "completed") resolve();
      }));
      manager.resumePending();
      if (startAutomatically) {
        await completed;
        expect(await readFile(file)).toEqual(Buffer.from(payload));
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } else {
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(restored.downloads[0].status).toBe("error");
      }
      expect(restored.downloads[1].status).toBe("paused");
      expect(restored.downloads[2].status).toBe("error");
    } finally {
      resolveSpy.mockRestore();
      fetchSpy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reanuda automáticamente un corte de Electron desde el archivo parcial y lo registra", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "nexo-transfer-log-"));
    const logger = new FileLogger();
    logger.init(directory);
    const resolveSpy = vi.spyOn(resolvers, "resolveLink").mockResolvedValue({
      sourceUrl: "https://gofile.io/d/test", directUrl: "https://store.gofile.io/private?token=never-log-me",
      fileName: "test.rar", size: 1000, host: "GoFile"
    });
    const payload = Uint8Array.from({ length: 1000 }, (_value, index) => index % 251);
    const fetchSpy = vi.spyOn(http, "fetch")
      .mockImplementationOnce(async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(payload.subarray(0, 128));
          setTimeout(() => controller.error(new Error("net::ERR_CONNECTION_RESET")), 30);
        }
      }), { headers: { "content-length": "1000" } }))
      .mockImplementationOnce(async (_url, options) => {
        expect(new Headers(options?.headers).get("range")).toBe("bytes=128-");
        return new Response(payload.subarray(128), {
          status: 206, headers: { "content-length": "872", "content-range": "bytes 128-999/1000" }
        });
      });
    try {
      const store = new JsonStore(path.join(directory, "state.json"), {
        downloadDirectory: directory, concurrentDownloads: 1, speedLimitKbps: 0, startAutomatically: false
      });
      store.schedule = () => undefined;
      store.downloads.push(item("transfer"));
      const manager = new DownloadManager(store, logger);
      const finished = new Promise<void>(resolve => manager.on("changed", state => {
        if (state.downloads[0].status === "completed") resolve();
      }));
      await manager.start("transfer");
      await finished;
      const text = await readFile(path.join(directory, "nexo.log"), "utf8");
      const entries = text.trim().split("\n").map(line => JSON.parse(line));
      const interrupted = entries.find(entry => entry.event === "download.interrupted");
      expect(interrupted.details.downloadedBytes).toBe(128);
      expect(interrupted.details.error.message).toBe("net::ERR_CONNECTION_RESET");
      expect(interrupted.details.retryScheduled).toBe(true);
      expect(interrupted.details.retryable).toBe(true);
      expect(entries.some(entry => entry.event === "download.retry.scheduled" && entry.details.delaySeconds === 5)).toBe(true);
      expect(entries.some(entry => entry.event === "download.request" && entry.details.resumeFrom === 128)).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(resolveSpy).toHaveBeenCalledTimes(2);
      expect(await readFile(path.join(directory, "test.rar"))).toEqual(Buffer.from(payload));
      expect(store.downloads[0].downloadedBytes).toBe(1000);
      expect(entries.some(entry => entry.event === "download.response" && entry.details.httpStatus === 200)).toBe(true);
      expect(text).not.toContain("never-log-me");
    } finally {
      resolveSpy.mockRestore();
      fetchSpy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }, 15000);
});

describe("orden de la cola", () => {
  it("mueve un archivo antes o después de otro y conserva los demás", () => {
    const store = new JsonStore("work/reorder-test.json", {
      downloadDirectory: "work",
      concurrentDownloads: 1,
      speedLimitKbps: 0,
      startAutomatically: false
    });
    store.schedule = () => undefined;
    store.downloads.push(item("a"), item("b"), item("c"));
    const manager = new DownloadManager(store);

    manager.reorder("c", "a");
    expect(manager.snapshot().downloads.map(value => value.id)).toEqual(["c", "a", "b"]);

    manager.reorder("c", "b", true);
    expect(manager.snapshot().downloads.map(value => value.id)).toEqual(["a", "b", "c"]);
  });
});
