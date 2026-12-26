export class InternalInvariantError extends Error {
  readonly _tag = "InternalInvariantError";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InternalInvariantError";
  }
}

export const invariantViolation = (
  message: string,
  options?: ErrorOptions,
): InternalInvariantError => new InternalInvariantError(message, options);
