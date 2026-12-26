import { CanonicalizeService } from "../application/canonicalize/CanonicalizeService.js";
import { CanonicalizeProvider } from "../canonicalize/CanonicalizeProvider.js";

export const createCanonicalizeService = (): CanonicalizeService =>
  new CanonicalizeService(new CanonicalizeProvider());
