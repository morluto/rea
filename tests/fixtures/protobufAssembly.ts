import { fatMethodBody } from "../../scripts/fixtures/managed/pe.mjs";
import { create, toBinary } from "@bufbuild/protobuf";
import { FileDescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import {
  buildManagedPeFixture,
  fixtureUserStringHeap,
} from "../../src/dotnet/ManagedPe.fixture.js";

export const descriptor = (dependencies: string[] = []) =>
  toBinary(
    FileDescriptorProtoSchema,
    create(FileDescriptorProtoSchema, {
      name: "greeter.proto",
      package: "demo",
      syntax: "proto3",
      dependency: dependencies,
      messageType: [{ name: "HelloRequest" }, { name: "HelloReply" }],
      service: [
        {
          name: "Greeter",
          method: [
            {
              name: "SayHello",
              inputType: ".demo.HelloRequest",
              outputType: ".demo.HelloReply",
              serverStreaming: true,
            },
          ],
        },
      ],
    }),
  );

export const namedDescriptor = (name: string, message: string) =>
  toBinary(
    FileDescriptorProtoSchema,
    create(FileDescriptorProtoSchema, {
      name,
      package: "demo",
      syntax: "proto3",
      messageType: [{ name: message }],
    }),
  );

const token = (opcode: number, value: number): Buffer => {
  const instruction = Buffer.alloc(5);
  instruction[0] = opcode;
  instruction.writeUInt32LE(value, 1);
  return instruction;
};
const FROM_BASE64 = 0x0a00_0001;
const CONCAT = 0x0a00_0002;
const ELEMENT_TYPE = 0x0100_0002;

const staticConstructor = (literals: readonly number[]): Buffer => {
  const load = (literal: number) => token(0x72, literal);
  const joined =
    literals.length <= 4
      ? [...literals.map(load), token(0x28, CONCAT)]
      : [
          Buffer.of(0x1f, literals.length),
          token(0x8d, ELEMENT_TYPE),
          ...literals.flatMap((literal, index) => [
            Buffer.of(0x25, 0x1f, index),
            load(literal),
            Buffer.of(0xa2),
          ]),
          token(0x28, CONCAT),
        ];
  return fatMethodBody(
    Buffer.concat([...joined, token(0x28, FROM_BASE64), Buffer.of(0x26, 0x2a)]),
  );
};

export const assembly = (
  literals: readonly string[],
  options: {
    readonly loads?: readonly number[];
    readonly decodeName?: string;
  } = {},
) => {
  const { heap, tokens } = fixtureUserStringHeap(literals);
  return buildManagedPeFixture({
    typeNamespace: "Demo",
    typeName: "GreeterReflection",
    methodName: ".cctor",
    ilBody: staticConstructor(
      (options.loads ?? literals.map((_, index) => index)).map((index) =>
        Number.parseInt(tokens[index]!, 16),
      ),
    ),
    userStringHeap: heap,
    typeReferences: [{ namespace: "System", name: "Convert" }],
    memberRefParentRaw: (2 << 3) | 1,
    memberRefNames: [options.decodeName ?? "FromBase64String", "Concat"],
    memberRefSignature: Buffer.of(0x00, 0x01, 0x1d, 0x05, 0x0e),
  });
};

export const assemblyWithDescriptors = (descriptors: readonly Uint8Array[]) => {
  const { heap, tokens } = fixtureUserStringHeap(
    descriptors.map((bytes) => Buffer.from(bytes).toString("base64")),
  );
  return buildManagedPeFixture({
    typeNamespace: "Demo",
    typeName: "DescriptorReflection",
    methodName: ".cctor",
    ilBody: fatMethodBody(
      Buffer.concat([
        ...tokens.flatMap((value) => [
          token(0x72, Number.parseInt(value, 16)),
          token(0x28, FROM_BASE64),
          Buffer.of(0x26),
        ]),
        Buffer.of(0x2a),
      ]),
    ),
    userStringHeap: heap,
    typeReferences: [{ namespace: "System", name: "Convert" }],
    memberRefParentRaw: (2 << 3) | 1,
    memberRefNames: ["FromBase64String"],
    memberRefSignature: Buffer.of(0x00, 0x01, 0x1d, 0x05, 0x0e),
  });
};

export const splitBase64 = (bytes: Uint8Array) =>
  Buffer.from(bytes)
    .toString("base64")
    .match(/.{1,24}/gu) ?? [];
