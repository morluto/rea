import { AnalysisProviderRegistry } from "../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../src/application/binary/BinarySessionComposition.js";
import { ManagedStaticProvider } from "../../src/dotnet/ManagedStaticProvider.js";

export const createManagedStaticTestSession = () =>
  composeBinarySession(new AnalysisProviderRegistry([]), [
    new ManagedStaticProvider(),
  ]);
