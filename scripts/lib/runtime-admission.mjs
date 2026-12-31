const OLDEST_SUPPORTED_BUN = "1.5.0";

export const unsupportedRuntimeMessage = (range, version, bunVersion) => {
  if (typeof range !== "string" || range.length === 0) return undefined;
  if (satisfiesNodeRange(range, version)) return undefined;
  if (bunVersion !== undefined)
    return (
      `REA requires Bun ${OLDEST_SUPPORTED_BUN} or later; this is Bun ${bunVersion}. ` +
      "Update Bun, for example with `bun upgrade`, then retry. " +
      `You can also use ${supportedReleaseProse(range)} from https://nodejs.org/en/download. ` +
      "You can ask your agent to help."
    );
  return (
    `REA requires ${supportedReleaseProse(range)}; this process runs Node.js ${version}. ` +
    "Install a supported release from https://nodejs.org/en/download, then retry. " +
    "You can ask your agent to help."
  );
};

const supportedReleaseProse = (range) =>
  `Node.js ${range
    .split("||")
    .map((clause) => {
      const floor = /^(\^|>=)\s*(\d+\.\d+\.\d+)$/.exec(clause.trim());
      if (floor === null) return clause.trim();
      return floor[1] === ">="
        ? `${floor[2]}+`
        : `${floor[2].split(".")[0]}.x (>=${floor[2]})`;
    })
    .join(", ")}`;

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const FLOOR = /^(>=|\^)\s*(\d+)\.(\d+)\.(\d+)$/;

export const satisfiesNodeRange = (range, version) => {
  const found = VERSION.exec(version);
  if (found === null) return false;
  const [, major, minor, patch] = found;
  return range.split("||").some((clause) => {
    const floor = FLOOR.exec(clause.trim());
    if (floor === null) return false;
    const [, operator, floorMajor, floorMinor, floorPatch] = floor;
    if (Number(major) !== Number(floorMajor))
      return operator === ">=" && Number(major) > Number(floorMajor);
    if (minor !== floorMinor) return Number(minor) > Number(floorMinor);
    return Number(patch) >= Number(floorPatch);
  });
};
