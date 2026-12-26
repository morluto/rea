export const MAVEN_POM_NAMESPACE_PREFIX = "http://maven.apache.org/POM/";

export interface XmlElementName {
  readonly uri: string;
  readonly local: string;
}

export const mavenProjectRootKind = ({
  uri,
  local,
}: XmlElementName): "namespaced" | "unqualified" | undefined => {
  if (local !== "project") return undefined;
  if (uri.startsWith(MAVEN_POM_NAMESPACE_PREFIX)) return "namespaced";
  return uri === "" ? "unqualified" : undefined;
};

export const identifiesUnqualifiedMavenProject = ({
  uri,
  local,
}: XmlElementName): boolean =>
  uri === "" && (local === "modelVersion" || local === "artifactId");
