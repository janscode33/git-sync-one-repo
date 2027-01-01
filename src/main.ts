// MUST stay first: defines the global Buffer on mobile before anything else loads.
import "./buffer-shim";
import { Plugin, Notice, Platform, TAbstractFile, FileSystemAdapter } from "obsidian";
import { PluginSettings, DEFAULT_SETTINGS, SyncStatus, ConflictFile, SyncResult } from "./types";
import { MultiSyncSettingsTab } from "./ui/settings-tab";
import { StatusBarItem } from "./ui/status-bar";
import { ConflictModal } from "./ui/conflict-modal";
import { GitSync } from "./sync/git-sync";
import { SyncQueue } from "./sync/queue";
import { makeExcludeMatcher, makeInternalMatcher } from "./sync/paths";
import { parseRepo, verifyAccess } from "./github/api";
import { UPSTREAM_PLUGIN_ID } from "./constants";

/** How a sync was started; decides how loudly its result is reported. */
type SyncTrigger = "manual" | "auto" | "open" | "resume";

/** Sync again on returning to the app if the last sync is older than this. */
const RESUME_SYNC_AFTER_MS = 60_000;

export default class MultiSyncPlugin extends Plugin {
  settings!: PluginSettings;
  private statusBar!: StatusBarItem;
  private gitSync: GitSync | null = null;
  private syncQueue: SyncQueue | null = null;
  private conflictModalOpen = false;
  /** Last background error shown as a notice, so the same error is not repeated. */
  private lastErrorNotice = "";

  async onload(): Promise<void> {
    await this.loadSettings();

    this.statusBar = new StatusBarItem(this);
    this.statusBar.onClick(() => void this.triggerManualSync());

    this.addSettingTab(new MultiSyncSettingsTab(this.app, this));

    this.addCommand({
      id: "sync-now",
      name: "Sync vault now",
      callback: () => void this.triggerManualSync(),
    });

    if (this.settings.githubToken && this.settings.repoOwner && this.settings.repoName) {
      if (this.isUpstreamEnabled()) {
        new Notice("Git Sync One Repo is paused: turn off the original Git Sync plugin, then restart Obsidian.", 10000);
      } else {
        this.bootSyncEngine();
      }
    }

    this.app.workspace.onLayoutReady(() => {
      // Registered only once the vault has loaded: before that, Obsidian fires a
      // "create" event for every existing file, which queued a whole-vault sync
      // on every start that raced the sync-on-open (issue #18).
      this.registerVaultEvents();
      void this.runSync("open");
    });

    // Mobile apps are mostly suspended and resumed rather than closed, so sync
    // pending edits when leaving and pick up other devices' changes on return.
    const doc = activeDocument; // the main window's document at load time
    this.registerDomEvent(doc, "visibilitychange", () => {
      if (!this.syncQueue) return;
      if (doc.visibilityState === "hidden") {
        void this.syncQueue.flushNow();
      } else if (Date.now() - this.settings.lastSyncTime > RESUME_SYNC_AFTER_MS) {
        void this.runSync("resume");
      }
    });
  }

  onunload(): void {
    // Flush pending changes on close (Obsidian does not await onunload)
    if (this.syncQueue) {
      void this.syncQueue.flushNow();
    }
  }

  private registerVaultEvents(): void {
    const changed = (file: TAbstractFile) => {
      if (!this.syncQueue || !this.settings.autoSync) return;
      if (this.isInternalPath(file.path)) return;
      this.syncQueue.enqueue();
    };
    this.registerEvent(this.app.vault.on("create", changed));
    this.registerEvent(this.app.vault.on("modify", changed));
    this.registerEvent(this.app.vault.on("delete", changed));
    this.registerEvent(this.app.vault.on("rename", changed));
  }

  /** Vault root on desktop; empty string on mobile, where the adapter has no filesystem path. */
  private getVaultPath(): string {
    const adapter = this.app.vault.adapter;
    return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
  }

  private isInternalPath(path: string): boolean {
    return makeInternalMatcher(this.app.vault.configDir)(path);
  }

  async loadSettings(): Promise<void> {
    const saved = ((await this.loadData()) ?? {}) as Partial<PluginSettings>;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  setStatus(status: SyncStatus, detail?: string): void {
    this.statusBar.set(status, detail);
  }

  /** True once the vault is linked to a repo and the sync engine is running. */
  isSyncReady(): boolean {
    return this.gitSync !== null;
  }

  private createGitSync(owner: string, repoName: string, token: string): GitSync {
    return new GitSync(
      this.app.vault.adapter,
      this.getVaultPath(),
      token,
      owner,
      repoName,
      makeInternalMatcher(this.app.vault.configDir),
      // Read the patterns on every check so edits in settings apply immediately.
      (path) => makeExcludeMatcher(this.settings.excludePatterns)(path)
    );
  }

  /** The original plugin works on the same .git folder, so both running would clash. */
  private isUpstreamEnabled(): boolean {
    const host = this.app as unknown as { plugins?: { enabledPlugins?: Set<string> } };
    return host.plugins?.enabledPlugins?.has(UPSTREAM_PLUGIN_ID) ?? false;
  }

  /**
   * Link this vault to one existing repository. The token is checked first and
   * nothing is saved unless it is limited to that repository.
   */
  async connectRepo(repoInput: string, tokenInput: string): Promise<void> {
    if (this.isUpstreamEnabled()) throw new Error("Turn off the original Git Sync plugin first.");
    const ref = parseRepo(repoInput);
    if (!ref) throw new Error("Enter the repository as owner/name.");
    const token = tokenInput.trim();
    this.setStatus("connecting");

    const { owner, repo } = await verifyAccess(token, ref);
    const sync = this.createGitSync(owner, repo, token);
    await sync.checkPushAccess();
    const outcome = await sync.connect();

    this.settings.githubToken = token;
    this.settings.repoOwner = owner;
    this.settings.repoName = repo;
    await this.saveSettings();
    this.bootSyncEngine(sync);

    const verb = { published: "Connected to", joined: "Joined", reconnected: "Reconnected to" }[outcome];
    new Notice(`${verb} ${owner}/${repo}. Syncing…`);
    await this.runSync("manual");
  }

  /** Forget the token on this device (the repo and the vault are untouched). */
  async disconnect(): Promise<void> {
    this.gitSync = null;
    this.syncQueue = null;
    this.settings.githubToken = "";
    this.settings.repoOwner = "";
    this.settings.repoName = "";
    await this.saveSettings();
    this.setStatus("idle");
  }

  bootSyncEngine(existing?: GitSync): void {
    this.gitSync = existing ?? this.createGitSync(this.settings.repoOwner, this.settings.repoName, this.settings.githubToken);
    this.syncQueue = new SyncQueue(
      this.gitSync,
      () => this.settings.syncIntervalMs,
      () => this.setStatus("pushing"),
      (result) => void this.report(result, "auto")
    );
  }

  async triggerManualSync(): Promise<void> {
    if (!this.gitSync) {
      new Notice("Git Sync: not connected. Add your repository and token in the plugin settings.");
      return;
    }
    await this.runSync("manual");
  }

  private async runSync(trigger: SyncTrigger): Promise<void> {
    if (!this.gitSync) return;
    this.setStatus(trigger === "manual" ? "pushing" : "pulling");
    await this.report(await this.gitSync.sync(), trigger);
  }

  /**
   * Show the outcome of a sync. Obsidian mobile has no status bar, so
   * background problems are also shown as notices there; before, a failing
   * auto-sync on a phone was completely silent (issue #18).
   */
  private async report(result: SyncResult, trigger: SyncTrigger): Promise<void> {
    if (result.conflictFiles.length > 0) {
      this.setStatus("conflict");
      if (trigger === "auto") {
        new Notice(
          `Git Sync paused: ${result.conflictFiles.length} file(s) changed on two devices. ` +
          "Run “Sync vault now” to choose which version to keep."
        );
      } else {
        this.showConflictModal(result.conflictFiles);
      }
      return;
    }

    if (result.success) {
      this.lastErrorNotice = "";
      this.settings.lastSyncTime = Date.now();
      await this.saveSettings();
      this.setStatus("idle");
      if (trigger === "manual") new Notice("Vault synced.");
      return;
    }

    const msg = result.error ?? "unknown error";
    this.setStatus("error", msg);
    if (trigger === "manual" || (Platform.isMobile && msg !== this.lastErrorNotice)) {
      new Notice(`Git Sync error: ${msg}`);
      this.lastErrorNotice = msg;
    }
    console.error(`Git Sync (${trigger}):`, msg);
  }

  private showConflictModal(conflicts: ConflictFile[]): void {
    if (this.conflictModalOpen) return;
    this.conflictModalOpen = true;
    let queued: ConflictFile[] | null = null;
    const modal = new ConflictModal(this.app, conflicts, async (filepath, resolved) => {
      if (!this.gitSync) return;
      try {
        const { remaining, newConflicts } = await this.gitSync.resolveConflict(filepath, resolved);
        if (remaining > 0) return;
        if (newConflicts.length > 0) {
          // Another device changed the same files again meanwhile: ask again
          // once this dialog has closed.
          queued = newConflicts;
          return;
        }
        this.settings.lastSyncTime = Date.now();
        await this.saveSettings();
        this.setStatus("idle");
        new Notice("Conflicts resolved and vault synced.");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.setStatus("error", msg);
        new Notice(`Could not resolve conflict: ${msg}`);
      }
    });
    modal.onClosed = () => {
      this.conflictModalOpen = false;
      if (queued) this.showConflictModal(queued);
    };
    modal.open();
  }
}
