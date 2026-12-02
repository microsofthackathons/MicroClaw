type TypingCallbacksFactory =
  typeof import("openclaw/plugin-sdk/channel-outbound").createTypingCallbacks;

let factoryPromise: Promise<TypingCallbacksFactory> | undefined;

export function loadTypingCallbacksFactory(): Promise<TypingCallbacksFactory> {
  factoryPromise ??= import("openclaw/plugin-sdk/channel-outbound").then(
    ({ createTypingCallbacks }) => createTypingCallbacks,
  );
  return factoryPromise;
}
