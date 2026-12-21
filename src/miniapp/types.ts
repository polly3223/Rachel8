export interface TodoSection {
  title: string;
  items: string[];
}

export interface TodoData {
  lastUpdated: string;
  openCount: number;
  sections: TodoSection[];
  recentDone: string[];
}

export interface RunSummary {
  id: number;
  kind: "task" | "telegram";
  key: string;
  state: string;
  activity: string;
  createdAt: number;
  startedAt: number | null;
  workerId: number | null;
}

export interface RunningItem {
  id: string;
  kind: "chat" | "task" | "worker";
  runId: number;
  label: string;
  state: string;
  activity: string;
  createdAt: number;
  startedAt: number | null;
  workerId: number | null;
  turns: number | null;
  maxTurns: number | null;
  stopped: boolean;
}

export interface TaskSummary {
  id: number;
  name: string;
  type: string;
  cron: string | null;
  timezone: string;
  nextRun: number;
}

export interface ConnectorSummary {
  name: string;
  type: "http" | "fluso" | "preset";
  state: "connected" | "pending" | "setup" | "disabled";
  detail: string;
}

export interface VoiceQuotaSummary {
  tier: string;
  status: string;
  used: number;
  limit: number;
  remaining: number;
  percentUsed: number;
  nextResetAt: number | null;
  canExtend: boolean;
}

export interface VoiceStatus {
  provider: "elevenlabs";
  model: string;
  quota: VoiceQuotaSummary | null;
  fetchedAt: number | null;
}

export interface AntigravityQuotaBucketSummary {
  id: string;
  name: string;
  window: string;
  remainingPercent: number;
  resetAt: number | null;
}

export interface AntigravityQuotaGroupSummary {
  name: string;
  buckets: AntigravityQuotaBucketSummary[];
}

export interface AntigravityQuotaStatus {
  groups: AntigravityQuotaGroupSummary[];
  fetchedAt: number | null;
}

export interface CanvasSummary {
  title: string;
  subtitle: string;
  updatedAt: number;
  sizeBytes: number;
  revision: string;
}

export interface CanvasPayload {
  canvas: CanvasSummary | null;
  html: string | null;
}

export interface HubStatus {
  provider: "antigravity";
  model: string;
  effort: string;
  voiceReplies: boolean;
  antigravityQuota: AntigravityQuotaStatus | null;
  voice: VoiceStatus;
  running: RunningItem[];
  recentRuns: RunSummary[];
  tasks: TaskSummary[];
  connectors: ConnectorSummary[];
}

export interface HubSnapshot {
  todos: TodoData;
  status: HubStatus;
  canvas: CanvasSummary | null;
  generatedAt: number;
}
