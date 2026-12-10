import { build } from "plist";

/** An XML keyed archive with one string addressed by a CF$UID reference. */
export const xmlKeyedArchiveLeaf = build({
  $archiver: "NSKeyedArchiver",
  $version: 100000,
  $objects: ["$null", "leaf"],
  $top: { root: { CF$UID: 1 } },
});
