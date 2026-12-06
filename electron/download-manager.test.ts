import { describe, expect, it, vi } from "vitest";
import { expandGofile } from "./gofile.js";
import { DownloadManager } from "./download-manager.js";
import { JsonStore } from "./store.js";
import type { DownloadItem } from "./types.js";
import * as resolvers from "./resolvers.js";
import * as http from "./http-client.js";
import { FileLogger } from "./logger.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
  it("registra un corte de Electron con su avance y la decisión de reintentar", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "nexo-transfer-log-"));
    const logger = new FileLogger();
    logger.init(directory);
    const resolveSpy = vi.spyOn(resolvers, "resolveLink").mockResolvedValue({
      sourceUrl: "https://gofile.io/d/test", directUrl: "https://store.gofile.io/private?token=never-log-me",
      fileName: "test.rar", size: 1000, host: "GoFile"
    });
    const fetchSpy = vi.spyOn(http, "fetch").mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(128));
        setTimeout(() => controller.error(new Error("net::ERR_CONNECTION_RESET")), 30);
      }
    }), { headers: { "content-length": "1000" } }));
    try {
      const store = new JsonStore(path.join(directory, "state.json"), {
        downloadDirectory: directory, concurrentDownloads: 1, speedLimitKbps: 0, startAutomatically: false
      });
      store.schedule = () => undefined;
      store.downloads.push(item("transfer"));
      const manager = new DownloadManager(store, logger);
      const finished = new Promise<void>(resolve => manager.on("changed", state => {
        if (state.downloads[0].status === "error") resolve();
      }));
      await manager.start("transfer");
      await finished;
      const text = await readFile(path.join(directory, "nexo.log"), "utf8");
      const entries = text.trim().split("\n").map(line => JSON.parse(line));
      const interrupted = entries.find(entry => entry.event === "download.interrupted");
      expect(interrupted.details.downloadedBytes).toBe(128);
      expect(interrupted.details.error.message).toBe("net::ERR_CONNECTION_RESET");
      expect(interrupted.details.retryScheduled).toBe(false);
      expect(entries.some(entry => entry.event === "download.response" && entry.details.httpStatus === 200)).toBe(true);
      expect(text).not.toContain("never-log-me");
    } finally {
      resolveSpy.mockRestore();
      fetchSpy.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });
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
