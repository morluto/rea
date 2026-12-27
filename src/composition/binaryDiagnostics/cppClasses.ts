import { CppClassesService } from "../../application/binaryDiagnostics/CppClassesService.js";
import { CppClassesProvider } from "../../native/pe/CppClassesProvider.js";

export const createCppClassesService = (): CppClassesService =>
  new CppClassesService(new CppClassesProvider());
