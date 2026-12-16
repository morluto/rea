import { ElectronFuseService } from "../application/electron/ElectronFuseService.js";
import { ElectronFuseProvider } from "../electron/ElectronFuseProvider.js";

export const createElectronFuseService = (): ElectronFuseService =>
  new ElectronFuseService(new ElectronFuseProvider());
