import type { JavaScriptRecoveryService } from "../application/javascript/JavaScriptRecoveryService.js";
import type { ContractToolBindings } from "./contractToolBindings.js";

export const bindJavaScriptRecoveryTools = (
  service: JavaScriptRecoveryService,
): ContractToolBindings => ({
  recover_javascript_sources: {
    admission: "sdk",
    run: (input, options) => service.recover(input, options),
  },
});
