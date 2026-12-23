import {
  RECORDED_DEFAULT_CATALOG_IDENTITY,
  type CatalogIdentitySnapshot,
} from "./recordedCatalogDigests.js";

export const loadDefaultCatalogIdentity =
  async (): Promise<CatalogIdentitySnapshot> =>
    RECORDED_DEFAULT_CATALOG_IDENTITY ??
    (await import("./catalogIdentity.js")).DEFAULT_CATALOG_IDENTITY;
