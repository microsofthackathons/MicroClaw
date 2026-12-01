import type { SystemApprovalState } from "../../src/system-approvals/types";

/** Presentation data only; each approval owner retains its decision protocol. */
export interface PermissionDialogRequest {
  requestId: string;
  type: "file" | "shell" | "shell-async" | "app-approval" | "mxc-approval" | "system-approval";
  targetPath?: string;
  dirPath?: string;
  command?: string;
  callerStack?: string;
  app?: string;
  accessNeeded?: string;
  allowedDecisions?: Array<"deny" | "allow-once" | "allow-always">;
  declaredAccess?: Array<{ access: "ro" | "rw"; path: string }>;
  folderChanges?: Array<{ access: "ro" | "rw"; path: string }>;
  providerInitialization?: { contract: "microclaw.powershell-filesystem-scope.v1" };
  expiresAtUnixMs?: number;
  summary?: {
    title: string;
    description: string;
    facts: Array<{ label: string; value: string }>;
  };
  remoteDelivery?:
    | import("../../src/windows-node-mxc-weixin-remote-approval-delivery").WeixinRemoteDeliveryState
    | null;
  system?: {
    reviewToken: string;
    state: SystemApprovalState;
    createdAtMs: number;
    agentName?: string;
    queued: number;
    connected: boolean;
    error: boolean;
    refreshing: boolean;
  };
}
