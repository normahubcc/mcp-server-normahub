import { NormaHubApiError } from "./errors.js";

export function combineAbortSignals(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; timeoutSignal: AbortSignal } {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
  return { signal, timeoutSignal };
}

export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
  context: { signal?: AbortSignal } = {},
): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new NormaHubApiError(`Upstream response exceeded max size of ${maxBytes} bytes.`, {
        status: 502,
        code: "response_too_large",
        retryable: false,
      });
    }
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const parts: string[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      if (context.signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw context.signal.reason instanceof Error
          ? context.signal.reason
          : new Error("Request aborted");
      }

      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new NormaHubApiError(`Upstream response exceeded max size of ${maxBytes} bytes.`, {
            status: 502,
            code: "response_too_large",
            retryable: false,
          });
        }
        parts.push(decoder.decode(value, { stream: true }));
      }
    }
    parts.push(decoder.decode());
    return parts.join("");
  } finally {
    reader.releaseLock();
  }
}

export function isAbortLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError";
}
