import type * as t from "@babel/types";
import type { JavaScriptSemanticPropertyPath } from "./javascriptSemanticPropertyPaths.js";

export interface IterationSourceValue {
  readonly node: t.Node;
  readonly projection: JavaScriptSemanticPropertyPath;
  readonly iterationSources?: readonly IterationSourceValue[];
}

export interface SemanticIterationSource extends IterationSourceValue {
  readonly iterationSources?: readonly IterationSourceValue[];
  readonly kind: "iteration" | "reference-store";
  readonly mutation: t.Node;
  readonly arrayPattern?: t.ArrayPattern;
  readonly target?: t.MemberExpression;
  readonly fallbackSources?: readonly IterationSourceValue[];
  readonly requiredSources?: readonly IterationSourceValue[];
}
