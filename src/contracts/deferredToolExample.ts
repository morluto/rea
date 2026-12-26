import type { ToolExample } from "./toolContractTypes.js";

export const deferredToolExample = <
  const Title extends string,
  const Input extends ToolExample["input"],
>(
  title: Title,
  build: () => Input,
) => {
  let input: Input | undefined;
  return {
    title,
    get input() {
      return (input ??= build());
    },
  } as const satisfies ToolExample;
};
