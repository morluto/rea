export class NonzeroByteCounts {
  nonzeroBytes = 0;
  firstNonzero: number | undefined;

  observe(bytes: Uint8Array, offset: number): void {
    let first = 0;
    while (first < bytes.length && bytes[first] === 0) first++;
    if (first === bytes.length) return;
    this.firstNonzero ??= offset + first;
    let count = 1;
    for (let index = first + 1; index < bytes.length; index++)
      if (bytes[index] !== 0) count++;
    this.nonzeroBytes += count;
  }
}
