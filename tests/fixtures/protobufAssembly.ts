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

/** `ldstr` each literal in order, `call` member ref 1, `pop`, `ret`, in a tiny body. */
const staticConstructor = (literalTokens: readonly string[]) => {
  const il = Buffer.concat([
    ...literalTokens.map((token) => {
      const instruction = Buffer.alloc(5);
      instruction[0] = 0x72;
      instruction.writeUInt32LE(Number.parseInt(token, 16), 1);
      return instruction;
    }),
    Buffer.of(0x28, 0x01, 0x00, 0x00, 0x0a, 0x26, 0x2a),
  ]);
  if (il.length >= 64) throw new Error("Fixture IL needs a fat header");
  return Buffer.concat([Buffer.of((il.length << 2) | 0x02), il]);
};

/**
 * A managed assembly whose `Demo.GreeterReflection..cctor` passes `literals`
 * to System.Convert.FromBase64String, as protoc's C# output does.
 */
export const assembly = (
  literals: readonly string[],
  options: {
    readonly loads?: readonly number[];
    readonly memberName?: string;
  } = {},
) => {
  const { heap, tokens } = fixtureUserStringHeap(literals);
  return buildManagedPeFixture({
    typeNamespace: "Demo",
    typeName: "GreeterReflection",
    methodName: ".cctor",
    ilBody: staticConstructor(
      (options.loads ?? literals.map((_, index) => index)).map(
        (index) => tokens[index]!,
      ),
    ),
    userStringHeap: heap,
    typeReferences: [{ namespace: "System", name: "Convert" }],
    // MemberRefParent: TypeRef (tag 1) row 2, after TargetFrameworkAttribute.
    memberRefParentRaw: (2 << 3) | 1,
    memberRefName: options.memberName ?? "FromBase64String",
  });
};

/** Base64 in 24-character literals, as a generator splits it across lines. */
export const splitBase64 = (bytes: Uint8Array) =>
  Buffer.from(bytes)
    .toString("base64")
    .match(/.{1,24}/gu) ?? [];
