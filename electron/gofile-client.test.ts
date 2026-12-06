import { describe, expect, it, vi } from "vitest";
import { GofileClient, gofileError } from "./gofile-client.js";

const root = "https://gofile.io/d/folder";
const files = ["a", "b"].map(id => ({
  sourceUrl: `${root}#file=${id}`, directUrl: `https://store.gofile.io/${id}`,
  fileName: `${id}.rar`, size: 1000, host: "GoFile", headers: { referer: root }
}));

function fixture(reader = vi.fn(async () => files)) {
  let time = 1_000_000;
  const sleep = vi.fn(async (ms: number) => { time += ms; });
  return { reader, sleep, advance: (ms: number) => { time += ms; }, client: new GofileClient(reader, () => time, sleep) };
}

describe("GoFile: consultas y límites compartidos", () => {
  it("resuelve varias partes concurrentes con una sola consulta de la carpeta", async () => {
    const { client, reader } = fixture();
    const [first, second] = await Promise.all([client.expand(`${root}#file=a`), client.expand(`${root}#file=b`)]);
    expect(first[0].fileName).toBe("a.rar");
    expect(second[0].fileName).toBe("b.rar");
    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledWith(root);
    first[0].headers!.referer = "changed";
    expect((await client.expand(root))[0].headers!.referer).toBe(root);
  });

  it("renueva al caducar o al invalidar un enlace, con separación entre consultas", async () => {
    const { client, reader, advance, sleep } = fixture();
    await client.expand(root);
    advance(15 * 60_000 + 1);
    await client.expand(`${root}#file=a`);
    client.invalidate(root);
    await client.expand(`${root}#file=b`);
    expect(reader).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledWith(3000);
  });

  it("un límite impide consultar cualquier otra carpeta y el clic no evita la espera", async () => {
    const { client, reader, advance } = fixture();
    reader.mockRejectedValueOnce(gofileError("error-rateLimit"));
    await expect(client.expand(root)).rejects.toMatchObject({ code: "GOFILE_RATE_LIMIT", retryAfterMs: 120_000 });
    client.manualRetry();
    await expect(client.expand("https://gofile.io/d/other")).rejects.toMatchObject({ code: "GOFILE_RATE_LIMIT" });
    expect(reader).toHaveBeenCalledTimes(1);
    advance(120_001);
    await client.expand(root);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it("aumenta la espera si GoFile sigue limitando consultas", async () => {
    const { client, reader, advance } = fixture();
    reader.mockRejectedValue(gofileError("error-rateLimit"));
    await expect(client.expand(root)).rejects.toMatchObject({ retryAfterMs: 120_000 });
    advance(120_001);
    await expect(client.expand(root)).rejects.toMatchObject({ retryAfterMs: 240_000 });
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it("un requisito Premium detiene nuevas consultas hasta reintento explícito", async () => {
    const { client, reader } = fixture();
    reader.mockRejectedValueOnce(gofileError("error-notPremium"));
    await expect(client.expand(root)).rejects.toMatchObject({ code: "GOFILE_PREMIUM", retryable: false });
    await expect(client.expand(`${root}#file=b`)).rejects.toMatchObject({ code: "GOFILE_PREMIUM" });
    expect(reader).toHaveBeenCalledTimes(1);
    client.manualRetry();
    await client.expand(root);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it("clasifica los módulos de la web como temporales y recupera errores guardados", () => {
    const temporary = gofileError(new Error("Failed to fetch dynamically imported module: https://gofile.io/js/accounts/accountService.js"));
    expect(temporary).toMatchObject({ code: "GOFILE_WEB_UNAVAILABLE", retryAfterMs: 60_000, retryable: true });
    expect(gofileError(temporary.message).retryable).toBe(true);
    expect(gofileError("GoFile: error-rateLimit").retryable).toBe(true);
    expect(gofileError("GoFile: error-notPremium").retryable).toBe(false);
    expect(gofileError("error-notFound").retryable).toBe(false);
  });

  it("conserva una espera guardada y no la prolonga al reiniciar", async () => {
    const { client, reader, advance } = fixture();
    client.restoreWait(1_030_000, "GoFile: error-rateLimit");
    await expect(client.expand(root)).rejects.toMatchObject({ code: "GOFILE_RATE_LIMIT", retryAfterMs: 30_000 });
    expect(reader).not.toHaveBeenCalled();
    advance(30_001);
    await client.expand(root);
    expect(reader).toHaveBeenCalledTimes(1);
  });
});
