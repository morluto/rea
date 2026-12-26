import type { PythonWheelPort } from "../ports/python/PythonWheelPort.js";
import { PythonWheelService } from "../application/python/PythonWheelService.js";
import { PythonWheelProvider } from "../python/PythonWheelProvider.js";

export const createPythonWheelService = (): PythonWheelService => {
  const provider: PythonWheelPort = new PythonWheelProvider();
  return new PythonWheelService(provider);
};
