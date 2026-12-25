export const proxySnapshotFixture = () => {
  let reflected = false;
  const proxy = new Proxy(
    { value: 1 },
    {
      getPrototypeOf() {
        reflected = true;
        throw new Error("must not reflect on a proxy");
      },
    },
  );
  return { proxy, reflected: () => reflected };
};
