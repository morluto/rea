export const isSuccessfulHttpStatus = (status: number | null): boolean =>
  status !== null && status >= 200 && status < 300;
