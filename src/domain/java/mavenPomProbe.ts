import {
  decodeXmlPlistText,
  XmlPlistTextDecodeError,
} from "../propertyListXmlText.js";
import { textFormatProbeWindow } from "../textFormatProbe.js";
import { xmlPrefixHasElement } from "../xmlDocument.js";
import {
  identifiesUnqualifiedMavenProject,
  mavenProjectRootKind,
} from "./mavenPomRoot.js";

const MAX_CUT_CHARACTER_BYTES = 3;

const decodePomPrefix = (
  window: Uint8Array,
  fileSize: number,
): string | undefined => {
  const cuts = window.length < fileSize ? MAX_CUT_CHARACTER_BYTES : 0;
  for (let cut = 0; cut <= cuts; cut += 1)
    try {
      return decodeXmlPlistText(window.subarray(0, window.length - cut), [
        "iso-8859-1",
      ]);
    } catch (cause: unknown) {
      if (!(cause instanceof XmlPlistTextDecodeError)) throw cause;
      if (cause.reason !== "invalid-bytes") return undefined;
    }
  return undefined;
};

export const hasMavenPomRoot = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => {
  const window = textFormatProbeWindow(prefix, "<");
  if (window === undefined) return false;
  const text = decodePomPrefix(window, fileSize);
  if (text === undefined) return false;
  let root: ReturnType<typeof mavenProjectRootKind>;
  return xmlPrefixHasElement(text, (element, depth) => {
    if (depth === 1) {
      root = mavenProjectRootKind(element);
      return root === "namespaced";
    }
    return (
      depth === 2 &&
      root === "unqualified" &&
      identifiesUnqualifiedMavenProject(element)
    );
  });
};
