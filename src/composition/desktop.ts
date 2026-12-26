import { DesktopApplicationService } from "../application/artifacts/DesktopApplicationService.js";
import { DesktopApplicationReader } from "../artifacts/DesktopApplicationReader.js";

export const createDesktopApplicationService = (): DesktopApplicationService =>
  new DesktopApplicationService(new DesktopApplicationReader());
