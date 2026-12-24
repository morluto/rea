import {
  mftFileNameAttribute,
  mftFileRecord,
  mftListEntry,
  residentMftAttribute,
} from "./ntfsMftExtension.js";

export const mftHeaderPageFixture = (): Buffer =>
  Buffer.concat(
    Array.from({ length: 42 }, (_, slot) =>
      slot === 4 || slot === 33
        ? Buffer.alloc(1024)
        : mftFileRecord(slot, 1, []),
    ),
  );

export const mftAttributedHeaderPageFixture = (): Buffer =>
  Buffer.concat(
    Array.from({ length: 42 }, (_, slot) => {
      if (slot === 4 || slot === 33) return Buffer.alloc(1024);
      if (slot === 1)
        return mftFileRecord(1, 7, [mftFileNameAttribute(3, "linked")], {
          baseReference: (5n << 48n) | 34n,
        });
      if (slot === 2)
        return mftFileRecord(2, 1, [mftFileNameAttribute(1, "early")]);
      if (slot === 34)
        return mftFileRecord(34, 5, [
          mftFileNameAttribute(1, "later"),
          residentMftAttribute(0x20, 2, mftListEntry(0x30, 3, 1, 7)),
        ]);
      return mftFileRecord(slot, 1, []);
    }),
  );

export const mftLargeHeaderPageFixture = (): Buffer =>
  Buffer.concat(
    Array.from({ length: 64 }, (_, slot) =>
      mftFileRecord(
        slot,
        1,
        slot < 32
          ? []
          : [
              mftFileNameAttribute(1, "entry"),
              residentMftAttribute(
                0x20,
                2,
                Buffer.concat(
                  Array.from({ length: 2000 }, (_, index) =>
                    mftListEntry(0x30, index + 1, slot, 1),
                  ),
                ),
              ),
            ],
        { recordBytes: 65536 },
      ),
    ),
  );
