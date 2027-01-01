import { V8CodeCacheService } from "../application/v8CodeCache/V8CodeCacheService.js";
import { V8CodeCacheProvider } from "../v8/V8CodeCacheProvider.js";

export const createV8CodeCacheService = (): V8CodeCacheService =>
  new V8CodeCacheService(new V8CodeCacheProvider());
