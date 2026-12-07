import { ProtobufDescriptorsService } from "../application/managed/ProtobufDescriptorsService.js";
import { ProtobufDescriptorsProvider } from "../dotnet/protobuf/ProtobufDescriptorsProvider.js";

/** Compose read-only descriptor recovery without loading or running the assembly. */
export const createProtobufDescriptorsService =
  (): ProtobufDescriptorsService =>
    new ProtobufDescriptorsService(new ProtobufDescriptorsProvider());
