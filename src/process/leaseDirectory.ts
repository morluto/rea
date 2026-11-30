import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Root of one lease family: the platform temp directory, then the family and
 * its owner.
 *
 * A fixed `"/tmp"` spelling is not a temp directory on Windows. `path.join`
 * turns it into the drive-relative `"\\tmp"`, so the same lease identity
 * resolves to a different directory for each current drive and two runs can
 * hold the same lease. The platform temp directory is absolute on every host,
 * so every caller reaches one directory per identity.
 */
export const leaseDirectory = (
  family: string,
  owner: string | number,
): string => join(tmpdir(), `${family}-${String(owner)}`);
