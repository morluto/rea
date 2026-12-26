import type { JavaSerializationMetadata } from "../formatMetadata/javaSerializationMetadata.js";
import { PRIMITIVE_BYTES } from "./javaSerializationProtocol.js";

export const JAVA_CLASS_LISTING_MAX_CLASSES = 1024;
const MAX_FIELDS = 16_384;
const MAX_NAME_CHARACTERS = 1024 * 1024;

const SC_WRITE_METHOD = 0x01;
const SC_SERIALIZABLE = 0x02;
const SC_EXTERNALIZABLE = 0x04;
const SC_BLOCK_DATA = 0x08;

export interface JavaSerializedField {
  readonly name: string;
  readonly code: string;
  readonly type: string;
}

export class JavaClassDescriptor {
  readonly fields: JavaSerializedField[] = [];
  flags: number | null = null;
  superClass: JavaClassDescriptor | null = null;
  dataClass: JavaClassDescriptor | null = null;
  complete = false;
  instances = 0;
  dataDepth = 0;
  primitiveFieldsEnd = 0;
  #dataChain: readonly JavaClassDescriptor[] | undefined;

  constructor(
    readonly handle: number,
    readonly name: string | null,
    readonly serialVersionUid: bigint | null,
    readonly interfaces: readonly string[] | null,
  ) {}

  get label(): string {
    return this.name ?? "a dynamic proxy class";
  }

  get externalizable(): boolean {
    return ((this.flags ?? 0) & SC_EXTERNALIZABLE) !== 0;
  }

  get writesAnnotation(): boolean {
    const flags = this.flags ?? 0;
    return this.externalizable
      ? (flags & SC_BLOCK_DATA) !== 0
      : (flags & SC_SERIALIZABLE) !== 0 && (flags & SC_WRITE_METHOD) !== 0;
  }

  get hasConflictingFlags(): boolean {
    return this.externalizable && ((this.flags ?? 0) & SC_SERIALIZABLE) !== 0;
  }

  finish(superClass: JavaClassDescriptor | null): void {
    this.superClass = superClass;
    this.primitiveFieldsEnd =
      this.fields.findLastIndex(({ code }) => PRIMITIVE_BYTES.has(code)) + 1;
    this.dataClass =
      this.fields.length > 0 || this.externalizable || this.writesAnnotation
        ? this
        : (superClass?.dataClass ?? null);
    if (this.dataClass === this)
      this.dataDepth = 1 + (this.#dataParent?.dataDepth ?? 0);
    this.complete = true;
  }

  get #dataParent(): JavaClassDescriptor | null {
    return this.externalizable ? null : (this.superClass?.dataClass ?? null);
  }

  dataChain(): readonly JavaClassDescriptor[] {
    if (this.#dataChain !== undefined) return this.#dataChain;
    const chain: JavaClassDescriptor[] = [this];
    for (
      let current = this.#dataParent;
      current !== null;
      current = current.#dataParent
    )
      chain.push(current);
    return (this.#dataChain = chain.reverse());
  }
}

export const listJavaClasses = (
  descriptors: readonly JavaClassDescriptor[],
): JavaSerializationMetadata["classes"] => {
  const listed: JavaSerializationMetadata["classes"] = [];
  let fields = 0;
  let characters = 0;
  for (const descriptor of descriptors) {
    fields += descriptor.fields.length;
    characters += descriptor.name?.length ?? 0;
    for (const name of descriptor.interfaces ?? []) characters += name.length;
    for (const field of descriptor.fields)
      characters += field.name.length + field.type.length;
    if (
      listed.length >= JAVA_CLASS_LISTING_MAX_CLASSES ||
      fields > MAX_FIELDS ||
      characters > MAX_NAME_CHARACTERS
    )
      break;
    listed.push({
      handle: descriptor.handle,
      name: descriptor.name,
      proxy_interfaces:
        descriptor.interfaces === null ? null : [...descriptor.interfaces],
      serial_version_uid: descriptor.serialVersionUid?.toString() ?? null,
      flags: descriptor.flags,
      fields: descriptor.fields.map(({ name, type }) => ({ name, type })),
      super_handle: descriptor.superClass?.handle ?? null,
      instance_count: descriptor.instances,
    });
  }
  return listed;
};
