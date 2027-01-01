import type { WebSourceLocationService } from "../application/WebSourceLocationService.js";
import type { ContractToolBindings } from "./contractToolBindings.js";

export const bindWebSourceLocationTools = (
  service: WebSourceLocationService,
): ContractToolBindings => ({
  trace_web_source_location: {
    admission: "application",
    summary: (input, options) => service.trace(input, options),
  },
});
