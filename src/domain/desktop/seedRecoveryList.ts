import { xmlElementRanges } from "../xmlDocument.js";
import { decodeStrictUtf8 } from "../strictUtf8.js";

const REGISTRY = "registrymodifications.xcu";
const REGISTRY_NAMESPACE = "http://openoffice.org/2001/registry";
const RECOVERY_LIST = "/org.openoffice.Office.Recovery/RecoveryList";

export const withoutRecoveryList = (
  home: string,
  bytes: Buffer,
): Buffer | undefined => {
  if (home.split("/").at(-1) !== REGISTRY) return undefined;
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "preserve");
  } catch {
    return undefined;
  }
  const items = xmlElementRanges(
    text,
    (element) =>
      element.uri === "" &&
      element.local === "item" &&
      element.attribute(REGISTRY_NAMESPACE, "path") === RECOVERY_LIST,
    { doctype: "reject" },
  );
  if (!items.ok || items.value.length === 0) return undefined;
  let kept = "";
  let from = 0;
  for (const { start, end } of items.value) {
    kept += text.slice(from, start);
    from = end;
  }
  return Buffer.from(kept + text.slice(from), "utf8");
};

export const recoveryListLimitation = (
  seeds: readonly string[],
): string | undefined =>
  seeds.length === 0
    ? undefined
    : `Left out of ${seeds.join(", ")}: LibreOffice's list of the documents it had open, written while it ran, which would start it into document recovery instead of its window.`;
