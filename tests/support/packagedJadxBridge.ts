import {
  jadxBridgeIdentity,
  type JadxBridgeIdentity,
} from "../../src/android/JadxRelease.js";

export const packagedJadxBridgeIdentity = (): JadxBridgeIdentity => {
  const identity = jadxBridgeIdentity();
  if (!identity.ok) throw new Error(identity.error);
  return identity.value;
};
