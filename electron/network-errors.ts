const chromiumTransientErrors = new Set([
  "ERR_CONNECTION_RESET", "ERR_CONNECTION_CLOSED", "ERR_CONNECTION_ABORTED",
  "ERR_CONNECTION_REFUSED", "ERR_CONNECTION_TIMED_OUT", "ERR_TIMED_OUT",
  "ERR_NETWORK_CHANGED", "ERR_INTERNET_DISCONNECTED", "ERR_NAME_NOT_RESOLVED",
  "ERR_NAME_RESOLUTION_FAILED", "ERR_ADDRESS_UNREACHABLE", "ERR_NETWORK_IO_SUSPENDED",
  "ERR_EMPTY_RESPONSE", "ERR_CONTENT_LENGTH_MISMATCH", "ERR_INCOMPLETE_CHUNKED_ENCODING",
  "ERR_HTTP2_PROTOCOL_ERROR", "ERR_HTTP2_PING_FAILED", "ERR_QUIC_PROTOCOL_ERROR"
]);

export function isTransientNetworkError(error: unknown): boolean {
  let current = error;
  const seen = new Set<unknown>();
  while (current && !seen.has(current) && seen.size < 8) {
    seen.add(current);
    const details = current as { code?: unknown; message?: unknown; cause?: unknown };
    const text = typeof current === "string" ? current : `${details.code || ""} ${details.message || ""}`;
    const chromiumCode = text.match(/\bERR_[A-Z0-9_]+\b/)?.[0];
    if (chromiumCode && chromiumTransientErrors.has(chromiumCode)) return true;
    if (/\b(?:ECONN\w*|ETIMEDOUT|ENET\w*|EHOSTUNREACH|EAI_AGAIN|UND_ERR_\w*)\b|fetch failed|socket|network ?error|network request failed/i.test(text)) return true;
    current = details.cause;
  }
  return false;
}
