import { create, toBinary } from "@bufbuild/protobuf";
import { FileDescriptorProtoSchema } from "@bufbuild/protobuf/wkt";
import {
  buildManagedPeFixture,
  fixtureUserStringHeap,
} from "../../src/dotnet/ManagedPe.fixture.js";

/** A small proto3 file with two messages and a server-streaming service. */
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

/** A fat method header, so any IL length fits. */
const fatBody = (il: Buffer): Buffer => {
  const header = Buffer.alloc(12);
  header.writeUInt16LE(0x3003, 0);
  header.writeUInt16LE(8, 2);
  header.writeUInt32LE(il.length, 4);
  return Buffer.concat([header, il]);
};
const token = (opcode: number, value: number): Buffer => {
  const instruction = Buffer.alloc(5);
  instruction[0] = opcode;
  instruction.writeUInt32LE(value, 1);
  return instruction;
};
/** MemberRef 1 is Convert.FromBase64String, MemberRef 2 String.Concat. */
const FROM_BASE64 = 0x0a00_0001;
const CONCAT = 0x0a00_0002;
/** TypeRef 2, the array element type the fixture names. */
const ELEMENT_TYPE = 0x0100_0002;

/**
 * IL that joins the literals the way C# compiles `string.Concat`: up to four
 * as arguments, more through a `string[]`, then passes the result to
 * `Convert.FromBase64String` and stores it, as protoc's C# output does.
 */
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
  return fatBody(
    Buffer.concat([...joined, token(0x28, FROM_BASE64), Buffer.of(0x26, 0x2a)]),
  );
};

/**
 * A managed assembly whose `Demo.GreeterReflection..cctor` passes `literals`
 * to System.Convert.FromBase64String through String.Concat, as protoc's C#
 * output does. `loads` picks which literal each load reads.
 */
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
    // MemberRefParent: TypeRef (tag 1) row 2, after TargetFrameworkAttribute.
    memberRefParentRaw: (2 << 3) | 1,
    memberRefNames: [options.decodeName ?? "FromBase64String", "Concat"],
    // static byte[] (string)
    memberRefSignature: Buffer.of(0x00, 0x01, 0x1d, 0x05, 0x0e),
  });
};

/** Base64 in 24-character literals, as a generator splits it across lines. */
export const splitBase64 = (bytes: Uint8Array) =>
  Buffer.from(bytes)
    .toString("base64")
    .match(/.{1,24}/gu) ?? [];
