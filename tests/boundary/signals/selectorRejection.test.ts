import { expect, it } from "vitest";

import {
  parseSigrokSelectorRejection,
  type SigrokSelection,
} from "../../../src/signals/sigrokSelectorRejection.js";

const decode = (
  decoders: string,
  selected: { annotations?: string; input_format?: string | null } = {},
): SigrokSelection => ({
  decoders,
  annotations: null,
  input_format: null,
  ...selected,
});
const moduleError = (decoder: string, module = decoder) =>
  `srd: ModuleNotFoundError: Failed to load decoder ${decoder}: import by name failed: No module named '${module}'\n`;
const unloaded = (decoder: string) =>
  `Failed to load protocol decoder ${decoder}.`;
const DISCOVERY = "Use inspect_signal_decoders to list installed decoder IDs";
const CHANNEL = "Set each decoder channel target";
const OPTION = "Use options supported by the selected sigrok input format";

it.each<[string, SigrokSelection, string, string]>([
  [
    unloaded("nosuchdecoder"),
    decode("uart:rx=RX,nosuchdecoder"),
    "decoders",
    DISCOVERY,
  ],
  [
    unloaded("nosuchdecoder"),
    { decoder: "nosuchdecoder" },
    "decoder",
    "Omit decoder to list installed decoder IDs",
  ],
  [
    "Annotation 'nosuchclass' not found for protocol decoder 'uart'.",
    decode("uart", { annotations: "uart=rx-data:nosuchclass" }),
    "annotations",
    DISCOVERY,
  ],
  [
    "Protocol decoder 'i2c' not found.",
    decode("uart:rx=RX", { annotations: "i2c=start" }),
    "annotations",
    DISCOVERY,
  ],
  [
    "Protocol decoder 'uart' has no annotations.",
    decode("uart:rx=RX", { annotations: "uart" }),
    "annotations",
    DISCOVERY,
  ],
  [
    "Unknown option or channel 'baud'",
    decode("uart:rx=RX:baud=9600"),
    "decoders",
    DISCOVERY,
  ],
  [
    "Protocol decoder 'UART' option 'baudrate' requires a number.",
    decode("uart:rx=RX:baudrate=fast"),
    "decoders",
    DISCOVERY,
  ],
  [
    "Protocol decoder 'UART' option 'sample_point' requires a float number.",
    decode("uart:rx=RX:sample_point=middle"),
    "decoders",
    DISCOVERY,
  ],
  [
    'cli: Channel name for "rx" missing.',
    decode("uart:rx:baudrate=9600"),
    "decoders",
    CHANNEL,
  ],
  [
    'cli: No channel with name "NONEXISTENT" found.',
    decode("uart:rx=NONEXISTENT:baudrate=9600"),
    "decoders",
    CHANNEL,
  ],
  [
    "Unknown keyword: down_sample.",
    decode("uart", { input_format: "vcd:down_sample=2" }),
    "input_format",
    OPTION,
  ],
  [
    "Unknown keyword: down_sample.",
    decode("uart", { input_format: "vcd:down_sample" }),
    "input_format",
    OPTION,
  ],
  [
    "Unknown keyword: down\nsample.",
    decode("uart", { input_format: "vcd:down\nsample=2" }),
    "input_format",
    OPTION,
  ],
])("attributes %j to the selection %j", (line, selection, field, recovery) => {
  expect(
    parseSigrokSelectorRejection(
      `warning\n${moduleError("nosuchdecoder")}${line}\n`,
      selection,
    ),
  ).toEqual({
    path: [field],
    reason: "invalid_value",
    message: expect.stringContaining(
      `sigrok-cli rejected the ${field} selector: ${line.replace("cli: ", "")} ${recovery}`,
    ),
  });
});

it.each<[string, SigrokSelection]>([
  [moduleError("uart", "serial") + unloaded("uart"), decode("uart")],
  [moduleError("uart", "serial") + unloaded("uart"), { decoder: "uart" }],
  [moduleError("other") + unloaded("other"), decode("uart")],
  [moduleError("other") + unloaded("other"), { decoder: null }],
  [
    "Annotation 'nosuchclass' not found for protocol decoder 'uart'.",
    decode("uart", { annotations: "uart=rx-data" }),
  ],
  [
    "Protocol decoder 'i2c' not found.",
    decode("uart:rx=RX", { annotations: "uart=rx-data" }),
  ],
  ["Unknown option or channel 'baud'", decode("uart:baudrate=9600")],
  [
    "Protocol decoder 'UART' option 'baudrate' requires a number.",
    decode("uart:parity=odd"),
  ],
  ['cli: Channel name for "OTHER" missing.', decode("uart:rx=RX")],
  ['cli: No channel with name "OTHER" found.', decode("uart:rx=RX")],
  [
    "cli: Error: unknown input module 'missing'.",
    decode("uart", { input_format: "vcd" }),
  ],
  ...[
    "vcd:downsample=2",
    "vcd:down_sample_extra=2",
    "vcd:label=down_sample",
    null,
  ].map((input_format): [string, SigrokSelection] => [
    "Unknown keyword: down_sample.",
    decode("uart", { input_format }),
  ]),
  [
    "context: Unknown keyword: down_sample. suffix",
    decode("uart", { input_format: "vcd:down_sample=2" }),
  ],
])("does not attribute %j to the selection %j", (stderr, selection) => {
  expect(
    parseSigrokSelectorRejection(`${stderr}\n`, selection),
  ).toBeUndefined();
});
