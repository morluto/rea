/**
 * Namespace bindings for AXML rendering. AXML records namespace starts and
 * ends as separate events, while XML declares bindings on elements. Names
 * are resolved against the declarations actually written to the output, so
 * the decoded XML gives every element and attribute its recorded namespace.
 */
import { malformed } from "./androidBinaryXmlFormat.js";
import { isNcName } from "./androidBinaryXmlText.js";

const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";

/** A prefix bound to a namespace URI; the empty prefix is the default namespace. */
export interface NamespaceBinding {
  readonly prefix: string;
  readonly uri: string;
}

/** How to write one element or attribute name. */
export interface ResolvedName {
  /** Prefix to write; empty for none. */
  readonly prefix: string;
  /** A declaration to add to the element being written. */
  readonly declaration?: NamespaceBinding;
  /** The URI has no namespace record in scope in the document. */
  readonly unbound: boolean;
}

const checkBinding = ({ prefix, uri }: NamespaceBinding): void => {
  const reserved =
    prefix === "xmlns" ||
    uri === XMLNS_NAMESPACE ||
    (prefix === "xml") !== (uri === XML_NAMESPACE);
  const invalid = prefix !== "" && (!isNcName(prefix) || uri === "");
  if (reserved || invalid)
    throw malformed(
      `namespace record binds prefix ${JSON.stringify(prefix)} to ${JSON.stringify(uri)}, which XML does not allow`,
      undefined,
      "namespace record",
    );
};

export class NamespaceScopes {
  /** Namespace start records not yet ended, innermost last. */
  readonly #records: NamespaceBinding[] = [];
  /** Starts waiting for the next element to declare them. */
  #pending: NamespaceBinding[] = [];
  /** Declarations written on open output elements, innermost last. */
  readonly #written: NamespaceBinding[] = [];

  get openRecords(): number {
    return this.#records.length;
  }

  start(binding: NamespaceBinding): void {
    checkBinding(binding);
    this.#records.push(binding);
    this.#pending.push(binding);
  }

  /** End the innermost namespace record; it must match its start. */
  end(binding: NamespaceBinding, offset: number): void {
    const top = this.#records.pop();
    if (top?.prefix !== binding.prefix || top.uri !== binding.uri)
      throw malformed(
        "namespace end does not match the innermost namespace start",
        offset,
        "namespace end",
      );
    this.#pending = this.#pending.filter((pending) => pending !== top);
  }

  /** Position to restore when the element now starting ends. */
  mark(): number {
    return this.#written.length;
  }

  release(mark: number): void {
    this.#written.length = mark;
  }

  /** Declare pending namespace starts on the element now starting. */
  declarePending(): readonly NamespaceBinding[] {
    const declared = this.#pending;
    this.#pending = [];
    this.#written.push(...declared);
    return declared;
  }

  element(uri: string | null): ResolvedName {
    if (uri !== null) return this.#resolve(uri, true);
    // An unqualified element must not inherit a default namespace.
    if ((this.#current("") ?? "") === "") return { prefix: "", unbound: false };
    const declaration = { prefix: "", uri: "" };
    this.#written.push(declaration);
    return { prefix: "", declaration, unbound: false };
  }

  attribute(uri: string | null): ResolvedName {
    // An unprefixed attribute has no namespace, whatever the default is.
    return uri === null
      ? { prefix: "", unbound: false }
      : this.#resolve(uri, false);
  }

  /** The URI the prefix is bound to in the output at this point. */
  #current(prefix: string): string | undefined {
    for (let index = this.#written.length - 1; index >= 0; index -= 1) {
      const binding = this.#written[index];
      if (binding?.prefix === prefix) return binding.uri;
    }
    return undefined;
  }

  #resolve(uri: string, allowDefault: boolean): ResolvedName {
    for (let index = this.#written.length - 1; index >= 0; index -= 1) {
      const binding = this.#written[index];
      if (binding === undefined || binding.uri !== uri) continue;
      if (binding.prefix === "" && !allowDefault) continue;
      // A prefix rebound by an inner element no longer names this URI.
      if (this.#current(binding.prefix) === uri)
        return { prefix: binding.prefix, unbound: false };
    }
    return this.#declare(uri);
  }

  /** Declare `uri` on the element being written, under a free prefix. */
  #declare(uri: string): ResolvedName {
    const recorded = this.#records.findLast(
      (binding) => binding.uri === uri && binding.prefix !== "",
    );
    let prefix = recorded?.prefix;
    for (
      let next = 0;
      prefix === undefined || this.#current(prefix) !== undefined;
      next += 1
    )
      prefix = `ns${String(next)}`;
    const declaration = { prefix, uri };
    this.#written.push(declaration);
    return {
      prefix,
      declaration,
      unbound: !this.#records.some((binding) => binding.uri === uri),
    };
  }
}
