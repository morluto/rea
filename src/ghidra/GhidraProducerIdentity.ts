import { packagedProducerIdentity } from "../filesystem/ProducerIdentity.js";
import {
  GHIDRA_COMMON_BRIDGE_SOURCES,
  GHIDRA_BRIDGE_SOURCES,
} from "./GhidraBridgeSources.js";

export const ghidraProducerIdentity = packagedProducerIdentity(
  new URL("../../bridge/ghidra/", import.meta.url),
  Object.values(GHIDRA_COMMON_BRIDGE_SOURCES),
);

export const ghidraIntelHexProducerIdentity = packagedProducerIdentity(
  new URL("../../bridge/ghidra/", import.meta.url),
  Object.values(GHIDRA_BRIDGE_SOURCES),
);
