const steps = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
  11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
];

const adjustments = [
  [-1, 2],
  [-1, -1, 2, 4],
  [-1, -1, -1, -1, 2, 4, 6, 8],
  [-1, -1, -1, -1, -1, -1, -1, -1, 1, 2, 4, 6, 8, 10, 13, 16],
];

const packetFrames = 4096;

const encodedBytes = (frames: number, channels: number, width: number) => {
  const packets = Math.ceil(frames / packetFrames);
  const bits = 2 + channels * (22 * packets + width * (frames - packets));
  return Math.ceil(bits / 8);
};

export const swfAdpcm = (bytes: Buffer, frames: number, channels: 1 | 2) => {
  if (!frames || !bytes.length) return undefined;
  const codeSize = bytes[0]! >> 6;
  const width = codeSize + 2;
  if (encodedBytes(frames, channels, width) !== bytes.length) return undefined;
  const sign = 1 << (width - 1);
  const adjust = adjustments[codeSize]!;
  return (out: Buffer) => {
    let bit = 2;
    const read = (size: number) => {
      const at = bit >>> 3;
      const end = (bit & 7) + size;
      bit += size;
      const window =
        (bytes[at]! << 16) | ((bytes[at + 1] ?? 0) << 8) | (bytes[at + 2] ?? 0);
      return (window >>> (24 - end)) & ((1 << size) - 1);
    };
    const values = new Int16Array(channels);
    const indices = new Uint8Array(channels);
    let offset = 0;
    for (let frame = 0; frame < frames; frame++) {
      for (let channel = 0; channel < channels; channel++) {
        if (frame % packetFrames === 0) {
          values[channel] = read(16);
          indices[channel] = read(6);
        } else {
          const code = read(width);
          const index = indices[channel]!;
          let step = steps[index]!;
          let delta = 0;
          for (let mask = sign >> 1; mask; mask >>= 1) {
            if (code & mask) delta += step;
            step >>= 1;
          }
          delta += step;
          const next = values[channel]! + (code & sign ? -delta : delta);
          values[channel] = Math.min(32767, Math.max(-32768, next));
          indices[channel] = Math.min(
            steps.length - 1,
            Math.max(0, index + adjust[code & (sign - 1)]!),
          );
        }
        out.writeInt16LE(values[channel]!, offset);
        offset += 2;
      }
    }
  };
};

export const swfAdpcmBlock = (bytes: Buffer, channels: 1 | 2) => {
  if (!bytes.length) return undefined;
  const width = (bytes[0]! >> 6) + 2;
  const bits = bytes.length * 8 - 2;
  const perPacket = channels * (22 + (packetFrames - 1) * width);
  const complete = Math.floor(bits / perPacket);
  const remaining = (bits % perPacket) - 22 * channels;
  const tail =
    remaining < 0 ? 0 : 1 + Math.floor(remaining / (channels * width));
  const frames = complete * packetFrames + tail;
  if (frames > 1 && encodedBytes(frames - 1, channels, width) === bytes.length)
    return undefined;
  const decode = swfAdpcm(bytes, frames, channels);
  return decode && { frames, decode };
};
