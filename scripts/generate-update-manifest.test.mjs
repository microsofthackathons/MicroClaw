import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildUpdateManifest,
  extractChangelogNotes,
  normalizeReleaseVersion,
} from "./generate-update-manifest.mjs";

test("normalizeReleaseVersion strips leading v and rejects non-numeric versions", () => {
  assert.equal(normalizeReleaseVersion("v1.0.3"), "1.0.3");
  assert.equal(normalizeReleaseVersion("1.2.3"), "1.2.3");
  assert.throws(() => normalizeReleaseVersion("1.0.3-beta.1"), /numeric/u);
  assert.throws(() => normalizeReleaseVersion(""), /numeric/u);
});

test("extractChangelogNotes reads only the requested release section and strips commit links", () => {
  const changelog = `# Changelog

## [1.0.3](https://github.com/org/repo/compare/v1.0.2...v1.0.3) (2026-12-05)

### Features

* **about:** show MicroClaw version and commit ([#418](https://github.com/org/repo/issues/418)) ([c5134c3](https://github.com/org/repo/commit/c5134c3))

### Bug Fixes

* **agents:** unify native deletion ([02f30c4](https://github.com/org/repo/commit/02f30c4))

## [1.0.2](https://github.com/org/repo/releases/tag/v1.0.2) (2026-12-02)

### Features

* previous release note ([4ad638e](https://github.com/org/repo/commit/4ad638e))
`;

  assert.deepEqual(extractChangelogNotes(changelog, "v1.0.3"), [
    "about: show MicroClaw version and commit (#418)",
    "agents: unify native deletion",
  ]);
  assert.deepEqual(extractChangelogNotes(changelog, "1.0.2"), ["previous release note"]);
  assert.deepEqual(extractChangelogNotes(changelog, "9.9.9"), []);
});

test("buildUpdateManifest produces a schema-valid manifest without openclawVersion", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "microclaw-update-manifest-"));
  try {
    const installerPath = path.join(dir, "MicroClawSetup.exe");
    const payload = Buffer.from("synthetic-installer-bytes", "utf8");
    fs.writeFileSync(installerPath, payload);
    const expectedSha = createHash("sha256").update(payload).digest("hex");

    const changelogPath = path.join(dir, "CHANGELOG.md");
    fs.writeFileSync(
      changelogPath,
      "# Changelog\n\n## [1.0.3](https://example.com) (2026-12-05)\n\n### Features\n\n* Add build commit to About view ([abcdef1](https://example.com/commit/abcdef1))\n",
      "utf8",
    );

    const manifest = buildUpdateManifest({
      version: "v1.0.3",
      installerPath,
      downloadUrl: "https://github.com/org/repo/releases/download/v1.0.3/MicroClawSetup.exe",
      changelogPath,
      releasedAt: "2026-12-05T02:00:00.000Z",
    });

    assert.deepEqual(manifest, {
      version: "1.0.3",
      downloadUrl: "https://github.com/org/repo/releases/download/v1.0.3/MicroClawSetup.exe",
      releasedAt: "2026-12-05T02:00:00.000Z",
      sha256: expectedSha,
      releaseNotes: ["Add build commit to About view"],
    });
    assert.equal("openclawVersion" in manifest, false);

    assert.throws(
      () =>
        buildUpdateManifest({
          version: "1.0.3",
          installerPath,
          downloadUrl: "http://insecure.example.com/MicroClawSetup.exe",
        }),
      /https/u,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
