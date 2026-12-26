import { GoBinaryService } from "../application/go/GoBinaryService.js";
import { GoBinaryProvider } from "../go/GoBinaryProvider.js";

export const createGoBinaryService = (): GoBinaryService =>
  new GoBinaryService(new GoBinaryProvider());
