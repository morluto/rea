import { packagedProducerIdentity } from "../filesystem/ProducerIdentity.js";

const BRIDGE_DIRECTORY = new URL("../../bridge/", import.meta.url);
const BRIDGE_SCRIPT = "hopper_bridge.py";

export const HOPPER_BRIDGE_SCRIPT_URL = new URL(
  BRIDGE_SCRIPT,
  BRIDGE_DIRECTORY,
);

export const hopperProducerIdentity = packagedProducerIdentity(
  BRIDGE_DIRECTORY,
  [BRIDGE_SCRIPT],
);
