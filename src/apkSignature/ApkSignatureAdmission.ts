import { addAbortListener } from "node:events";
import {
  AnalysisResourceConstraintError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { APK_SIGNATURE_LIMITS } from "./ApkSignatureRelease.js";

const OPERATION = "inspect_apk_signature";
type Release = () => void;

/** One whole-file scan at a time, shared by every provider in this process. */
class ApkSignatureAdmission {
  #active = false;
  readonly #waiting: (() => boolean)[] = [];

  acquire(signal?: AbortSignal): Promise<Release> {
    if (signal?.aborted) return Promise.reject(cancelledBy(OPERATION, signal));
    if (!this.#active) {
      this.#active = true;
      return Promise.resolve(this.#release());
    }
    if (this.#waiting.length >= APK_SIGNATURE_LIMITS.waitingScans)
      return Promise.reject(
        new AnalysisResourceConstraintError(
          OPERATION,
          "capacity",
          "The process-wide APK inspection queue is full; retry after an active scan finishes.",
          {
            max_active_scans: 1,
            max_waiting_scans: APK_SIGNATURE_LIMITS.waitingScans,
          },
          { measuredExhaustion: true },
        ),
      );
    return new Promise((resolve, reject) => {
      const grant = () => {
        listener?.[Symbol.dispose]();
        // A preceding abort listener may release the active scan synchronously.
        if (signal?.aborted) {
          reject(cancelledBy(OPERATION, signal));
          return false;
        }
        resolve(this.#release());
        return true;
      };
      const onAbort = () => {
        const index = this.#waiting.indexOf(grant);
        if (index !== -1) this.#waiting.splice(index, 1);
        reject(cancelledBy(OPERATION, carriedReason(signal?.reason)));
      };
      const listener = signal && addAbortListener(signal, onAbort);
      this.#waiting.push(grant);
    });
  }

  #release(): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (this.#waiting.length > 0) {
        if (this.#waiting.shift()!()) return;
      }
      this.#active = false;
    };
  }
}

export const apkSignatureAdmission = new ApkSignatureAdmission();
