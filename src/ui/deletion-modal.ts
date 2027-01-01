import { App, Modal, Setting } from "obsidian";

const SHOWN = 20;

/** Asks what to do when many files have disappeared from this device at once. */
export class DeletionModal extends Modal {
  private decided = false;

  constructor(
    app: App,
    private paths: string[],
    private onDecide: (choice: "delete" | "restore" | "later") => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: `${this.paths.length} files were deleted on this device` });
    contentEl.createEl("p", {
      text: "They have not been deleted anywhere else yet. Your other changes are still syncing.",
    });
    const list = contentEl.createEl("pre", { cls: "git-sync-conflict-diff" });
    const more = this.paths.length - SHOWN;
    list.textContent = this.paths.slice(0, SHOWN).join("\n") + (more > 0 ? `\n…and ${more} more` : "");

    new Setting(contentEl)
      .addButton((btn) => btn.setButtonText("Delete everywhere").setWarning().onClick(() => this.decide("delete")))
      .addButton((btn) => btn.setButtonText("Restore them").setCta().onClick(() => this.decide("restore")));
  }

  private decide(choice: "delete" | "restore"): void {
    this.decided = true;
    this.close();
    this.onDecide(choice);
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.decided) this.onDecide("later");
  }
}
