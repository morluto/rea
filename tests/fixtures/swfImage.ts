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
