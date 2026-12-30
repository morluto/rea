export class RasterControlError extends Error {
  constructor(
    readonly fieldPath: readonly string[],
    message: string,
  ) {
    super(message);
    this.name = "RasterControlError";
  }
}
