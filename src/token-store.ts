import { App } from "obsidian";

/** Obsidian 1.11.4+ has secret storage; older versions do not. */
interface SecretStorageLike {
  setSecret(id: string, secret: string): void;
  getSecret(id: string): string | null;
}

/**
 * Keeps the token in Obsidian's secret storage when it is available. Every
 * method fails softly, so the caller can fall back to the settings file.
 * The id names the repository, so two vaults on one device never share it.
 */
export class TokenStore {
  constructor(private app: App) {}

  private get storage(): SecretStorageLike | undefined {
    return (this.app as unknown as { secretStorage?: SecretStorageLike }).secretStorage;
  }

  private id(owner: string, repo: string): string {
    return `git-sync-one-repo-${owner}-${repo}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  }

  /** True only once the token has been read back unchanged. */
  save(owner: string, repo: string, token: string): boolean {
    try {
      if (!this.storage) return false;
      this.storage.setSecret(this.id(owner, repo), token);
      return this.storage.getSecret(this.id(owner, repo)) === token;
    } catch {
      return false;
    }
  }

  read(owner: string, repo: string): string {
    try {
      return this.storage?.getSecret(this.id(owner, repo)) ?? "";
    } catch {
      return "";
    }
  }

  /** Obsidian offers no way to remove a secret, so it is overwritten with nothing. */
  clear(owner: string, repo: string): void {
    try {
      this.storage?.setSecret(this.id(owner, repo), "");
    } catch { /* nothing stored */ }
  }
}
