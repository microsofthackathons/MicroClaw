/** Bound read-only automation requests whose underlying API has no timeout option. */
export async function bounded(operation, milliseconds, code = "AUTOMATION_TIMEOUT") {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(code)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
