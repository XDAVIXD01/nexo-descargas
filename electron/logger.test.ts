import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileLogger } from "./logger.js";

const directories: string[] = [];
function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "nexo-log-test-"));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("registro de diagnóstico", () => {
  it("conserva el error, su causa y registros anteriores al reiniciar", () => {
    const directory = temporaryDirectory();
    const first = new FileLogger();
    expect(first.init(directory)).toBe(true);
    const cause = Object.assign(new Error("socket closed"), { code: "ECONNRESET" });
    first.log("error", "download.interrupted", { id: "file-1", downloadedBytes: 396165067, error: new Error("net::ERR_CONNECTION_RESET", { cause }) });
    const second = new FileLogger();
    second.init(directory);
    second.log("info", "app.start");
    const entries = readFileSync(path.join(directory, "nexo.log"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(entries).toHaveLength(2);
    expect(entries[0].details.error.cause.code).toBe("ECONNRESET");
    expect(entries[0].details.error.message).toBe("net::ERR_CONNECTION_RESET");
    expect(entries[0].details.downloadedBytes).toBe(396165067);
    expect(entries[0].session).not.toBe(entries[1].session);
  });

  it("oculta URLs completas, credenciales, cabeceras y secretos dentro de errores", () => {
    const directory = temporaryDirectory();
    const logger = new FileLogger();
    logger.init(directory);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    logger.log("error", "test", {
      token: "secret-token", headers: { cookie: "secret-cookie" },
      nested: { password: "secret-password" },
      directUrl: "https://store.gofile.io/private-secret", cyclic,
      error: new Error('https://user:secret-user@example.test/private-path?token=query-secret Bearer bearer-secret accountToken=inline-secret {"password": "json-secret"}'),
      cookieMessage: "Cookie: accountToken=cookie-secret; other=second-cookie-secret"
    });
    const text = readFileSync(path.join(directory, "nexo.log"), "utf8");
    for (const secret of ["secret-token", "secret-cookie", "secret-password", "private-secret", "secret-user", "private-path", "query-secret", "bearer-secret", "inline-secret", "json-secret", "cookie-secret"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("https://example.test/[oculto]");
    expect(text).toContain("[circular]");
    expect(() => JSON.parse(text)).not.toThrow();
  });

  it("rota y limita el espacio conservando los eventos más recientes", () => {
    const directory = temporaryDirectory();
    const logger = new FileLogger(700, 2);
    logger.init(directory);
    for (let index = 0; index < 20; index++) logger.log("info", "download.progress", { index, text: "a".repeat(200) });
    const files = readdirSync(directory);
    expect(files.sort()).toEqual(["nexo.log", "nexo.log.1", "nexo.log.2"]);
    expect(readFileSync(path.join(directory, "nexo.log"), "utf8")).toContain('"index":19');
    expect(files.reduce((sum, file) => sum + Buffer.byteLength(readFileSync(path.join(directory, file))), 0)).toBeLessThanOrEqual(2100);
  });

  it("no interrumpe la aplicación si no puede escribir el log", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const directory = temporaryDirectory();
    const blocked = path.join(directory, "not-a-directory");
    writeFileSync(blocked, "test");
    const logger = new FileLogger();
    expect(logger.init(blocked)).toBe(false);
    expect(() => logger.log("error", "download.failed", new Error("test"))).not.toThrow();
  });
});
