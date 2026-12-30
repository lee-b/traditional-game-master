// The guarded fetch every custom text backend goes through, shared by the
// Chat Completions client (src/lib/model-client.ts) and the Responses client
// (src/lib/openai-responses.ts).
//
// SECURITY: a campaign picks its own backend URL, so whatever answers there
// is not trusted, the same reasoning as src/lib/comfyui.ts. A redirect is
// followed only to the same host and only when it keeps the request whole
// (307 or 308, never down to http), so a reverse proxy's https upgrade or a
// moved path still works while an answer cannot steer the server's request
// to another address. Every body is read under a ceiling: a reply is
// kilobytes, a long streamed one a few megabytes.
export const MAX_BACKEND_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_BACKEND_STREAM_BYTES = 64 * 1024 * 1024;
export const MAX_BACKEND_ERROR_BYTES = 64 * 1024;
const MAX_BACKEND_REDIRECTS = 3;

export class BackendRefusal extends Error {}

// A request whose connection dropped before the backend said anything:
// the pooled keep-alive socket was closed by the other side (a local
// llama-server or Ollama idles its connections out, Node's own servers
// after five seconds) in the same instant the request was written to it.
// Nothing was answered, so asking again on a fresh socket is the right
// move; a refusal, a timeout (the caller's signal) or a body that failed
// mid-read is not retried.
const DROPPED_CODES = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

export function connectionDropped(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const { code, message, cause } = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof code === "string" && DROPPED_CODES.has(code)) {
      return true;
    }
    if (typeof message === "string" && /other side closed|socket hang up/i.test(message)) {
      return true;
    }
    current = cause;
  }
  return false;
}

// Why a request never got an answer, in the words the table and the
// server log can use. The error undici throws is "fetch failed" with the
// real cause buried under it, so every branch here walks the cause chain.
// `code` is the bare Node/undici code for the log; `reason` is a sentence
// for the notice that never quotes the error itself (an error can name
// internal hosts).
export interface TransportFailure {
  code: string;
  reason: string;
}

const TRANSPORT_REASONS: Array<[RegExp, string]> = [
  [/^ECONNREFUSED$/, "Nothing is listening at that address (connection refused)."],
  [/^(ENOTFOUND|EAI_AGAIN|EAI_FAIL|EAI_NONAME)$/, "The host name could not be resolved (DNS)."],
  [/^(UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT)$/, "The connection attempt timed out before the server answered."],
  [/^(ECONNRESET|EPIPE|UND_ERR_SOCKET)$/, "The connection was closed before the server answered."],
  [/^(EHOSTUNREACH|ENETUNREACH|ENETDOWN)$/, "The network route to that host is down."],
  [/^(CERT_|ERR_TLS_|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|ERR_SSL_|EPROTO$)/, "The TLS certificate or handshake was rejected."],
  [/^ERR_INVALID_URL$/, "The URL is not valid."],
];

export function describeTransportFailure(error: unknown): TransportFailure {
  let current: unknown = error;
  let code = "";
  let sawTls = false;
  for (let depth = 0; current && depth < 6; depth += 1) {
    const { code: found, message, cause } = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof found === "string" && found && !code) code = found;
    if (typeof message === "string" && /certificate|tls|ssl/i.test(message)) sawTls = true;
    current = cause;
  }
  if (!code && sawTls) code = "TLS";
  for (const [pattern, reason] of TRANSPORT_REASONS) {
    if (pattern.test(code)) return { code, reason };
  }
  if (sawTls) return { code: code || "TLS", reason: "The TLS certificate or handshake was rejected." };
  return { code: code || "unknown", reason: "" };
}

// A busy backend (a shared inference server at its concurrency limit says
// 429, or 503 with a Retry-After) is asked again, not reported: the turn
// waits its place in line as the server asks and the table only sees the GM
// thinking. A 429 that says the account is out of credit or quota is not
// busy, and is handed back at once. The wait is bounded, and it gives way to
// the caller's signal (Stop, a rewind, the request's own timeout).
export const BACKEND_BUSY_PATIENCE_MS = 30 * 60_000;
const BUSY_FIRST_WAIT_MS = 2_000;
const BUSY_LONGEST_WAIT_MS = 20_000;
const BUSY_LONGEST_ASKED_MS = 60_000;
const OUT_OF_CREDIT = /insufficient[_ ]quota|billing|credit|exceeded your current quota|payment/i;

// How long a Retry-After header asks for, in milliseconds: a number of
// seconds or an HTTP date. Null when it asks for nothing usable.
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  const value = header?.trim();
  if (!value) return null;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(Number(value) * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

async function busyReply(response: Response): Promise<{ wait: number | null } | null> {
  if (response.status !== 429 && response.status !== 503) return null;
  const asked = retryAfterMs(response.headers.get("retry-after"));
  if (response.status === 503 && asked === null) return null;
  if (response.status === 429) {
    const { text } = await readBody(response.clone(), 4096).catch(() => ({ text: "" }));
    if (OUT_OF_CREDIT.test(text) && !/concurrency|too many requests|rate.?limit/i.test(text)) return null;
  }
  return { wait: asked };
}

function sleepUnlessAborted(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

// `waiting` hears each stretch of waiting begin and end, so a caller whose
// own timeout is for the answer, not for the queue, can stop that clock
// while its request stands in line.
export interface BackendWaiting {
  begin(): void;
  end(): void;
}

export async function fetchBackend(url: string, init: RequestInit, waiting?: BackendWaiting): Promise<Response> {
  let current = new URL(url);
  let retried = false;
  let busyFor = 0;
  let busyTurns = 0;
  for (let hops = 0; ; hops += 1) {
    let response: Response;
    try {
      response = await fetch(current.href, { ...init, redirect: "manual" });
    } catch (error) {
      if (retried || init.signal?.aborted || !connectionDropped(error)) {
        throw error;
      }
      retried = true;
      hops -= 1;
      continue;
    }
    if (!init.signal?.aborted && busyFor < BACKEND_BUSY_PATIENCE_MS) {
      const busy = await busyReply(response);
      if (busy) {
        await response.body?.cancel().catch(() => {});
        const backoff = Math.min(BUSY_LONGEST_WAIT_MS, BUSY_FIRST_WAIT_MS * 1.5 ** busyTurns);
        const wait = Math.min(
          busy.wait === null ? backoff * (0.75 + Math.random() * 0.5) : Math.min(busy.wait, BUSY_LONGEST_ASKED_MS),
          BACKEND_BUSY_PATIENCE_MS - busyFor,
        );
        busyTurns += 1;
        busyFor += wait;
        waiting?.begin();
        try {
          await sleepUnlessAborted(wait, init.signal);
        } finally {
          waiting?.end();
        }
        hops -= 1;
        continue;
      }
    }
    if (response.status < 300 || response.status >= 400) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    const location = response.headers.get("location");
    const next = location ? new URL(location, current) : null;
    // The same host and port, or that host's https on its default port.
    const sameServer =
      next !== null &&
      next.hostname === current.hostname &&
      ((next.protocol === current.protocol && next.port === current.port) ||
        (current.protocol === "http:" && next.protocol === "https:" && next.port === ""));
    const followed =
      sameServer && hops < MAX_BACKEND_REDIRECTS && (response.status === 307 || response.status === 308);
    if (!followed) {
      throw new BackendRefusal(
        `The backend at ${url} redirected the request elsewhere, which Traditional Game Master does not follow. Use the address the server itself answers on.`,
      );
    }
    current = next!;
  }
}

// Up to `max` bytes of the body as text; `complete` is false when there
// was more, which is cancelled unread.
export async function readBody(response: Response, max: number): Promise<{ text: string; complete: boolean }> {
  if (!response.body) {
    return { text: "", complete: true };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return { text: Buffer.concat(chunks).toString("utf8"), complete: true };
    }
    total += value.byteLength;
    if (total > max) {
      chunks.push(value.subarray(0, value.byteLength - (total - max)));
      await reader.cancel().catch(() => {});
      return { text: Buffer.concat(chunks).toString("utf8"), complete: false };
    }
    chunks.push(value);
  }
}

// Reads an upstream streaming body line by line with an idle timeout that
// resets on every chunk, so a stalled model server can't hold the turn open
// forever while a slow-but-alive one is given all the time it needs.
// `onChunk` hears every chunk too: the DM queue's watchdog counts a stream
// that is still arriving (reasoning included) as progress
// (src/lib/dm/job-control.ts).
export async function forEachStreamLine(
  upstream: Response,
  idleMs: number,
  onIdleAbort: () => void,
  onLine: (line: string) => void,
  onChunk?: () => void,
) {
  const reader = upstream.body!.getReader();
  const decoder = new TextDecoder();
  let idle: ReturnType<typeof setTimeout> | undefined;
  const stillArriving = () => {
    clearTimeout(idle);
    idle = setTimeout(onIdleAbort, idleMs);
  };
  let received = 0;
  // The text after the last line break so far: a line that may not be whole.
  let unfinished = "";
  // Hands on every whole line in the text taken so far, without the space
  // around it and never an empty one. `ended` hands on the last line too.
  const take = (text: string, ended: boolean) => {
    const lines = (unfinished + text).split("\n");
    unfinished = ended ? "" : lines.pop()!;
    for (const line of lines) {
      const words = line.trim();
      if (words) {
        onLine(words);
      }
    }
  };

  stillArriving();
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      stillArriving();
      onChunk?.();
      received += chunk.value.byteLength;
      if (received > MAX_BACKEND_STREAM_BYTES) {
        await reader.cancel().catch(() => {});
        throw new BackendRefusal("The backend streamed far more than any reply, so the stream was cut off.");
      }
      take(decoder.decode(chunk.value, { stream: true }), false);
    }
    take(decoder.decode(), true);
  } catch (error) {
    // A consumer can stop a harmful stream while this reader still owns it.
    // Cancel before unwinding so buffered frames and the upstream body are not
    // left running after the callback rejects them.
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(idle);
  }
}
