export interface PluginSettings {
  githubToken: string;           // fine-grained token; empty on disk when Obsidian's secret storage holds it
  repoOwner: string;             // e.g. "octocat"
  repoName: string;              // e.g. "obsidian-my-vault"
  autoSync: boolean;             // auto-sync on file changes
  syncIntervalMs: number;        // debounce window
  checkMinutes: number;          // look for other devices' changes this often (0 = never)
  excludePatterns: string[];     // extra glob patterns never uploaded from this device (e.g. "private/*")
  lastSyncTime: number;          // unix timestamp of last successful sync
  commitMessageTemplate: string; // e.g. "sync: {{datetime}}"
}

export const DEFAULT_SETTINGS: PluginSettings = {
  githubToken: "",
  repoOwner: "",
  repoName: "",
  autoSync: true,
  syncIntervalMs: 3000,
  checkMinutes: 1,
  excludePatterns: [], // the config folder, .trash and .git are always excluded (see sync/paths.ts)
  lastSyncTime: 0,
  commitMessageTemplate: "sync: {{datetime}}",
};

export type SyncStatus =
  | "idle"
  | "pulling"
  | "pushing"
  | "conflict"
  | "waiting"
  | "unsaved"
  | "error"
  | "connecting";

export interface ConflictFile {
  path: string;
  ours: string;   // local file content
  theirs: string; // remote file content
}

export interface SyncResult {
  success: boolean;
  conflictFiles: ConflictFile[];
  error?: string;
  /** Files missing on this device whose deletion needs the user's approval. */
  heldDeletions?: string[];
  /** Files too large to upload. */
  oversized?: string[];
}
