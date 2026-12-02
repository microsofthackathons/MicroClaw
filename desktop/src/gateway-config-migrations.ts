type JsonObject = Record<string, unknown>;

function objectOrEmpty(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

export function removeGatewayAddedMigrationMarkers(
  meta: JsonObject,
  expectedMeta: JsonObject,
): void {
  const value = meta.migrations;
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const migrations = value as JsonObject;
  const expectedMigrations = objectOrEmpty(expectedMeta.migrations);
  // OpenClaw 2026.11.13 also records completed skill migrations on
  // config.apply. Only a newly added true marker is metadata; existing values
  // and all actual policy changes remain part of the guarded comparison.
  for (const marker of [
    "modelPolicyAllowlist",
    "utilityModelSeparation",
    "skillWorkshopPlugin",
    "skillLibraryToolSplit",
  ]) {
    if (!Object.hasOwn(expectedMigrations, marker) && migrations[marker] === true)
      delete migrations[marker];
  }
  if (!Object.hasOwn(expectedMeta, "migrations") && Object.keys(migrations).length === 0)
    delete meta.migrations;
}
