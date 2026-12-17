import { PythonPycService } from "../application/python/PythonPycService.js";
import { PythonPycProvider } from "../python/PythonPycProvider.js";

export const createPythonPycService = (): PythonPycService =>
  new PythonPycService(new PythonPycProvider());
