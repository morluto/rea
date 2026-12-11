/** Typed, serialisable failure. Every error carries a code and a remediation. */
export class ReaError extends Error {
  constructor(code, message, remediation) {
    super(message);
    this.name = "ReaError";
    this.code = code;
    this.remediation = remediation;
  }
  toJSON() {
    return { code: this.code, message: this.message, remediation: this.remediation };
  }
}

export const asReaError = (e) =>
  e instanceof ReaError
    ? e
    : new ReaError(
        "internal_error",
        String(e?.message ?? e),
        "Unexpected failure: re-run with the same input and report it with the command line.",
      );
