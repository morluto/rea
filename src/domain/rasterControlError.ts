/** Expected raster input refusal, never an implementation or host RangeError. */
export class RasterControlError extends Error {
  constructor(
    readonly fieldPath: readonly string[],
    message: string,
  ) {
    super(message);
    this.name = "RasterControlError";
  }
}
