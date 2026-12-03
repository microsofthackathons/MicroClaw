import { copyFile, mkdir, realpath, stat, writeFile } from "fs/promises";
import { randomUUID } from "crypto";
import * as path from "path";
import {
  sanitizeAttachmentFileName,
  validateChatAttachments,
  type ChatAttachment,
} from "./chat-attachments";
import {
  decodeInboundMediaReference,
  isAttachmentPathSegment,
  isStagedAttachmentPath,
} from "./attachment-reference";

export { sanitizeAttachmentFileName } from "./chat-attachments";

export interface OpenAttachmentRequest extends ChatAttachment {
  mediaPath?: string;
  fallbackMediaPath?: string;
}

export function resolveInboundMediaPath(stateDir: string, mediaPath: string): string {
  const inboundDir = path.resolve(stateDir, "media", "inbound");
  let candidate: string;
  if (/^media:\/\//i.test(mediaPath)) {
    const parts = decodeInboundMediaReference(mediaPath);
    if (!parts) {
      throw new Error("Invalid inbound media filename");
    }
    candidate = path.resolve(inboundDir, ...parts);
  } else if (path.isAbsolute(mediaPath)) {
    candidate = path.resolve(mediaPath);
  } else {
    throw new Error("Invalid inbound media reference");
  }

  const relativePath = path.relative(inboundDir, candidate);
  if (
    !relativePath ||
    path.isAbsolute(relativePath) ||
    relativePath.startsWith(`..${path.sep}`) ||
    !relativePath.split(path.sep).every(isAttachmentPathSegment)
  ) {
    throw new Error("Inbound media path escaped its root");
  }
  return candidate;
}

export async function resolveInboundMediaFile(
  stateDir: string,
  reference: unknown,
  workspaceDirs: readonly string[] = [],
): Promise<string> {
  const refs =
    typeof reference === "string"
      ? [reference]
      : reference && typeof reference === "object"
        ? [
            (reference as OpenAttachmentRequest).mediaPath,
            (reference as OpenAttachmentRequest).fallbackMediaPath,
          ]
        : [];
  let firstError: unknown;
  for (const mediaPath of [...new Set(refs)]) {
    if (typeof mediaPath !== "string") continue;
    try {
      let baseDir = stateDir;
      let mediaFile: string;
      try {
        mediaFile = resolveInboundMediaPath(stateDir, mediaPath);
      } catch (error) {
        // Workspace authority comes from main-process configuration, never the request.
        const workspace =
          path.isAbsolute(mediaPath) &&
          workspaceDirs.find((directory) =>
            isStagedAttachmentPath(
              path.relative(path.join(directory, "media", "inbound"), mediaPath).split(path.sep),
            ),
          );
        if (!workspace) throw error;
        baseDir = workspace;
        mediaFile = path.resolve(mediaPath);
      }
      const inboundDir = path.resolve(baseDir, "media", "inbound");
      const [realBaseDir, realInboundDir, realMediaFile] = await Promise.all([
        realpath(baseDir),
        realpath(inboundDir),
        realpath(mediaFile),
      ]);
      const within = (root: string, file: string) => {
        const relative = path.relative(root, file);
        return (
          Boolean(relative) &&
          !path.isAbsolute(relative) &&
          relative !== ".." &&
          !relative.startsWith(`..${path.sep}`)
        );
      };
      if (!within(realBaseDir, realInboundDir) || !within(realInboundDir, realMediaFile)) {
        throw new Error("Inbound media file escaped its root");
      }
      if (!(await stat(realMediaFile)).isFile())
        throw new Error("Inbound media reference is not a file");
      return realMediaFile;
    } catch (error) {
      firstError ??= error;
    }
  }
  throw firstError ?? new Error("Invalid inbound media reference");
}

export async function prepareAttachmentForOpen(
  request: unknown,
  tempDir: string,
  stateDir: string,
  workspaceDirs: readonly string[] = [],
): Promise<string> {
  if (!request || typeof request !== "object") throw new Error("Invalid attachment");
  const attachment = request as Partial<OpenAttachmentRequest>;

  if (typeof attachment.content === "string" && attachment.content.length > 0) {
    const padding = attachment.content.endsWith("==")
      ? 2
      : attachment.content.endsWith("=")
        ? 1
        : 0;
    const decodedBytes = (attachment.content.length / 4) * 3 - padding;
    const normalized = {
      ...attachment,
      fileName: sanitizeAttachmentFileName(attachment.fileName ?? "", attachment.mimeType ?? ""),
      size: attachment.size || decodedBytes,
    };
    const validatedAttachments = validateChatAttachments([normalized]);
    if (!validatedAttachments) throw new Error("Invalid attachment");
    const [validated] = validatedAttachments;
    const outputDir = path.join(tempDir, "MicroClaw", "attachments");
    await mkdir(outputDir, { recursive: true });
    const outputPath = path.join(
      outputDir,
      `${randomUUID()}-${sanitizeAttachmentFileName(validated.fileName, validated.mimeType)}`,
    );
    await writeFile(outputPath, Buffer.from(validated.content, "base64"));
    return outputPath;
  }

  if (typeof attachment.mediaPath === "string") {
    const realMediaFile = await resolveInboundMediaFile(stateDir, attachment, workspaceDirs);
    if (path.extname(realMediaFile)) return realMediaFile;

    const outputDir = path.join(tempDir, "MicroClaw", "attachments");
    await mkdir(outputDir, { recursive: true });
    const outputPath = path.join(
      outputDir,
      `${randomUUID()}-${sanitizeAttachmentFileName(
        attachment.fileName ?? "",
        attachment.mimeType ?? "",
      )}`,
    );
    await copyFile(realMediaFile, outputPath);
    return outputPath;
  }

  throw new Error("Attachment has no openable content");
}
