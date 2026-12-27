import { WebRuntimeService } from "../application/WebRuntimeService.js";
import { CdpWebRuntimeProvider } from "../browser/execution/CdpWebRuntimeProvider.js";

export const createWebRuntimeService = (): WebRuntimeService =>
  new WebRuntimeService(new CdpWebRuntimeProvider());
