// MUST stay first: defines the global Buffer on mobile before anything else loads.
import "./buffer-shim";
import { Plugin, Notice, Platform, TAbstractFile, TextFileView, FileSystemAdapter } from "obsidian";
import { PluginSettings, DEFAULT_SETTINGS, SyncStatus, ConflictFile, SyncResult } from "./types";
import { MultiSyncSettingsTab } from "./ui/settings-tab";
import { StatusBarItem } from "./ui/status-bar";
import { ConflictModal } from "./ui/conflict-modal";
import { DeletionModal } from "./ui/deletion-modal";
import { TokenStore } from "./token-store";
import { GitSync, TokenRejectedError } from "./sync/git-sync";
import { SyncQueue } from "./sync/queue";
import { makeExcludeMatcher, makeInternalMatcher } from "./sync/paths";
import { checkStillPrivate, parseRepo, UploadBlockedError, verifyAccess } from "./github/api";
import { PRIVACY_CHECK_MS, UPSTREAM_PLUGIN_ID } from "./constants";

/** How a sync was started; decides how loudly its result is reported. */
type SyncTrigger = "manual" | "auto" | "open" | "resume" | "check";

/** Sync again on returning to the app if the last sync is older than this. */
const RESUME_SYNC_AFTER_MS = 60_000;

/** How often to look whether a check for other devices' changes is due. */
const CHECK_TICK_MS = 10_000;

/** Save-on-click mode: look for unsaved changes once edits have paused this long. */
const UNSAVED_DELAY_MS = 1_500;

/** No check this soon after a key press or tap, so a file is not replaced mid-edit. */
const IDLE_BEFORE_CHECK_MS = 5_000;

export default class MultiSyncPlugin extends Plugin {
  settings!: PluginSettings;
  private statusBar!: StatusBarItem;
  private status: SyncStatus = "idle";
  private saveButton: HTMLElement | null = null;
  private unsavedTimer: number | null = null;
  private gitSync: GitSync | null = null;
  private syncQueue: SyncQueue | null = null;
  private conflictModalOpen = false;
  /** Last background error shown as a notice, so the same error is not repeated. */
  private lastErrorNotice = "";
  private tokenStore!: TokenStore;
  /** True when secret storage holds the token, so it must not be written to disk. */
  private tokenIsSecret = false;
  /** When the repository was last confirmed private (0 = not since Obsidian opened). */
  private privateCheckedAt = 0;
  private deletionModalOpen = false;
  /** Deletions the user chose to decide on later; not asked again until they change. */
  private postponedDeletions = "";
  private lastOversizedNotice = "";
  private lastCheckTime = 0;
  private lastInputTime = 0;
  private checking = false;
  private lastSyncFailed = false;
  /** Outcome of the last check since Obsidian opened, shown in settings. */
  lastCheck: { time: number; result: string } | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.statusBar = new StatusBarItem(this);
    this.statusBar.onClick(() => void this.triggerManualSync());

    // Also carries the unsaved marker: mobile has no status bar.
    this.saveButton = this.addRibbonIcon("save", "Save vault to GitHub", () => void this.triggerManualSync());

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
    } else if (this.settings.repoOwner && this.settings.repoName) {
      new Notice("Git Sync One Repo: this device's token is missing. Enter it again in the plugin settings.", 10000);
    }

    this.app.workspace.onLayoutReady(() => {
      // Registered only once the vault has loaded: before that, Obsidian fires a
      // "create" event for every existing file, which queued a whole-vault sync
      // on every start that raced the sync-on-open (issue #18).
      this.registerVaultEvents();
      if (this.settings.autoSync) void this.runSync("open");
      else void this.refreshUnsaved();
    });

    // Mobile apps are mostly suspended and resumed rather than closed, so sync
    // pending edits when leaving and pick up other devices' changes on return.
    // Always the main window: `activeDocument` is whichever window had focus, and
    // since Obsidian 1.13 that is the Settings window when the plugin is turned on
    // or updated from there. Once closed, it counts as hidden for good.
    const doc = this.app.workspace.containerEl.ownerDocument;
    this.registerDomEvent(doc, "visibilitychange", () => {
      if (!this.syncQueue) return;
      if (doc.visibilityState === "hidden") {
        void this.syncQueue.flushNow();
      } else if (Date.now() - this.settings.lastSyncTime > RESUME_SYNC_AFTER_MS) {
        void this.runSync("resume");
      }
    });

    const watchInput = (d: Document) => {
      const noteInput = () => { this.lastInputTime = Date.now(); };
      this.registerDomEvent(d, "keydown", noteInput, { capture: true });
      this.registerDomEvent(d, "pointerdown", noteInput, { capture: true });
      this.registerDomEvent(d, "pointerup", noteInput, { capture: true }); // end of a drag on a canvas
    };
    watchInput(doc);
    this.registerEvent(this.app.workspace.on("window-open", (win) => watchInput(win.doc)));

    this.registerInterval(window.setInterval(() => {
      // A note popped out into its own window counts as visible too.
      if (doc.visibilityState === "visible" || activeDocument.visibilityState === "visible") {
        void this.checkIfDue();
      }
    }, CHECK_TICK_MS));
  }

  onunload(): void {
    if (this.unsavedTimer !== null) window.clearTimeout(this.unsavedTimer);
    // Flush pending changes on close (Obsidian does not await onunload)
    if (this.syncQueue) {
      void this.syncQueue.flushNow();
    }
  }

  /**
   * Pick up other devices' changes while Obsidian stays open. Only reads from
   * GitHub, and starts a sync only if there is something to exchange.
   */
  private async checkIfDue(now = Date.now()): Promise<void> {
    const { autoSync, checkMinutes } = this.settings;
    if (!this.gitSync || !autoSync || checkMinutes <= 0 || this.checking) return;
    if (now - this.lastCheckTime < checkMinutes * 60_000) return;
    if (this.syncQueue?.busy || now - this.lastInputTime < IDLE_BEFORE_CHECK_MS) return; // that sync, or the next tick

    this.checking = true;
    this.lastCheckTime = now;
    const sync = this.gitSync;
    try {
      const differs = await sync.hasRemoteDifference();
      this.lastCheck = { time: now, result: differs ? "changes found" : "nothing new" };
      if (this.gitSync !== sync || this.syncQueue?.busy) return; // disconnected, or edited meanwhile
      if (differs) {
        await this.runSync("check");
      } else if (this.lastSyncFailed) {
        this.lastSyncFailed = false; // back online with nothing to exchange
        this.lastErrorNotice = "";
        this.setStatus("idle");
      }
    } catch (err) {
      this.lastCheck = { time: now, result: `failed: ${err instanceof Error ? err.message : String(err)}` };
      // Being offline is normal and not worth a message; a dead token is.
      if (err instanceof TokenRejectedError) {
        await this.report({ success: false, conflictFiles: [], error: err.message }, "check");
      }
    } finally {
      this.checking = false;
    }
  }

  private registerVaultEvents(): void {
    const changed = (file: TAbstractFile) => this.onVaultChange(file.path);
    this.registerEvent(this.app.vault.on("create", changed));
    this.registerEvent(this.app.vault.on("modify", changed));
    this.registerEvent(this.app.vault.on("delete", changed));
    this.registerEvent(this.app.vault.on("rename", changed));
  }

  private onVaultChange(path: string): void {
    if (!this.syncQueue || this.isInternalPath(path)) return;
    if (this.settings.autoSync) {
      this.syncQueue.enqueue();
      return;
    }
    // A download also reports changed files, so compare instead of assuming an edit.
    if (this.unsavedTimer !== null) window.clearTimeout(this.unsavedTimer);
    this.unsavedTimer = window.setTimeout(() => {
      this.unsavedTimer = null;
      void this.refreshUnsaved();
    }, UNSAVED_DELAY_MS);
  }

  /** Save-on-click mode: show whether there is anything to save. */
  private async refreshUnsaved(): Promise<void> {
    const sync = this.gitSync;
    if (!sync || this.settings.autoSync) return;
    try {
      const unsaved = await sync.hasUnsavedChanges();
      if (this.gitSync !== sync || this.settings.autoSync) return;
      // Errors, conflicts and waiting deletions stay visible.
      if (this.status === "idle" || this.status === "unsaved") this.setStatus(unsaved ? "unsaved" : "idle");
    } catch { /* only a marker */ }
  }

  /** Off means nothing is uploaded or downloaded until the user saves. */
  async setAutoSync(on: boolean): Promise<void> {
    this.settings.autoSync = on;
    await this.saveSettings();
    if (on) {
      await this.runSync("resume");
    } else {
      this.syncQueue?.clear();
      await this.refreshUnsaved();
    }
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

    this.tokenStore = new TokenStore(this.app);
    const { githubToken, repoOwner, repoName } = this.settings;
    if (!repoOwner || !repoName) return;
    if (githubToken) {
      // From 1.0.0, or an Obsidian without secret storage: move it if possible.
      this.tokenIsSecret = this.tokenStore.save(repoOwner, repoName, githubToken);
      if (this.tokenIsSecret) await this.saveSettings();
    } else {
      this.settings.githubToken = this.tokenStore.read(repoOwner, repoName);
      this.tokenIsSecret = this.settings.githubToken !== "";
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.tokenIsSecret ? { ...this.settings, githubToken: "" } : this.settings);
  }

  setStatus(status: SyncStatus, detail?: string): void {
    this.status = status;
    this.statusBar.set(status, detail);
    this.saveButton?.toggleClass("git-sync-unsaved", status === "unsaved");
    this.saveButton?.setAttribute("aria-label", status === "unsaved" ? "Save vault to GitHub (unsaved changes)" : "Save vault to GitHub");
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
      (path) => makeExcludeMatcher(this.settings.excludePatterns)(path),
      () => this.ensurePrivate(owner, repoName, token)
    );
  }

  /**
   * Called before every upload. Asks GitHub at most once an hour. If GitHub
   * cannot be asked, an earlier answer from this session still counts.
   */
  private async ensurePrivate(owner: string, repo: string, token: string): Promise<void> {
    if (Date.now() - this.privateCheckedAt < PRIVACY_CHECK_MS) return;
    try {
      await checkStillPrivate(token, { owner, repo });
      this.privateCheckedAt = Date.now();
    } catch (err) {
      if (err instanceof UploadBlockedError) this.privateCheckedAt = 0;
      else if (this.privateCheckedAt > 0) return;
      throw err;
    }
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
    this.privateCheckedAt = Date.now();
    const sync = this.createGitSync(owner, repo, token);
    await sync.checkPushAccess();
    const outcome = await sync.connect();

    this.settings.githubToken = token;
    this.settings.repoOwner = owner;
    this.settings.repoName = repo;
    this.tokenIsSecret = this.tokenStore.save(owner, repo, token);
    await this.saveSettings();
    this.bootSyncEngine(sync);

    const verb = { published: "Connected to", joined: "Joined", reconnected: "Reconnected to" }[outcome];
    new Notice(`${verb} ${owner}/${repo}. Syncing…`);
    await this.runSync("manual");
  }

  /** Forget the token on this device (the repo and the vault are untouched). */
  async disconnect(): Promise<void> {
    this.syncQueue?.cancel(); // a sync waiting for its timer must not run any more
    this.gitSync = null;
    this.syncQueue = null;
    this.tokenStore.clear(this.settings.repoOwner, this.settings.repoName);
    this.tokenIsSecret = false;
    this.privateCheckedAt = 0;
    this.postponedDeletions = "";
    this.settings.githubToken = "";
    this.settings.repoOwner = "";
    this.settings.repoName = "";
    await this.saveSettings();
    this.setStatus("idle");
  }

  bootSyncEngine(existing?: GitSync): void {
    this.syncQueue?.cancel();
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
    // Obsidian writes edits to disk a moment after typing; include the latest ones.
    try {
      await this.app.workspace.getActiveViewOfType(TextFileView)?.save();
    } catch { /* sync what is on disk */ }
    await this.runSync("manual");
  }

  private async runSync(trigger: SyncTrigger): Promise<void> {
    if (!this.gitSync) return;
    if (trigger !== "manual" && !this.settings.autoSync) return; // save-on-click mode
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
      if (trigger === "auto" || trigger === "check") {
        new Notice(
          `Git Sync paused: ${result.conflictFiles.length} file(s) changed on two devices. ` +
          "Run “Sync vault now” to choose which version to keep."
        );
      } else {
        this.showConflictModal(result.conflictFiles);
      }
      return;
    }

    this.lastSyncFailed = !result.success;
    if (result.success) {
      this.lastErrorNotice = "";
      this.settings.lastSyncTime = Date.now();
      await this.saveSettings();
      this.reportOversized(result.oversized ?? [], trigger);
      const held = result.heldDeletions ?? [];
      if (held.length > 0) {
        this.setStatus("waiting");
        this.askAboutDeletions(held, trigger);
        return;
      }
      this.postponedDeletions = "";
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

  /** Name the files that are too large, once per set of files (always on a manual sync). */
  private reportOversized(paths: string[], trigger: SyncTrigger): void {
    const key = paths.join("\n");
    if (paths.length > 0 && (trigger === "manual" || key !== this.lastOversizedNotice)) {
      const more = paths.length > 3 ? ` and ${paths.length - 3} more` : "";
      new Notice(`Not synced, over 50 MB: ${paths.slice(0, 3).join(", ")}${more}. Everything else is syncing.`, 10000);
    }
    this.lastOversizedNotice = key;
  }

  private askAboutDeletions(paths: string[], trigger: SyncTrigger): void {
    const key = paths.join("\n");
    if (this.deletionModalOpen || (trigger !== "manual" && key === this.postponedDeletions)) return;
    this.deletionModalOpen = true;
    new DeletionModal(this.app, paths, (choice) => {
      this.deletionModalOpen = false;
      if (choice === "later") {
        this.postponedDeletions = key;
        new Notice("Nothing was deleted elsewhere. Run “Sync vault now” to decide.");
        return;
      }
      void this.applyDeletionChoice(choice, paths);
    }).open();
  }

  private async applyDeletionChoice(choice: "delete" | "restore", paths: string[]): Promise<void> {
    const sync = this.gitSync;
    if (!sync) return;
    try {
      if (choice === "restore") await sync.restoreFiles(paths);
      await this.report(await sync.sync(choice === "delete" ? paths : []), "manual");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus("error", msg);
      new Notice(`Git Sync error: ${msg}`);
    }
  }

  private showConflictModal(conflicts: ConflictFile[]): void {
    if (this.conflictModalOpen) return;
    this.conflictModalOpen = true;
    let queued: ConflictFile[] | null = null;
    const modal = new ConflictModal(this.app, conflicts, async (filepath, resolved, copy) => {
      if (!this.gitSync) return;
      try {
        const { remaining, newConflicts } = await this.gitSync.resolveConflict(filepath, resolved, copy);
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
