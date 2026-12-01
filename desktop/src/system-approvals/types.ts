/** Desktop projection of Gateway-owned system management approvals. */
export type SystemApprovalState =
  | "pending"
  | "submitting"
  | "approved"
  | "applied"
  | "not-applied"
  | "denied"
  | "expired"
  | "cancelled"
  | "unavailable";

export interface SystemApproval {
  id: string;
  reviewToken: string;
  description: string;
  proposalHash: string;
  display?: import("./display").SystemApprovalDisplay;
  agentId?: string;
  sessionKey?: string;
  createdAtMs: number;
  expiresAtMs: number;
  state: SystemApprovalState;
}

export interface SystemApprovalSnapshot {
  revision: number;
  connected: boolean;
  unavailable: boolean;
  requests: SystemApproval[];
}

export interface SystemApprovalResponse {
  id: string;
  reviewToken: string;
  decision: "allow-once" | "deny";
}

export interface SystemApprovalsApi {
  getSnapshot(): Promise<SystemApprovalSnapshot>;
  refresh(): Promise<SystemApprovalSnapshot>;
  respond(input: SystemApprovalResponse): Promise<void>;
  dismiss(input: { id: string; reviewToken: string }): Promise<void>;
  onChanged(callback: (snapshot: SystemApprovalSnapshot) => void): () => void;
}
