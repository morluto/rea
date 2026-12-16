import { ProtobufDescriptorsService } from "../application/managed/ProtobufDescriptorsService.js";
import { ProtobufDescriptorsProvider } from "../dotnet/protobuf/ProtobufDescriptorsProvider.js";

export const createProtobufDescriptorsService =
  (): ProtobufDescriptorsService =>
    new ProtobufDescriptorsService(new ProtobufDescriptorsProvider());
