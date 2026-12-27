import { it } from "vitest";

import {
  assertCompetingLoaderOwnership,
  competingLoaderNames,
} from "../../support/javascriptLiteralLoaderOwnership.js";

it.each(competingLoaderNames)(
  "preserves competing loader ownership for %s",
  assertCompetingLoaderOwnership,
);
