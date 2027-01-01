# Git Sync One Repo

An Obsidian plugin that syncs a vault with one private GitHub repository, using a token that only works on that repository.

This is a fork of [Git Sync](https://github.com/livan116/github-valut-sync) 1.0.6 by Livan Kumar (MIT). The sync engine is his. The GitHub sign-in, which asked for access to every repository, has been removed.

## What is different

- You paste a fine-grained token instead of signing in with GitHub.
- Classic and OAuth tokens are refused, and so is any token that can see another private repository.
- All network requests go through `src/net.ts`, which blocks everything except your repository and one read of the token's own repository list.
- The plugin never creates repositories, and refuses public ones.
- It won't run while the original Git Sync is enabled in the same vault.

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
- The token is stored unencrypted in this plugin's `data.json` on each device. The `.obsidian` folder is never synced, so it isn't uploaded, but other plugins on that device could read it.
- Plugins, themes and settings are not synced between devices.

## Development

`npm ci --ignore-scripts`, then `npm test` and `npm run build`. Pushing a tag that matches the version in `manifest.json` builds a release.
