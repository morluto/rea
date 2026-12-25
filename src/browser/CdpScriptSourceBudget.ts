import { Budget } from "../domain/budget.js";
import {
  noRuntimeOverrideSentence,
  selectedCdpCommandTimeoutMs,
} from "../domain/browserDeadline.js";
import { WEB_RUNTIME_LIMITS } from "../domain/webRuntime.js";
import { ProviderStartupDeadline } from "../process/ProviderDeadline.js";

const MIB = 1024 * 1024;

export const CDP_SCRIPT_SOURCE_BYTES_OMISSION_REASON = `script source was omitted because the aggregate ${String(WEB_RUNTIME_LIMITS.sourceBytes)}-byte (${String(WEB_RUNTIME_LIMITS.sourceBytes / MIB)} MiB) source budget was exhausted. ${noRuntimeOverrideSentence("That source budget stays fixed.", "command_timeout_ms")}`;

export const cdpScriptSourceDeadlineOmissionReason = (
  timeoutMs: number,
): string =>
  `script source was omitted because the ${String(timeoutMs)} ms command_timeout_ms source collection deadline elapsed (deadlineExpired). This is not the caller observation window. ${noRuntimeOverrideSentence(`The ${String(WEB_RUNTIME_LIMITS.sourceBytes)}-byte source budget stays fixed.`, "command_timeout_ms")}`;

export class CdpScriptSourceBudget {
  readonly #deadline: ProviderStartupDeadline;
  readonly commandTimeoutMs: number;
  readonly #retained = new Budget(WEB_RUNTIME_LIMITS.sourceBytes);

  constructor(
    signal?: AbortSignal,
    commandTimeoutMs: number = selectedCdpCommandTimeoutMs(undefined),
  ) {
    this.commandTimeoutMs = commandTimeoutMs;
    this.#deadline = new ProviderStartupDeadline(commandTimeoutMs, signal);
  }

  get signal(): AbortSignal {
    return this.#deadline.signal;
  }

  get timedOut(): boolean {
    return this.#deadline.interruption === "timeout";
  }

  admit(text: string): boolean {
    return this.#retained.tryCharge(Buffer.byteLength(text, "utf8"));
  }

  dispose(): void {
    this.#deadline.dispose();
  }
}
