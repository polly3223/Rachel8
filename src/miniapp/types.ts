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

export interface WorkerSummary {
  id: number;
  name: string;
  state: string;
  activity: string;
  turns: number;
  maxTurns: number;
  stopped: boolean;
  reviewState: string | null;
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

export interface HubStatus {
  provider: string;
  model: string;
  effort: string;
  activeRuns: RunSummary[];
  recentRuns: RunSummary[];
  workers: WorkerSummary[];
  tasks: TaskSummary[];
  connectors: ConnectorSummary[];
}

export interface HubSnapshot {
  todos: TodoData;
  status: HubStatus;
  generatedAt: number;
}
