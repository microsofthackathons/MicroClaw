# Attachment ingress and display

MicroClaw owns its WeChat ingress metadata and desktop presentation. This path
uses the native OpenClaw attachment contract without patching OpenClaw modules.
OpenClaw still owns staging, extraction, transcript storage and history projection.

## Encoding and metadata

`plugins/openclaw-weixin/src/media/file-metadata.ts` is the encoding owner for
both downloaded files and cached quotes. Original bytes are never rewritten.
Explicit charset declarations are retained. UTF-8 is validated, UTF-16 BOMs are
recognized, and GB18030 is selected only for strictly decodable CSVs with a
recognizable Alipay/WeChat billing header. Unknown legacy encodings retain the
upstream behavior instead of being assumed to be Chinese. Validation streams
bounded chunks and does not create another whole-file string.

Canonical `media` facts retain original filenames, byte sizes and content types.
Restoring a quote preserves the current message's media facts, upgrades legacy
MIME metadata on read, and keeps quoted-message identity. The quote database and
original files are not migrated or rewritten by this feature.

## References and access

The renderer prefers a portable media URI and carries a staged path as an
optional fallback. `attachment-reference.ts` shares syntax checks only; it is
not an authorization layer. `attachment-open.ts` is the main-process resolver
used by opening and image preview. It accepts descendants of the managed inbound
directory, including account-specific quote caches, and strict `openclaw-staged-*`
input files under workspaces resolved from the main process's configuration.
Both lexical boundaries and real paths are checked. Renderer-supplied workspace
roots, traversal, alternate data streams and links outside those boundaries are
not accepted. An expired source can fall back to a retained staged copy; a missing
file produces an unavailable state, not a clickable promise of successful access.

## Presentation

`attachment-presentation.ts` removes generated file wrappers only for messages
with attachment evidence. It handles complete blocks and history truncation
inside an external-content block. Inline XML examples and captions stay visible;
composer `originalText` remains authoritative. This never edits persisted history
or removes text from model context. Existing garbled transcript text is therefore
not repaired by the display filter; tools should read the original file.

`ChatAttachments.vue` renders metadata and file actions, while `ChatMessageList`
owns attachment-only bubble layout. Image behavior and captioned messages retain
their existing interactions. Only display names omit staging/UUID decorations;
opening always uses the unchanged managed reference.

Regression coverage lives in the attachment resolver/preview tests, renderer
attachment/chat tests, and `desktop/scripts/stage-weixin-runtime.test.mjs`, which
executes the staged plugin rather than a second implementation of its logic.
