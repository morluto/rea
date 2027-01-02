import type { SignalRecordingService } from "../../application/signals/SignalRecordingService.js";
import type { ContractToolBindings } from "../contractToolBindings.js";

export const bindSignalRecordingTools = (
  service: SignalRecordingService,
): ContractToolBindings => ({
  decode_signal_recording: {
    admission: "application",
    run: (input, options) => service.decode(input, options),
  },
  inspect_signal_decoders: {
    admission: "sdk",
    run: (input, options) => service.inspectDecoders(input, options),
  },
});
