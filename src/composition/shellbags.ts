import { ShellbagService } from "../application/shellbags/ShellbagService.js";
import { ShellbagProvider } from "../shellbags/ShellbagProvider.js";

export const createShellbagService = (): ShellbagService =>
  new ShellbagService(new ShellbagProvider());
