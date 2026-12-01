import { setTimeout as delay } from "node:timers/promises";

const ATTEMPTS = 3;

/**
 * Fetch a pinned fixture, retrying transient release-host failures.
 *
 * Network errors, HTTP 429 and HTTP 5xx-or-above are retried with a short
 * backoff; any other status fails at once. Callers still verify size and
 * SHA-256, so a retry can never admit different bytes.
 *
 * @param {string} url
 * @param {number} timeoutMs per attempt
 * @returns {Promise<Response & { body: ReadableStream<Uint8Array> }>}
 */
export async function fetchFixture(url, timeoutMs) {
  for (let attempt = 1; ; attempt += 1) {
    let failure;
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok && response.body !== null) return response;
      await response.body?.cancel();
      failure = `HTTP ${response.status}`;
      if (response.status !== 429 && response.status < 500) attempt = ATTEMPTS;
    } catch (cause) {
      failure = cause instanceof Error ? cause.message : String(cause);
    }
    if (attempt >= ATTEMPTS)
      throw new Error(`Download failed: ${url}: ${failure}`);
    console.error(`Download of ${url} failed (${failure}); retrying`);
    await delay(attempt * 2_000);
  }
}
