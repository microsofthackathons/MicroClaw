// Extend only after auditing protected persistence and running a synthetic round trip.
export function isReviewedCredentialRuntime(metadata) {
  return metadata?.name === "openclaw" && ["2026.10.10", "2026.11.13"].includes(metadata.version);
}

// Match the public facade, not an implementation chunk that exports minified aliases.
export function exportsNamed(source, names) {
  const exported = new Set(
    [...source.matchAll(/\bexport\s*\{([^}]+)\}/g)].flatMap((match) =>
      match[1].split(",").map((entry) =>
        entry
          .trim()
          .split(/\s+as\s+/)
          .at(-1),
      ),
    ),
  );
  return names.every((name) => exported.has(name));
}
