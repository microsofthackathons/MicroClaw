import type { SystemApprovalService } from "./service";

/** Keep approval decisions restricted to the trusted desktop renderer. */
export function registerSystemApprovalIpc<Event>(
  ipc: { handle(channel: string, handler: (event: Event, input: unknown) => unknown): void },
  service: SystemApprovalService,
  assertTrusted: (event: Event) => void,
): void {
  const handlers: Record<string, (input: unknown) => unknown> = {
    snapshot: () => service.getSnapshot(),
    refresh: () => service.refresh(),
    respond: (input) => service.respond(input),
    dismiss: (input) => service.dismiss(input),
  };
  for (const [action, handle] of Object.entries(handlers))
    ipc.handle(`system-approvals:${action}`, (event, input) => {
      assertTrusted(event);
      return handle(input);
    });
}
