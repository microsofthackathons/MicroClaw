declare module "qrcode-terminal" {
  const qrcodeTerminal: {
    generate(text: string, options?: { small?: boolean }, callback?: (qr: string) => void): void;
  };
  export default qrcodeTerminal;
}

declare module "fluent-ffmpeg" {
  interface FfmpegCommand {
    setFfmpegPath(path: string): FfmpegCommand;
    seekInput(time: number): FfmpegCommand;
    frames(n: number): FfmpegCommand;
    outputOptions(opts: string[]): FfmpegCommand;
    output(path: string): FfmpegCommand;
    on(event: "end", cb: () => void): FfmpegCommand;
    on(event: "error", cb: (err: Error) => void): FfmpegCommand;
    run(): void;
  }
  function ffmpeg(input: string): FfmpegCommand;
  export default ffmpeg;
}

// The reviewed host exports this JS subpath without a declaration file.
declare module "openclaw/plugin-sdk/file-lock" {
  export function withFileLock<T>(
    filename: string,
    options: {
      retries: { retries: number; factor: number; minTimeout: number; maxTimeout: number };
      stale: number;
    },
    run: () => Promise<T>,
  ): Promise<T>;
}

// Optional codec: the caller falls back to the original audio when unavailable.
declare module "silk-wasm" {
  export function decode(
    input: Uint8Array,
    sampleRate: number,
  ): Promise<{ data: Uint8Array; duration: number }>;
}
