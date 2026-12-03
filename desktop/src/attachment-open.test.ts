import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from "fs/promises";
import * as os from "os";
import * as path from "path";
import {
  prepareAttachmentForOpen,
  resolveInboundMediaPath,
  resolveInboundMediaFile,
  sanitizeAttachmentFileName,
} from "./attachment-open";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "microclaw-open-attachment-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("attachment opening", () => {
  it("opens nested managed quote files, but rejects encoded traversal and junction escapes", async () => {
    const state = await makeTempDir();
    const nested = path.join(state, "media", "inbound", "openclaw-weixin-quotes", "account");
    await mkdir(nested, { recursive: true });
    const file = path.join(nested, "账单.csv");
    await writeFile(file, "data");
    await expect(
      resolveInboundMediaFile(
        state,
        "media://inbound/openclaw-weixin-quotes/account/%E8%B4%A6%E5%8D%95.csv",
      ),
    ).resolves.toBe(file);
    await expect(resolveInboundMediaFile(state, file)).resolves.toBe(file);
    for (const suffix of [
      "a/../secret",
      "a/%2e%2e/secret",
      "a%2f..%2fsecret",
      "a/%5csecret",
      "a/%00secret",
      "a/file:stream",
      "a//file",
      "/file",
    ]) {
      await expect(resolveInboundMediaFile(state, "media://inbound/" + suffix)).rejects.toThrow();
    }
    const outside = path.join(state, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "secret.csv"), "private");
    await symlink(outside, path.join(nested, "link"), "junction");
    await expect(
      resolveInboundMediaFile(
        state,
        "media://inbound/openclaw-weixin-quotes/account/link/secret.csv",
      ),
    ).rejects.toThrow("escaped its root");
  });

  it("falls back to staged files only in configured workspaces", async () => {
    const state = await makeTempDir();
    const workspace = await makeTempDir();
    const folder = path.join(
      workspace,
      "media",
      "inbound",
      "openclaw-staged-666e073c-a291-4955-bd76-3d8a6a281613",
    );
    await mkdir(folder, { recursive: true });
    await mkdir(path.join(state, "media", "inbound"), { recursive: true });
    const staged = path.join(folder, "input-bill.csv");
    await writeFile(staged, "original");
    const request = { mediaPath: "media://inbound/expired.csv", fallbackMediaPath: staged };
    await expect(resolveInboundMediaFile(state, request, [workspace])).resolves.toBe(staged);
    await expect(resolveInboundMediaFile(state, request)).rejects.toThrow();
    const privateFile = path.join(workspace, "media", "inbound", "private.csv");
    await writeFile(privateFile, "private");
    await expect(resolveInboundMediaFile(state, privateFile, [workspace])).rejects.toThrow();
    await symlink(state, path.join(folder, "input-link.csv"), "junction");
    await expect(
      resolveInboundMediaFile(state, path.join(folder, "input-link.csv"), [workspace]),
    ).rejects.toThrow("escaped its root");
  });
  it("sanitizes temp filenames and writes validated base64 content", async () => {
    const tempDir = await makeTempDir();
    const outputPath = await prepareAttachmentForOpen(
      {
        type: "file",
        mimeType: "text/plain",
        fileName: "..\\unsafe?.txt",
        size: 5,
        content: "aGVsbG8=",
      },
      tempDir,
      tempDir,
    );

    expect(path.dirname(outputPath)).toBe(path.join(tempDir, "MicroClaw", "attachments"));
    expect(path.basename(outputPath)).not.toContain("?");
    expect(await readFile(outputPath, "utf8")).toBe("hello");
    expect(sanitizeAttachmentFileName("", "image/png")).toBe("attachment.png");
    expect(sanitizeAttachmentFileName("a".repeat(200) + ".pdf", "application/pdf")).toMatch(
      /\.pdf$/,
    );
    expect(
      sanitizeAttachmentFileName("8f6cbb00-1234-4abc-8def-1234567890ab", "application/pdf"),
    ).toMatch(/\.pdf$/);
  });

  it("resolves only existing files inside the inbound media directory", async () => {
    const stateDir = await makeTempDir();
    const inboundDir = path.join(stateDir, "media", "inbound");
    await mkdir(inboundDir, { recursive: true });
    const mediaFile = path.join(inboundDir, "report.txt");
    await writeFile(mediaFile, "history");

    expect(resolveInboundMediaPath(stateDir, "media://inbound/report.txt")).toBe(mediaFile);
    expect(resolveInboundMediaPath(stateDir, mediaFile)).toBe(mediaFile);
    await expect(
      prepareAttachmentForOpen(
        {
          mediaPath: "media://inbound/report.txt",
        },
        stateDir,
        stateDir,
      ),
    ).resolves.toBe(mediaFile);
    await expect(
      prepareAttachmentForOpen(
        {
          mediaPath: mediaFile,
        },
        stateDir,
        stateDir,
      ),
    ).resolves.toBe(mediaFile);
    expect(() => resolveInboundMediaPath(stateDir, path.join(stateDir, "outside.txt"))).toThrow(
      "escaped its root",
    );
    expect(() => resolveInboundMediaPath(stateDir, "media://inbound/..%5Coutside.txt")).toThrow(
      "Invalid inbound media filename",
    );
  });

  it("copies extensionless inbound media to a MIME-suffixed temp file", async () => {
    const stateDir = await makeTempDir();
    const tempDir = await makeTempDir();
    const inboundDir = path.join(stateDir, "media", "inbound");
    await mkdir(inboundDir, { recursive: true });
    await writeFile(path.join(inboundDir, "8f6cbb00-1234-4abc-8def-1234567890ab"), "image");

    const outputPath = await prepareAttachmentForOpen(
      {
        type: "image",
        mimeType: "image/jpeg",
        fileName: "",
        size: 0,
        content: "",
        mediaPath: "media://inbound/8f6cbb00-1234-4abc-8def-1234567890ab",
      },
      tempDir,
      stateDir,
    );

    expect(outputPath).toMatch(/attachment\.jpg$/);
    expect(await readFile(outputPath, "utf8")).toBe("image");
  });
});
