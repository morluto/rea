/**
 * Namespace bindings for AXML rendering. AXML records namespace starts and
 * ends as separate events, while XML declares bindings on elements. Names
 * are resolved against the declarations actually written to the output, so
 * the decoded XML gives every element and attribute its recorded namespace.
 *
 * Bindings are indexed by prefix and by URI, so each lookup costs the
 * bindings of one prefix or URI rather than a scan of every open scope.
 */
import { malformed } from "./androidBinaryXmlFormat.js";
import { isNcName } from "./androidBinaryXmlText.js";

/** Bound to the `xml` prefix by definition; never declared. */
const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
/** Reserved for namespace declarations; never bound to a prefix. */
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

const BUILT_IN_XML: ResolvedName = { prefix: "xml", unbound: false };
const UNPREFIXED: ResolvedName = { prefix: "", unbound: false };

const reservedBinding = (detail: string): Error =>
  malformed(detail, undefined, "namespace record");

const checkBinding = ({ prefix, uri }: NamespaceBinding): void => {
  const reserved =
    prefix === "xmlns" ||
    uri === XMLNS_NAMESPACE ||
    (prefix === "xml") !== (uri === XML_NAMESPACE);
  const invalid = prefix !== "" && (!isNcName(prefix) || uri === "");
  if (reserved || invalid)
    throw reservedBinding(
      `namespace record binds prefix ${JSON.stringify(prefix)} to ${JSON.stringify(uri)}, which XML does not allow`,
    );
};

/** A stack per key: the last entry is the innermost. */
class StackIndex<Value> {
  readonly #stacks = new Map<string, Value[]>();

  push(key: string, value: Value): void {
    const stack = this.#stacks.get(key);
    if (stack === undefined) this.#stacks.set(key, [value]);
    else stack.push(value);
  }

  pop(key: string): void {
    const stack = this.#stacks.get(key);
    stack?.pop();
    if (stack?.length === 0) this.#stacks.delete(key);
  }

  innermost(key: string): Value | undefined {
    return this.#stacks.get(key)?.at(-1);
  }

  all(key: string): readonly Value[] {
    return this.#stacks.get(key) ?? [];
  }
}

export class NamespaceScopes {
  /** Namespace start records not yet ended, innermost last. */
  readonly #records: NamespaceBinding[] = [];
  /** Non-default record prefixes per URI, for naming declarations. */
  readonly #recordedPrefixes = new StackIndex<string>();
  /** Every open record per URI, to tell recorded URIs from unbound ones. */
  readonly #recordedUris = new StackIndex<NamespaceBinding>();
  /** Starts waiting for the next element to declare them, in record order. */
  #pending: NamespaceBinding[] = [];
  /** Declarations written on open output elements, innermost last. */
  readonly #written: NamespaceBinding[] = [];
  /** The URI each prefix is bound to in the output, innermost last. */
  readonly #byPrefix = new StackIndex<string>();
  /** The bindings written for each URI, innermost last. */
  readonly #byUri = new StackIndex<NamespaceBinding>();
  /** Next generated prefix number; generated names are never reused. */
  #nextGenerated = 0;

  get openRecords(): number {
    return this.#records.length;
  }

  start(binding: NamespaceBinding): void {
    checkBinding(binding);
    this.#records.push(binding);
    this.#pending.push(binding);
    this.#recordedUris.push(binding.uri, binding);
    if (binding.prefix !== "")
      this.#recordedPrefixes.push(binding.uri, binding.prefix);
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
    this.#recordedUris.pop(top.uri);
    if (top.prefix !== "") this.#recordedPrefixes.pop(top.uri);
    // Records end innermost first, so a still-pending record is the last one.
    if (this.#pending.at(-1) === top) this.#pending.pop();
  }

  /** Position to restore when the element now starting ends. */
  mark(): number {
    return this.#written.length;
  }

  release(mark: number): void {
    while (this.#written.length > mark) {
      const binding = this.#written.pop();
      if (binding === undefined) return;
      this.#byPrefix.pop(binding.prefix);
      this.#byUri.pop(binding.uri);
    }
  }

  /**
   * Declare pending namespace starts on the element now starting. A later
   * start for the same prefix replaces an earlier one, so a tag never
   * declares one prefix twice. A non-empty default namespace is not written
   * on an element without a namespace: XML would put the element in it. A
   * descendant that needs it declares it then.
   */
  declarePending(elementUri: string | null): readonly NamespaceBinding[] {
    const effective = new Map<string, NamespaceBinding>();
    for (const binding of this.#pending) effective.set(binding.prefix, binding);
    this.#pending = [];
    const declared: NamespaceBinding[] = [];
    for (const binding of effective.values()) {
      if (binding.prefix === "" && binding.uri !== "" && elementUri === null)
        continue;
      this.#write(binding);
      declared.push(binding);
    }
    return declared;
  }

  element(uri: string | null): ResolvedName {
    if (uri === XML_NAMESPACE) return BUILT_IN_XML;
    if (uri !== null) return this.#resolve(uri, true);
    // An unqualified element must not inherit a default namespace.
    if ((this.#byPrefix.innermost("") ?? "") === "") return UNPREFIXED;
    const declaration = { prefix: "", uri: "" };
    this.#write(declaration);
    return { prefix: "", declaration, unbound: false };
  }

  attribute(uri: string | null): ResolvedName {
    if (uri === XML_NAMESPACE) return BUILT_IN_XML;
    // An unprefixed attribute has no namespace, whatever the default is.
    return uri === null ? UNPREFIXED : this.#resolve(uri, false);
  }

  #write(binding: NamespaceBinding): void {
    this.#written.push(binding);
    this.#byPrefix.push(binding.prefix, binding.uri);
    this.#byUri.push(binding.uri, binding);
  }

  #resolve(uri: string, allowDefault: boolean): ResolvedName {
    const bindings = this.#byUri.all(uri);
    for (let index = bindings.length - 1; index >= 0; index -= 1) {
      const binding = bindings[index];
      if (binding === undefined) continue;
      if (binding.prefix === "" && !allowDefault) continue;
      // A prefix rebound by an inner element no longer names this URI.
      if (this.#byPrefix.innermost(binding.prefix) === uri)
        return { prefix: binding.prefix, unbound: false };
    }
    return this.#declare(uri);
  }

  /** Declare `uri` on the element being written, under a free prefix. */
  #declare(uri: string): ResolvedName {
    if (uri === XMLNS_NAMESPACE)
      throw reservedBinding(
        `a name uses the reserved namespace ${XMLNS_NAMESPACE}, which XML cannot bind to a prefix`,
      );
    let prefix = this.#recordedPrefixes.innermost(uri);
    while (
      prefix === undefined ||
      this.#byPrefix.innermost(prefix) !== undefined
    ) {
      prefix = `ns${String(this.#nextGenerated)}`;
      this.#nextGenerated += 1;
    }
    const declaration = { prefix, uri };
    this.#write(declaration);
    return {
      prefix,
      declaration,
      unbound: this.#recordedUris.innermost(uri) === undefined,
    };
  }
}
