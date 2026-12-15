import {
  binaryPlistAscii,
  binaryPlistFromObjects,
  binaryPlistUid,
} from "./binaryPlistObjectTable.js";

/** NSKeyedArchiver with a caller-sized UID for `$top.root`. */
export const keyedArchiveUidBytes = (
  width = 3,
  uidValue = 0x010203n,
): Buffer => {
  return binaryPlistFromObjects([
    Buffer.from([0xd3, 1, 3, 4, 2, 8, 5]),
    binaryPlistAscii("$archiver"),
    binaryPlistAscii("NSKeyedArchiver"),
    binaryPlistAscii("$objects"),
    binaryPlistAscii("$top"),
    Buffer.from([0xd1, 6, 7]),
    binaryPlistAscii("root"),
    binaryPlistUid(width, uidValue),
    Buffer.from([0xa2, 9, 10]),
    binaryPlistAscii("$null"),
    binaryPlistAscii("payload"),
  ]);
};
