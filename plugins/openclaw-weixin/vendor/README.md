# Vendored Weixin release artifacts

The current upstream baseline is Tencent `@tencent-weixin/openclaw-weixin@2.4.10`.
`tencent-weixin-openclaw-weixin-2.4.10.repacked.tgz` contains all 131 files from that npm release, without MicroClaw source patches.

The npm registry TLS handshake was unavailable from the development host. The files were retrieved over verified HTTPS from jsDelivr's npm mirror and each file's size and SHA-256 were checked against its version-specific file manifest. The adjacent `.files.json` preserves that manifest; `.provenance.json` records its source, checksum and the archive checksum.

The archive is a deterministic repack with `package/` paths, regular files only, mode `0644`, zero timestamps and a zero-timestamp gzip header. Its bytes are **not** claimed to match Tencent's original npm tarball. The build pins the repacked archive's SHA-256 and overlays the reviewed MicroClaw source tree before compiling.

The previous original 2.4.6 archive is retained for comparison. The `qrcode-terminal` and `zod` archives are unchanged.
