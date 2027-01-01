import { App, PluginSettingTab, Setting, Notice, ButtonComponent } from "obsidian";
import type MultiSyncPlugin from "../main";

export class MultiSyncSettingsTab extends PluginSettingTab {
  plugin: MultiSyncPlugin;
  private repoInput = "";
  private tokenInput = "";

  constructor(app: App, plugin: MultiSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const settings = this.plugin.settings;

    // ── Repository section ───────────────────────────────────────────────────
    new Setting(containerEl).setName("GitHub repository").setHeading();

    if (settings.githubToken && settings.repoName) {
      new Setting(containerEl)
        .setName("Connected repository")
        .setDesc(
          `${settings.repoOwner}/${settings.repoName}` +
          (this.plugin.isSyncReady() ? "" : " (paused: turn off the original Git Sync, then restart Obsidian)")
        )
        .addButton((btn) =>
          btn
            .setButtonText("Disconnect")
            .setWarning()
            .onClick(async () => {
              await this.plugin.disconnect();
              this.display();
              new Notice("Token removed from this device. You can also delete it on GitHub.");
            })
        );
    } else {
      new Setting(containerEl)
        .setName("Repository")
        .setDesc("An existing private repository, as owner/name.")
        .addText((text) =>
          text
            .setPlaceholder("owner/name")
            .setValue(this.repoInput)
            .onChange((val) => { this.repoInput = val; })
        );

      new Setting(containerEl)
        .setName("Fine-grained token")
        .setDesc(
          "Repository access: only this repository. Permissions: Contents, read and write. " +
          "Tokens that can reach other private repositories are refused. Stored on this device only."
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text.inputEl.autocomplete = "off";
          text
            .setPlaceholder("github_pat_…")
            .setValue(this.tokenInput)
            .onChange((val) => { this.tokenInput = val; });
        });

      new Setting(containerEl)
        .addButton((btn) =>
          btn
            .setButtonText("Check and connect")
            .setCta()
            .onClick(async () => {
              await this.connect(btn);
            })
        );
    }

    // ── Sync options ──────────────────────────────────────────────────────────
    new Setting(containerEl).setName("Automatic sync").setHeading();

    new Setting(containerEl)
      .setName("Auto-sync")
      .setDesc(
        "Off: nothing is uploaded or downloaded until you save, with the Save button in the ribbon, " +
        "the status bar or “Sync vault now”. Each save is one commit. Set this on each device."
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.autoSync).onChange(async (val) => {
          await this.plugin.setAutoSync(val);
        })
      );

    new Setting(containerEl)
      .setName("Sync debounce (ms)")
      .setDesc("Wait this many milliseconds after the last edit before syncing.")
      .addSlider((slider) =>
        slider
          .setLimits(1000, 10000, 500)
          .setValue(settings.syncIntervalMs)
          .setDynamicTooltip()
          .onChange(async (val) => {
            settings.syncIntervalMs = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Check for changes from other devices")
      .setDesc(
        "While Obsidian is open and visible. A check only reads from GitHub: it makes no commits and no uploads. " +
        "Needs auto-sync."
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({ "1": "Every minute", "5": "Every 5 minutes", "15": "Every 15 minutes", "0": "Never" })
          .setValue(String(settings.checkMinutes))
          .onChange(async (val) => {
            settings.checkMinutes = Number(val);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Excluded patterns")
      .setDesc(
        "Extra files this device should not upload, one pattern per line " +
        `(* matches anything, e.g. private/* or *.pdf). The ${this.app.vault.configDir} folder is never synced.`
      )
      .addTextArea((ta) =>
        ta
          .setValue(settings.excludePatterns.join("\n"))
          .onChange(async (val) => {
            settings.excludePatterns = val
              .split("\n")
              .map((s) => s.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          })
      );

    // ── Manual sync ───────────────────────────────────────────────────────────
    new Setting(containerEl).setName("Manual sync").setHeading();

    new Setting(containerEl)
      .setName("Sync now")
      .setDesc("Immediately push all local changes and pull remote changes.")
      .addButton((btn) =>
        btn.setButtonText("Sync Now").onClick(async () => {
          await this.plugin.triggerManualSync();
        })
      );

    // ── Last check and sync time ────────────────────────────────────────────────────────
    const check = this.plugin.lastCheck;
    containerEl.createEl("p", {
      text: check
        ? `Last checked for changes: ${new Date(check.time).toLocaleTimeString()} (${check.result})`
        : "Last checked for changes: not since Obsidian opened",
      cls: "setting-item-description",
    });
    if (settings.lastSyncTime > 0) {
      const lastSync = new Date(settings.lastSyncTime).toLocaleString();
      containerEl.createEl("p", {
        text: `Last synced: ${lastSync}`,
        cls: "setting-item-description",
      });
    }
  }

  private async connect(btn: ButtonComponent): Promise<void> {
    btn.setButtonText("Checking…");
    btn.buttonEl.disabled = true;
    try {
      await this.plugin.connectRepo(this.repoInput, this.tokenInput);
      this.tokenInput = "";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.plugin.setStatus("error", msg);
      new Notice(`Not connected: ${msg}`, 10000);
    }
    this.display();
  }
}
