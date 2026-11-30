import fs from "node:fs";

/** Retry short-lived file locks without replacing either path or hiding a permanent failure. */
export function renameDirectoryWithRetry(
  source: fs.PathLike,
  destination: fs.PathLike,
  {
    rename = fs.renameSync,
    wait = (milliseconds: number) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
    },
  }: {
    rename?: typeof fs.renameSync;
    wait?: (milliseconds: number, retry: { attempt: number; errorCode: string }) => void;
  } = {},
): void {
  for (let attempt = 0; ; attempt++) {
    try {
      rename(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
      wait(100 * (attempt + 1), { attempt: attempt + 1, errorCode: code! });
    }
  }
}
