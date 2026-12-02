import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

// Keep the previous report intact if Windows temporarily denies replacement.
export async function atomicWrite(filename, contents, options = {}) {
  const rename = options.rename ?? fs.rename;
  const wait = options.wait ?? delay;
  const platform = options.platform ?? process.platform;
  await fs.mkdir(path.dirname(filename), { recursive: true });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, contents, { flag: "wx" });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, filename);
        return;
      } catch (error) {
        if (
          platform !== "win32" ||
          !["EPERM", "EACCES", "EBUSY"].includes(error.code) ||
          attempt >= 7
        )
          throw error;
        await wait(Math.min(25 * 2 ** attempt, 400));
      }
    }
  } finally {
    await fs.unlink(temporary).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
