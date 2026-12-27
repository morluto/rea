export const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((okResolve, failReject) => {
    resolve = okResolve;
    reject = failReject;
  });
  return { promise, resolve, reject };
};
