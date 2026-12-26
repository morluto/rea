import type * as t from "@babel/types";

export interface JavaScriptRpcEndpoint {
  readonly value: string;
  readonly mechanism: string;
}

export interface JavaScriptRpcScan {
  inspect(node: t.Node): JavaScriptRpcEndpoint | undefined;
  finish(): Iterable<
    (JavaScriptRpcEndpoint & { readonly node: t.Node }) | void
  >;
}
