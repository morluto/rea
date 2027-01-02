import { swfMovie, swfTag, traceAbc } from "./swfMovie.js";

export const mtascEcho = () => {
  const init = Buffer.concat([
    Buffer.of(0x88, 69, 0, 10, 0),
    Buffer.from(
      "Echo\0_global\0prototype\0main\0postcard\0get\0set\0to\0key\0ASSetPropFlags\0",
    ),
    Buffer.from(
      "96020008001c12129d0200c60096020008011c96020008008e0800000000" +
        "0319000000870100004f960400040008024e870100011796040004000803" +
        "8e08000000000429007700960200080426961a0008050701000000080607" +
        "020000000807070300000007030000004387010002179605000700000000" +
        "87010003179602000402558701000096010002499d020027009604000808" +
        "04003c9607000403070a0000000c960400040208081c4e47870100031799" +
        "0200cbff9602000403264f960f000701000000020401070300000008093d" +
        "1700",
      "hex",
    ),
  ]);
  const main = Buffer.concat([
    Buffer.of(0x88, 28, 0, 4, 0),
    Buffer.from("MTASC_MAIN\0this\0Echo\0main\0"),
    Buffer.from(
      "9602000800870100001796020008011c960700070100000008021c9602000803521700",
      "hex",
    ),
  ]);
  const id = Buffer.of(0, 0x50);
  const movie = swfMovie(
    [
      swfTag(39, Buffer.concat([id, Buffer.of(1, 0, 0, 0)])),
      swfTag(
        56,
        Buffer.concat([Buffer.of(1, 0), id, Buffer.from("__Packages.Echo\0")]),
      ),
      swfTag(59, Buffer.concat([id, init])),
      swfTag(12, main),
      swfTag(1),
    ],
    "CWS",
  );
  movie[3] = 6;
  return { movie, scripts: [init, main] };
};

export const haxeBatches = () => {
  const code = Buffer.from(
    "240073d7d11b140000041800003400003a00004400004e0000103c0000" +
      "100e000009c203d324030e04000010060000d3d215ecffff10200000" +
      "c203101a0000d32402c573d710100000d32403c573d710060000d32404c573d7d348",
    "hex",
  );
  const abc = traceAbc([...code], {
    signature: [2, 0, 0, 0, 0, 0],
    locals: 4,
    secondBody: [0x47],
    scriptTable: [1, 1, 0],
  });
  const movie = swfMovie([
    swfTag(69, Buffer.of(8, 0, 0, 0)),
    swfTag(82, Buffer.concat([Buffer.alloc(5), abc])),
    swfTag(1),
  ]);
  movie[3] = 10;
  return { movie, scripts: [abc] };
};
