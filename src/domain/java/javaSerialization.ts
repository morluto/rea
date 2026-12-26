import { byteToHex } from "../../kernel/byteToHex.js";
import { BinaryReader } from "../binaryContainer.js";
import type { JavaSerializationMetadata } from "../formatMetadata/javaSerializationMetadata.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../parseFailure.js";
import {
  JavaClassDescriptor,
  listJavaClasses,
} from "./javaSerializationClasses.js";
import {
  JavaSerializationAllowances,
  type JavaSerializationLimits,
} from "./javaSerializationLimits.js";
import {
  HEADER_BYTES,
  JAVA_SERIALIZATION_FORMAT,
  MAGIC,
  PRIMITIVE_BYTES,
  TC,
  VERSION,
} from "./javaSerializationProtocol.js";
import { decodeJvmModifiedUtf8 } from "./jvmModifiedUtf8.js";

const BASE_HANDLE = 0x7e_0000;
const STEPS_PER_CHECKPOINT = 65_536;

interface StringHandle {
  readonly kind: "string";
  readonly offset: number;
  readonly length: number;
  text?: string;
}

type Handle =
  | { readonly kind: "class"; readonly descriptor: JavaClassDescriptor }
  | StringHandle
  | { readonly kind: "value" };

type Step = () => void;
type TakeClass = (descriptor: JavaClassDescriptor | null) => void;

const VALUE: Handle = { kind: "value" };

export interface JavaSerializationSummary {
  readonly metadata: JavaSerializationMetadata;
  readonly limitations: readonly string[];
}

export const parseJavaSerialization = (
  bytes: Buffer,
  checkpoint: () => Promise<void>,
  limits: Partial<JavaSerializationLimits> = {},
): Promise<JavaSerializationSummary> =>
  new JavaStreamWalker(bytes, new JavaSerializationAllowances(limits)).walk(
    checkpoint,
  );

class JavaStreamWalker {
  readonly #reader: BinaryReader;
  readonly #steps: Step[] = [];
  readonly #classes: JavaClassDescriptor[] = [];
  readonly #limitations: string[] = [];
  readonly #counts = {
    object_count: 0,
    array_count: 0,
    string_count: 0,
    enum_count: 0,
    class_object_count: 0,
    reference_count: 0,
    block_data_count: 0,
    block_data_bytes: 0,
    reset_count: 0,
    exception_count: 0,
  };
  #handles: Handle[] = [];
  #position = HEADER_BYTES;

  constructor(
    private readonly bytes: Buffer,
    private readonly allowances: JavaSerializationAllowances,
  ) {
    this.#reader = new BinaryReader(bytes, false, JAVA_SERIALIZATION_FORMAT);
  }

  async walk(
    checkpoint: () => Promise<void>,
  ): Promise<JavaSerializationSummary> {
    this.#header();
    this.#steps.push(() => this.#topLevel());
    let taken = 0;
    for (let step = this.#steps.pop(); step; step = this.#steps.pop()) {
      if (taken++ % STEPS_PER_CHECKPOINT === 0) await checkpoint();
      step();
    }
    const classes = listJavaClasses(this.#classes);
    if (classes.length < this.#classes.length)
      this.#limitations.push(
        `Only the first ${String(classes.length)} of ${String(this.#classes.length)} class descriptors are listed.`,
      );
    return {
      metadata: {
        kind: "java-serialization",
        version: VERSION,
        file_size: this.bytes.length,
        parsed_bytes: this.#position,
        class_count: this.#classes.length,
        classes,
        ...this.#counts,
      },
      limitations: this.#limitations,
    };
  }

  #header(): void {
    if (this.bytes.length < HEADER_BYTES)
      throw truncatedInput(
        JAVA_SERIALIZATION_FORMAT,
        "Java serialization stream ends inside its 4-byte header",
        {
          offset: 0,
          field: "header",
          extent: {
            availableBytes: this.bytes.length,
            requiredBytes: HEADER_BYTES,
          },
        },
      );
    if (this.#reader.u16(0) !== MAGIC)
      throw malformedInput(
        JAVA_SERIALIZATION_FORMAT,
        "File does not start with the Java serialization magic",
        { offset: 0, field: "magic" },
      );
    const version = this.#reader.u16(2);
    if (version !== VERSION)
      throw unsupportedInput(
        JAVA_SERIALIZATION_FORMAT,
        `Java serialization stream version ${String(version)} is unsupported; version 5 is supported`,
        { offset: 2, field: "version" },
      );
  }

  #topLevel(): void {
    if (this.#position === this.bytes.length) return;
    const code = this.bytes[this.#position]!;
    const start = this.#position;
    if (code < TC.null || code > TC.enum || code === TC.endBlockData) {
      if (start === HEADER_BYTES) throw this.#unexpected(code, start);
      this.#limitations.push(
        `${String(this.bytes.length - start)} byte(s) from offset ${String(start)} are not Java serialization content and were not read.`,
      );
      return;
    }
    this.#steps.push(() => this.#topLevel());
    if (code === TC.reset) {
      this.#position++;
      this.#counts.reset_count++;
      this.#handles = [];
    } else this.#content(true);
  }

  #take(length: number, field: string): number {
    const start = this.#position;
    if (length > this.bytes.length - start)
      throw truncatedInput(
        JAVA_SERIALIZATION_FORMAT,
        `Java serialization ${field} at offset ${String(start)} needs ${String(length)} byte(s), but ${String(this.bytes.length - start)} remain`,
        {
          offset: start,
          field,
          extent: {
            availableBytes: this.bytes.length - start,
            requiredBytes: length,
          },
        },
      );
    this.#position += length;
    return start;
  }

  #u8(field: string): number {
    return this.#reader.u8(this.#take(1, field));
  }

  #u16(field: string): number {
    return this.#reader.u16(this.#take(2, field));
  }

  #u32(field: string): number {
    return this.#reader.u32(this.#take(4, field));
  }

  #text(field: string): string {
    const length = this.#u16(field);
    return this.#decode(this.#take(length, field), length, field);
  }

  #decode(offset: number, length: number, field: string): string {
    const text = decodeJvmModifiedUtf8(
      this.bytes.subarray(offset, offset + length),
    );
    if (text === null)
      throw this.#malformed(`${field} is not modified UTF-8`, offset, field);
    return text;
  }

  #malformed(detail: string, offset: number, field: string) {
    return malformedInput(
      JAVA_SERIALIZATION_FORMAT,
      `Java serialization ${detail} at offset ${String(offset)}`,
      { offset, field },
    );
  }

  #unexpected(code: number, offset: number) {
    return this.#malformed(
      `type code 0x${byteToHex(code)} is not allowed`,
      offset,
      "type_code",
    );
  }

  #assign(handle: Handle): number {
    this.allowances.chargeHandle();
    this.#handles.push(handle);
    return BASE_HANDLE + this.#handles.length - 1;
  }

  #reference(): Handle {
    const offset = this.#position;
    const handle = this.#handles[this.#u32("handle") - BASE_HANDLE];
    if (handle === undefined)
      throw this.#malformed("reference has no target", offset, "handle");
    this.#counts.reference_count++;
    return handle;
  }

  #content(allowBlockData: boolean): void {
    const offset = this.#position;
    const code = this.#u8("type code");
    switch (code) {
      case TC.null:
        return;
      case TC.reference:
        this.#reference();
        return;
      case TC.classDescriptor:
      case TC.proxyClassDescriptor:
        this.#position = offset;
        this.#classDescriptor(() => undefined);
        return;
      case TC.object:
        this.#counts.object_count++;
        this.#classDescriptor((descriptor) =>
          this.#object(this.#instanceOf(descriptor, offset)),
        );
        return;
      case TC.string:
      case TC.longString:
        this.#string(code);
        return;
      case TC.array:
        this.#counts.array_count++;
        this.#classDescriptor((descriptor) =>
          this.#array(this.#instanceOf(descriptor, offset), offset),
        );
        return;
      case TC.class:
        this.#counts.class_object_count++;
        this.#classDescriptor(() => void this.#assign(VALUE), true);
        return;
      case TC.enum:
        this.#counts.enum_count++;
        this.#classDescriptor((descriptor) => {
          this.#instanceOf(descriptor, offset);
          this.#assign(VALUE);
          this.#stringObject("enum constant name");
        });
        return;
      case TC.exception:
        this.#exception();
        return;
      case TC.blockData:
      case TC.blockDataLong:
        if (!allowBlockData) break;
        this.#blockData(code);
        return;
      default:
    }
    throw this.#unexpected(code, offset);
  }

  #blockData(code: number): void {
    const length =
      code === TC.blockData
        ? this.#u8("block data length")
        : this.#u32("block data length");
    this.#take(length, "block data");
    this.#counts.block_data_count++;
    this.#counts.block_data_bytes += length;
  }

  #string(code: number): StringHandle {
    let length: number;
    if (code === TC.string) length = this.#u16("string length");
    else {
      const offset = this.#take(8, "string length");
      const declared = this.#reader.word(offset, 64);
      if (declared > BigInt(this.bytes.length))
        throw truncatedInput(
          JAVA_SERIALIZATION_FORMAT,
          `Java serialization string at offset ${String(offset)} declares ${String(declared)} bytes, more than the whole file`,
          { offset, field: "string length" },
        );
      length = Number(declared);
    }
    const handle: StringHandle = {
      kind: "string",
      offset: this.#take(length, "string"),
      length,
    };
    this.#assign(handle);
    this.#counts.string_count++;
    return handle;
  }

  #stringObject(field: string): string {
    const offset = this.#position;
    const code = this.#u8("type code");
    const handle =
      code === TC.string || code === TC.longString
        ? this.#string(code)
        : code === TC.reference
          ? this.#reference()
          : undefined;
    if (handle?.kind !== "string")
      throw this.#malformed(`${field} is not a string`, offset, field);
    handle.text ??= this.#decode(handle.offset, handle.length, field);
    return handle.text;
  }

  #exception(): void {
    if (this.#counts.exception_count++ === 0)
      this.#limitations.push(
        "The writer recorded an exception, so the object being written at that point is incomplete.",
      );
    this.#handles = [];
    this.#steps.length = 0;
    this.#steps.push(
      () => this.#topLevel(),
      () => {
        this.#handles = [];
      },
      () => this.#content(false),
    );
  }

  #classDescriptor(take: TakeClass, allowUnfinished = false): void {
    const offset = this.#position;
    const code = this.#u8("type code");
    switch (code) {
      case TC.null:
        take(null);
        return;
      case TC.reference: {
        const handle = this.#reference();
        if (
          handle.kind !== "class" ||
          !(allowUnfinished || handle.descriptor.complete)
        )
          throw this.#malformed(
            "reference does not name a finished class descriptor",
            offset,
            "class_descriptor",
          );
        const { descriptor } = handle;
        this.#steps.push(() => take(descriptor));
        return;
      }
      case TC.classDescriptor:
        this.#ordinaryClass(take);
        return;
      case TC.proxyClassDescriptor:
        this.#proxyClass(take);
        return;
      default:
        throw this.#unexpected(code, offset);
    }
  }

  #declareClass(
    name: string | null,
    serialVersionUid: bigint | null,
    interfaces: string[] | null,
  ): JavaClassDescriptor {
    const descriptor = new JavaClassDescriptor(
      BASE_HANDLE + this.#handles.length,
      name,
      serialVersionUid,
      interfaces,
    );
    this.#assign({ kind: "class", descriptor });
    this.#classes.push(descriptor);
    return descriptor;
  }

  #ordinaryClass(take: TakeClass): void {
    const name = this.#text("class name");
    const uid = this.#reader.word(this.#take(8, "serialVersionUID"), 64);
    const descriptor = this.#declareClass(name, BigInt.asIntN(64, uid), null);
    const flagsOffset = this.#position;
    descriptor.flags = this.#u8("class flags");
    if (descriptor.hasConflictingFlags)
      throw this.#malformed(
        "class is both Serializable and Externalizable",
        flagsOffset,
        "class_flags",
      );
    const count = this.#u16("field count");
    this.allowances.chargeMembers(count);
    for (let index = 0; index < count; index++) {
      const offset = this.#position;
      const code = String.fromCharCode(this.#u8("field type"));
      const fieldName = this.#text("field name");
      const object = code === "L" || code === "[";
      if (!object && !PRIMITIVE_BYTES.has(code))
        throw this.#malformed("field type is unknown", offset, "field_type");
      descriptor.fields.push({
        name: fieldName,
        code,
        type: object ? this.#stringObject("field class name") : code,
      });
    }
    this.#finishClass(descriptor, take);
  }

  #proxyClass(take: TakeClass): void {
    const interfaces: string[] = [];
    const descriptor = this.#declareClass(null, null, interfaces);
    const offset = this.#position;
    const count = this.#u32("proxy interface count");
    if (count > 65_535)
      throw this.#malformed(
        "proxy interface count is above 65535",
        offset,
        "proxy_interfaces",
      );
    this.allowances.chargeMembers(count);
    for (let index = 0; index < count; index++)
      interfaces.push(this.#text("proxy interface name"));
    this.#finishClass(descriptor, take);
  }

  #finishClass(descriptor: JavaClassDescriptor, take: TakeClass): void {
    this.#steps.push(
      () =>
        this.#classDescriptor((superClass) => {
          descriptor.finish(superClass);
          this.#steps.push(() => take(descriptor));
        }),
      () => this.#annotation(),
    );
  }

  #annotation(): void {
    if (this.bytes[this.#position] === TC.endBlockData) {
      this.#position++;
      return;
    }
    this.#steps.push(() => this.#annotation());
    this.#content(true);
  }

  #instanceOf(
    descriptor: JavaClassDescriptor | null,
    offset: number,
  ): JavaClassDescriptor {
    if (descriptor === null)
      throw this.#malformed("instance has no class", offset, "class");
    descriptor.instances++;
    return descriptor;
  }

  #object(descriptor: JavaClassDescriptor): void {
    this.#assign(VALUE);
    const { dataClass } = descriptor;
    if (dataClass === null) return;
    this.allowances.chargeClassData(dataClass.dataDepth);
    const chain = dataClass.dataChain();
    this.#steps.push(() => this.#classSections(chain, 0));
  }

  #classSections(chain: readonly JavaClassDescriptor[], index: number): void {
    if (index + 1 < chain.length)
      this.#steps.push(() => this.#classSections(chain, index + 1));
    this.#classData(chain[index]!);
  }

  #classData(descriptor: JavaClassDescriptor): void {
    if (descriptor.externalizable && !descriptor.writesAnnotation) {
      this.#stop(
        `${descriptor.label} wrote external data without block markers`,
      );
      return;
    }
    if (!descriptor.writesAnnotation) {
      this.#fieldValues(descriptor, 0, descriptor.fields.length);
      return;
    }
    const end = descriptor.externalizable ? 0 : descriptor.primitiveFieldsEnd;
    if (end > 0 && this.#atTypeCode()) {
      this.#stop(
        `${descriptor.label} has a writeObject method that may have written its own data before or instead of its fields`,
      );
      return;
    }
    this.#steps.push(() => this.#annotation());
    this.#fieldValues(descriptor, 0, end);
  }

  #atTypeCode(): boolean {
    const code = this.bytes[this.#position];
    return code !== undefined && code >= TC.null && code <= TC.enum;
  }

  #stop(reason: string): void {
    this.#limitations.push(
      `${reason}, so the ${String(this.bytes.length - this.#position)} byte(s) from offset ${String(this.#position)} were not read.`,
    );
    this.#steps.length = 0;
  }

  #fieldValues(
    descriptor: JavaClassDescriptor,
    from: number,
    end: number,
  ): void {
    for (let index = from; index < end; index++) {
      const field = descriptor.fields[index]!;
      const width = PRIMITIVE_BYTES.get(field.code);
      if (width === undefined) {
        this.#steps.push(() => this.#fieldValues(descriptor, index + 1, end));
        this.#content(false);
        return;
      }
      this.#take(width, "field value");
    }
  }

  #array(descriptor: JavaClassDescriptor, offset: number): void {
    this.#assign(VALUE);
    const code = descriptor.name?.[0] === "[" ? descriptor.name[1] : undefined;
    const width = code === undefined ? undefined : PRIMITIVE_BYTES.get(code);
    if (width === undefined && code !== "L" && code !== "[")
      throw this.#malformed("array class name is invalid", offset, "class");
    const count = this.#u32("array length");
    if (width === undefined) this.#elements(count);
    else this.#take(count * width, "array values");
  }

  #elements(count: number): void {
    let remaining = count;
    while (remaining > 0 && this.bytes[this.#position] === TC.null) {
      this.#position++;
      remaining--;
    }
    if (remaining === 0) return;
    this.#steps.push(() => this.#elements(remaining - 1));
    this.#content(false);
  }
}
