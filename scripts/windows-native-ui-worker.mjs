const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const run = async () => {
  const raw = await readStdin();
  const payload = JSON.parse(raw);
  const { addonPath, addonIdentity, request } = payload;
  const module = { exports: {} };
  process.dlopen(module, addonPath);
  const addon = module.exports;
  const image = await addon.call("loaded_image_verify", [addonPath]);
  if (
    image.volumeSerial !== addonIdentity.volumeSerial ||
    image.fileId !== addonIdentity.fileId
  )
    throw new Error("Worker loaded a native image other than the verified one");
  const result = await addon.call("ui_observe", [request]);
  process.stdout.write(JSON.stringify(result));
};

run().catch((cause) => {
  const message = cause instanceof Error ? cause.message : String(cause);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
