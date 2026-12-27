import type * as t from "@babel/types";
import type { JavaScriptSemanticPropertyPath as PropertyPath } from "./javascriptSemanticPropertyPaths.js";

export interface JavaScriptSemanticObjectReference {
  readonly node: t.Node;
  readonly path: PropertyPath;
  readonly inherited?: true;
  readonly capturedSelectionAt?: t.Node;
  readonly ownEnumerable?: true;
  readonly iterableFallbackPath?: PropertyPath;
  readonly escapes?: true;
  readonly widenedGetterResult?: true;
  readonly ownerInitializer?: t.Node;
}
