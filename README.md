# Git Sync One Repo

An Obsidian plugin that syncs a vault with one private GitHub repository, using a token that only works on that repository.

This is a fork of [Git Sync](https://github.com/livan116/github-valut-sync) 1.0.6 by Livan Kumar (MIT). The sync engine is his. The GitHub sign-in, which asked for access to every repository, has been removed.

## What is different

- You paste a fine-grained token instead of signing in with GitHub.
- Classic and OAuth tokens are refused, and so is any token that can see another private repository.
- All network requests go through `src/net.ts`, which blocks everything except your repository and one read of the token's own repository list.
- The plugin never creates repositories, and refuses public ones.
- It won't run while the original Git Sync is enabled in the same vault.

Added in 1.1.0:

- Files over 50 MB are skipped with a warning. GitHub refuses files over 100 MB, and one of them used to block every later sync.
- When 10 or more files disappear from a device at once, they are kept everywhere else until you choose **Delete everywhere** or **Restore them**. Other changes keep syncing. Moved files don't count.
- Conflicts have a **Keep Both** button, which saves the other device's version as a copy next to yours.
- The repository is checked to still be private when uploading, at most once an hour. If it is public, uploads stop and downloads continue.
- The token is kept in Obsidian's secret storage (Obsidian 1.11.4 or later).
- Disconnecting cancels a sync that was waiting to start.

Added in 1.2.0:

- While Obsidian is open and visible, it looks for changes from other devices every minute (adjustable). A check is one read of the repository's branch list. It makes no commits and no uploads, and a sync only starts if the two sides differ. Checks wait while you are typing or dragging.
- 1.2.1 fixes checks (and syncing on return) not running on desktop after the plugin was turned on or updated from the Settings window. Settings now show when the last check ran and what it found.

Added in 1.3.0:

- **Save on click:** with Auto-sync off, nothing is uploaded or downloaded until you save, not even when Obsidian opens or comes back into view. Each save is one commit, however many edits it holds. The Save button in the ribbon is highlighted while there are unsaved changes. Until you save, edits exist only on that device.

## Setup

1. On GitHub: Settings → Developer settings → Personal access tokens → Fine-grained tokens.
2. Repository access: **Only select repositories**, then pick your notes repository.
3. Permissions: **Contents: Read and write**. Set an expiry date. Make one token per device.
4. In the vault, turn off the original Git Sync if it is installed.
5. Open this plugin's settings, enter `owner/name` and the token, then choose **Check and connect**.

The repository must already exist, be private, and use a branch called `main`.

## Limits

- GitHub doesn't let a token report its exact scope. If a token also covers *public* repositories, the plugin can't tell, so choose only one repository when you make it.
- The scope is checked when you connect. If you widen the token on GitHub later, the plugin won't notice.
- On Obsidian older than 1.11.4, the token is stored unencrypted in this plugin's `data.json`. The `.obsidian` folder is never synced, so it isn't uploaded. Either way, other plugins on the same device may be able to read the token.
- The deletion question only protects against deletions made on a device running 1.1.0 or later.
- Going back to 1.0.0 means entering the token again.
- Plugins, themes and settings are not synced between devices.

## Development

`npm ci --ignore-scripts`, then `npm test` and `npm run build`. Pushing a tag that matches the version in `manifest.json` builds a release.
