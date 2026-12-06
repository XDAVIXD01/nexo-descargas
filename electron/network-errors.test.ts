import { describe, expect, it } from "vitest";
import { isTransientNetworkError } from "./network-errors.js";

describe("errores de red de Electron y Node", () => {
  it.each([
    "net::ERR_CONNECTION_RESET", "net::ERR_NETWORK_CHANGED", "net::ERR_INTERNET_DISCONNECTED",
    "net::ERR_CONNECTION_CLOSED", "net::ERR_TIMED_OUT", "net::ERR_NAME_NOT_RESOLVED",
    "net::ERR_CONTENT_LENGTH_MISMATCH", "net::ERR_INCOMPLETE_CHUNKED_ENCODING"
  ])("reconoce %s como recuperable", message => {
    expect(isTransientNetworkError(new Error(message))).toBe(true);
    expect(isTransientNetworkError(message)).toBe(true);
  });

  it("reconoce códigos y causas anidadas sin bucles", () => {
    expect(isTransientNetworkError({ code: "ECONNRESET" })).toBe(true);
    expect(isTransientNetworkError(new Error("request failed", { cause: new Error("net::ERR_CONNECTION_RESET") }))).toBe(true);
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(isTransientNetworkError(cyclic)).toBe(false);
  });

  it.each(["net::ERR_ABORTED", "net::ERR_CERT_DATE_INVALID", "net::ERR_ACCESS_DENIED", "ENOSPC", "EACCES", "HTTP 404", "GoFile: contenido privado"])("no reintenta automáticamente %s", message => {
    expect(isTransientNetworkError(new Error(message))).toBe(false);
  });
});
