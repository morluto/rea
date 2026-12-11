/** Preserve a boundary's typed failure code, details, and original cause. */
export abstract class AdmissionError<Code extends string> extends Error {
  constructor(
    readonly code: Code,
    readonly detail?: Readonly<Record<string, string | number>>,
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}
