import {
  ROMFS_ALIGNMENT,
  ROMFS_HEADER_BYTES,
  ROMFS_MAGIC,
  ROMFS_SUPERBLOCK_CHECKSUM_BYTES,
  romfsPaddedStringBytes,
  romfsWordSum,
} from "./romfs.js";

export type RomfsFixtureNode =
  | {
      readonly kind: "file";
      readonly name: string | Uint8Array;
      readonly content: string | Uint8Array;
      readonly executable?: boolean;
      readonly corruptHeaderChecksum?: boolean;
      readonly overrideSize?: number;
    }
  | {
      readonly kind: "directory";
      readonly name: string | Uint8Array;
      readonly executable?: boolean;
      readonly includeDotEntries?: boolean;
      readonly children: readonly RomfsFixtureNode[];
      readonly corruptHeaderChecksum?: boolean;
    }
  | {
      readonly kind: "symlink";
      readonly name: string | Uint8Array;
      readonly target: string | Uint8Array;
      readonly corruptHeaderChecksum?: boolean;
      readonly overrideSize?: number;
    }
  | {
      readonly kind: "hardlink";
      readonly name: string | Uint8Array;
      /** Exact target path in the fixture, or explicit raw header offset. */
      readonly targetPath?: string;
      readonly targetOffset?: number;
      readonly executable?: boolean;
      readonly corruptHeaderChecksum?: boolean;
    }
  | {
      readonly kind: "block-device" | "character-device";
      readonly name: string | Uint8Array;
      readonly major: number;
      readonly minor: number;
      readonly corruptHeaderChecksum?: boolean;
    }
  | {
      readonly kind: "socket" | "fifo";
      readonly name: string | Uint8Array;
      readonly corruptHeaderChecksum?: boolean;
    };

export interface RomfsFixtureOptions {
  readonly volumeName?: string | Uint8Array;
  readonly entries: readonly RomfsFixtureNode[];
  readonly includeRootDotEntries?: boolean;
  readonly corruptSuperblockChecksum?: boolean;
  readonly trailingBytes?: number | Uint8Array;
  readonly overrideFullSize?: number;
  readonly truncateTo?: number;
}

export interface BuiltRomfsFixture {
  readonly bytes: Buffer;
  /** Header byte offset for each non-dot node by slash-separated path. */
  readonly headerOffsets: ReadonlyMap<string, number>;
  readonly firstHeaderOffset: number;
  readonly fullSize: number;
}

const align16 = (value: number): number =>
  value === 0 ? 0 : Math.ceil(value / ROMFS_ALIGNMENT) * ROMFS_ALIGNMENT;

const toBuffer = (value: string | Uint8Array): Buffer =>
  typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);

const paddedString = (raw: Buffer): Buffer => {
  const padded = Buffer.alloc(romfsPaddedStringBytes(raw.length));
  raw.copy(padded, 0);
  return padded;
};

const TYPE_CODE: Readonly<Record<RomfsFixtureNode["kind"], number>> = {
  hardlink: 0,
  directory: 1,
  file: 2,
  symlink: 3,
  "block-device": 4,
  "character-device": 5,
  socket: 6,
  fifo: 7,
};

interface PlannedEntry {
  readonly path: string | null;
  readonly isDot: boolean;
  readonly typeCode: number;
  readonly executable: boolean;
  readonly nameBytes: Buffer;
  readonly paddedName: Buffer;
  readonly dataBytes: Buffer;
  readonly declaredSize: number;
  readonly headerOffset: number;
  readonly headerTotalBytes: number;
  readonly totalBytes: number;
  nextOffset: number;
  specInfo: number;
  readonly hardlinkTargetPath?: string;
  readonly dotTargetDirOffset?: number;
  readonly corruptHeaderChecksum: boolean;
}

/**
 * Build a synthetic Linux romfs image matching Documentation/filesystems/romfs.rst.
 * Supports valid images, checksum corruption, trailing bytes, truncation,
 * symlinks, hardlinks, and special device/socket/FIFO nodes.
 */
export const buildRomfsImage = (
  options: RomfsFixtureOptions,
): BuiltRomfsFixture => {
  const volumeNameBuf = toBuffer(options.volumeName ?? "romfs-test");
  const paddedVolumeName = paddedString(volumeNameBuf);
  const firstHeaderOffset = ROMFS_HEADER_BYTES + paddedVolumeName.length;
  const planned: PlannedEntry[] = [];
  const headerOffsets = new Map<string, number>();

  let cursor = firstHeaderOffset;

  const planDirectory = (
    nodes: readonly RomfsFixtureNode[],
    prefix: string,
    includeDotEntries: boolean,
    selfDirFirstChildPlaceholder: { offset: number },
    parentDirFirstChildOffset: number,
  ): number => {
    const chainStart = cursor;
    selfDirFirstChildPlaceholder.offset = chainStart;
    const siblingEntries: PlannedEntry[] = [];
    const subdirs: {
      readonly entry: PlannedEntry;
      readonly node: Extract<RomfsFixtureNode, { kind: "directory" }>;
      readonly path: string;
    }[] = [];

    const addDotEntry = (dotName: "." | "..", targetOffset: number): void => {
      const nameBytes = Buffer.from(dotName, "ascii");
      const paddedName = paddedString(nameBytes);
      const headerTotalBytes = ROMFS_HEADER_BYTES + paddedName.length;
      const entry: PlannedEntry = {
        path: null,
        isDot: true,
        typeCode: dotName === "." && prefix === "" ? 1 : 0,
        executable: false,
        nameBytes,
        paddedName,
        dataBytes: Buffer.alloc(0),
        declaredSize: 0,
        headerOffset: cursor,
        headerTotalBytes,
        totalBytes: headerTotalBytes,
        nextOffset: 0,
        specInfo: targetOffset,
        corruptHeaderChecksum: false,
      };
      cursor += headerTotalBytes;
      planned.push(entry);
      siblingEntries.push(entry);
    };

    if (includeDotEntries) {
      addDotEntry(".", chainStart);
      addDotEntry("..", parentDirFirstChildOffset);
    }

    for (const node of nodes) {
      const nameBytes = toBuffer(node.name);
      const nameStr =
        typeof node.name === "string"
          ? node.name
          : nameBytes.toString("latin1");
      const nodePath = prefix === "" ? nameStr : `${prefix}/${nameStr}`;
      const paddedName = paddedString(nameBytes);
      const headerTotalBytes = ROMFS_HEADER_BYTES + paddedName.length;

      let dataBytes: Buffer = Buffer.alloc(0);
      let declaredSize = 0;
      let specInfo = 0;
      let executable = false;
      let hardlinkTargetPath: string | undefined;

      if (node.kind === "file") {
        dataBytes = toBuffer(node.content);
        declaredSize = node.overrideSize ?? dataBytes.length;
        executable = node.executable ?? false;
      } else if (node.kind === "symlink") {
        dataBytes = toBuffer(node.target);
        declaredSize = node.overrideSize ?? dataBytes.length;
      } else if (node.kind === "directory") {
        executable = node.executable ?? true;
      } else if (node.kind === "hardlink") {
        executable = node.executable ?? false;
        specInfo = node.targetOffset ?? 0;
        hardlinkTargetPath = node.targetPath;
      } else if (
        node.kind === "block-device" ||
        node.kind === "character-device"
      ) {
        specInfo =
          (((node.major & 0xffff) << 16) | (node.minor & 0xffff)) >>> 0;
      }

      const paddedDataLen = align16(dataBytes.length);
      const totalBytes = headerTotalBytes + paddedDataLen;
      const entry: PlannedEntry = {
        path: nodePath,
        isDot: false,
        typeCode: TYPE_CODE[node.kind],
        executable,
        nameBytes,
        paddedName,
        dataBytes,
        declaredSize,
        headerOffset: cursor,
        headerTotalBytes,
        totalBytes,
        nextOffset: 0,
        specInfo,
        ...(hardlinkTargetPath === undefined ? {} : { hardlinkTargetPath }),
        corruptHeaderChecksum: node.corruptHeaderChecksum ?? false,
      };
      headerOffsets.set(nodePath, cursor);
      cursor += totalBytes;
      planned.push(entry);
      siblingEntries.push(entry);

      if (node.kind === "directory") {
        subdirs.push({ entry, node, path: nodePath });
      }
    }

    for (let i = 0; i < siblingEntries.length - 1; i++) {
      siblingEntries[i]!.nextOffset = siblingEntries[i + 1]!.headerOffset;
    }

    for (const sub of subdirs) {
      const hasChildren =
        sub.node.children.length > 0 || (sub.node.includeDotEntries ?? true);
      if (hasChildren) {
        const subPlaceholder = { offset: 0 };
        sub.entry.specInfo = planDirectory(
          sub.node.children,
          sub.path,
          sub.node.includeDotEntries ?? true,
          subPlaceholder,
          chainStart,
        );
      }
    }

    return chainStart;
  };

  if (options.entries.length > 0 || (options.includeRootDotEntries ?? true)) {
    const rootPlaceholder = { offset: firstHeaderOffset };
    planDirectory(
      options.entries,
      "",
      options.includeRootDotEntries ?? true,
      rootPlaceholder,
      firstHeaderOffset,
    );
  }

  for (const entry of planned) {
    if (entry.hardlinkTargetPath !== undefined) {
      const resolved = headerOffsets.get(entry.hardlinkTargetPath);
      if (resolved === undefined)
        throw new Error(
          `Unknown romfs hardlink target path: ${entry.hardlinkTargetPath}`,
        );
      entry.specInfo = resolved;
    }
  }

  const computedFullSize = cursor;
  const declaredFullSize = options.overrideFullSize ?? computedFullSize;
  const image = Buffer.alloc(computedFullSize);

  image.write(ROMFS_MAGIC, 0, "ascii");
  image.writeUInt32BE(declaredFullSize >>> 0, 8);
  image.writeUInt32BE(0, 12);
  paddedVolumeName.copy(image, ROMFS_HEADER_BYTES);

  for (const entry of planned) {
    const nextWord =
      ((entry.nextOffset & 0xfffffff0) |
        (entry.executable ? 0x08 : 0) |
        (entry.typeCode & 0x07)) >>>
      0;
    image.writeUInt32BE(nextWord, entry.headerOffset);
    image.writeUInt32BE(entry.specInfo >>> 0, entry.headerOffset + 4);
    image.writeUInt32BE(entry.declaredSize >>> 0, entry.headerOffset + 8);
    image.writeUInt32BE(0, entry.headerOffset + 12);
    entry.paddedName.copy(image, entry.headerOffset + ROMFS_HEADER_BYTES);

    const headerSum = romfsWordSum(
      image.subarray(
        entry.headerOffset,
        entry.headerOffset + entry.headerTotalBytes,
      ),
    );
    let headerChecksum = (0x1_0000_0000 - headerSum) >>> 0;
    if (entry.corruptHeaderChecksum) {
      headerChecksum = (headerChecksum ^ 0x0000_0001) >>> 0;
    }
    image.writeUInt32BE(headerChecksum, entry.headerOffset + 12);

    if (entry.dataBytes.length > 0) {
      entry.dataBytes.copy(image, entry.headerOffset + entry.headerTotalBytes);
    }
  }

  const checksumWindow = Math.min(
    ROMFS_SUPERBLOCK_CHECKSUM_BYTES,
    computedFullSize,
  );
  const superSum = romfsWordSum(image.subarray(0, checksumWindow));
  let superChecksum = (0x1_0000_0000 - superSum) >>> 0;
  if (options.corruptSuperblockChecksum) {
    superChecksum = (superChecksum ^ 0x0000_0001) >>> 0;
  }
  image.writeUInt32BE(superChecksum, 12);

  let finalBytes: Buffer = image;
  if (options.trailingBytes !== undefined) {
    const tail =
      typeof options.trailingBytes === "number"
        ? Buffer.alloc(options.trailingBytes, 0xaa)
        : Buffer.from(options.trailingBytes);
    finalBytes = Buffer.concat([image, tail]);
  }
  if (options.truncateTo !== undefined) {
    finalBytes = Buffer.from(finalBytes.subarray(0, options.truncateTo));
  }

  return {
    bytes: finalBytes,
    headerOffsets,
    firstHeaderOffset,
    fullSize: declaredFullSize,
  };
};
