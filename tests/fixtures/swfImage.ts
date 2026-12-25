import { deflateSync } from "node:zlib";
import { pngFromIdat } from "./pngChunk.js";

export const embeddedImages = () => ({
  jpeg: Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAQDAwMDAgQDAwMEBAQFBgoGBgUFBgwICQcKDgwPDg4MDQ0PERYTDxAVEQ0NExoTFRcYGRkZDxIbHRsYHRYYGRj/wAALCAACAAMBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAABv/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AEv/Z",
    "base64",
  ),
  png: pngFromIdat(3, 2, 2, deflateSync(Buffer.alloc(20))),
  gif: Buffer.from(
    "R0lGODlhAwACAPAAAAAAAAAAACH5BAEAAAAALAAAAAADAAIAAAIChF8AOw==",
    "base64",
  ),
});

export const splitImagePayload = (
  code: 35 | 90,
  image: Buffer,
  alpha: Buffer = Buffer.alloc(0),
) => {
  const header = Buffer.alloc(code === 35 ? 6 : 8);
  header.writeUInt16LE(37);
  header.writeUInt32LE(image.length, 2);
  if (code === 90) header.writeUInt16LE(128, 6);
  return Buffer.concat([header, image, alpha]);
};
