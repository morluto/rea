import {
  decodeXmlPlistText,
  XmlPlistTextDecodeError,
} from "../propertyListXmlText.js";
import { checkXmlDocumentWithinNodeLimit } from "../xmlDocument.js";
import { mavenGradleReportLimits } from "./mavenGradleMetadata.js";

const MAVEN_POM_NAMESPACE_PREFIX = "http://maven.apache.org/POM/";
const HTTPS_POM_4_0_0_NAMESPACE = "https://maven.apache.org/POM/4.0.0";

export const mavenPomNamespaceVersion = (uri: string): string | null => {
  if (uri === HTTPS_POM_4_0_0_NAMESPACE) return "4.0.0";
  return uri.startsWith(MAVEN_POM_NAMESPACE_PREFIX)
    ? uri.slice(MAVEN_POM_NAMESPACE_PREFIX.length)
    : null;
};

export const decodeMavenGradleText = (bytes: Uint8Array): string =>
  decodeXmlPlistText(bytes, {
    singleByte: ["iso-8859-1"],
    allowBomlessUtf16: true,
  });

export class MavenProjectIdentity {
  #unqualified = false;
  #matched = false;

  readonly observe = (depth: number, local: string, uri: string): void => {
    if (depth === 1 && local === "project") {
      this.#matched = mavenPomNamespaceVersion(uri) !== null;
      this.#unqualified = uri === "";
    } else if (
      depth === 2 &&
      this.#unqualified &&
      uri === "" &&
      (local === "modelVersion" || local === "artifactId")
    ) {
      this.#matched = true;
    }
  };

  get matched(): boolean {
    return this.#matched;
  }
}

export const isMavenPom = (bytes: Uint8Array): boolean => {
  let text: string;
  try {
    text = decodeMavenGradleText(bytes);
  } catch (cause: unknown) {
    if (cause instanceof XmlPlistTextDecodeError) return false;
    throw cause;
  }
  const identity = new MavenProjectIdentity();
  const syntax = checkXmlDocumentWithinNodeLimit(text, {
    maximumNodes: mavenGradleReportLimits().xml_nodes,
    observeElement: identity.observe,
  });
  return syntax.ok && identity.matched;
};
