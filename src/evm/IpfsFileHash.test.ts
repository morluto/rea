import { describe, expect, it } from "vitest";

import { IPFS_MAX_FILE_BYTES, ipfsFileCid } from "./IpfsFileHash.js";

describe("IPFS file multihash", () => {
  it.each([
    ["an empty file", "", "QmbFMke1KXqnYyBBWxB74N4c5SBnJMVAiMNRcGu6x1AwQH"],
    [
      "a small file",
      "hello world\n",
      "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o",
    ],
  ])("matches %s", (_, content, expected) => {
    expect(ipfsFileCid(Buffer.from(content))).toBe(expected);
  });

  it("changes when a byte in a later chunk changes", () => {
    const content = Buffer.alloc(262_144 * 2 + 1, 0x61);
    const changed = Buffer.from(content);
    changed[changed.length - 1] = 0x62;
    expect(ipfsFileCid(content)).not.toBe(ipfsFileCid(changed));
  });

  it("declines files needing a deeper tree", () => {
    expect(ipfsFileCid(Buffer.alloc(IPFS_MAX_FILE_BYTES + 1))).toBe(undefined);
  });
});
