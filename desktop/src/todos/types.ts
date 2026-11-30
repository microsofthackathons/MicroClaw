export interface TodoReminder {
  id: string;
  at: string;
  status: "pending" | "sending" | "sent" | "unknown" | "missed";
  route: { channel: string; to: string; accountId?: string };
}
export interface TodoItem {
  id: string;
  agentId: string;
  text: string;
  done: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
  reminder: TodoReminder | null;
}
export interface TodoAdd {
  agentId: string;
  requestId: string;
  text: string;
  remindAt?: string | null;
}
export interface TodoUpdate {
  agentId: string;
  requestId: string;
  id: string;
  revision: number;
  text?: string;
  done?: boolean;
  remindAt?: string | null;
}
export interface TodoDelete {
  agentId: string;
  requestId: string;
  id: string;
  revision: number;
}
export interface TodoAPI {
  list(agentId: string): Promise<{ items: TodoItem[]; now: string; remindersEnabled?: boolean }>;
  add(params: TodoAdd): Promise<{ item: TodoItem }>;
  update(params: TodoUpdate): Promise<{ item: TodoItem }>;
  delete(params: TodoDelete): Promise<{ deleted: string }>;
}
