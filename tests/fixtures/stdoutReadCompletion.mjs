import { once } from "node:events";

// Deliver every byte through the real pipe. Hold only the last write callback
// until the reader acknowledges closing, independently of how stdout chunks it.
const readerClosed = once(process.stdin, "data");
const expected = Number(process.env.REA_TEST_DOCUMENT_BYTES);
let sent = 0;
function afterBytes(length, callback) {
  sent += length;
  if (length === 0 || sent !== expected) return callback;
  return (cause) => {
    if (cause) callback(cause);
    else void readerClosed.then(() => callback());
  };
}

const stdout = process.stdout;
const write = stdout._write;
stdout._write = function (chunk, encoding, callback) {
  return write.call(
    this,
    chunk,
    encoding,
    afterBytes(Buffer.byteLength(chunk, encoding), callback),
  );
};
const writev = stdout._writev;
if (writev) {
  stdout._writev = function (chunks, callback) {
    const length = chunks.reduce(
      (total, { chunk, encoding }) =>
        total + Buffer.byteLength(chunk, encoding),
      0,
    );
    return writev.call(this, chunks, afterBytes(length, callback));
  };
}
