export const GITHUB_API_BASE   = "https://api.github.com";
/** ID of the original plugin; both must never run in the same vault. */
export const UPSTREAM_PLUGIN_ID = "git-obsi-sync";
export const GIT_AUTHOR_NAME   = "ObsidianMultiSync";
export const GIT_AUTHOR_EMAIL  = "sync@obsidian.local";
export const GIT_DIR           = ".git";
export const DEFAULT_BRANCH    = "main";
/** Larger files stay on the device. GitHub refuses files over 100 MB, which would block every later sync. */
export const MAX_FILE_BYTES    = 50 * 1024 * 1024;
/** This many files disappearing at once needs the user's approval. */
export const MASS_DELETE_COUNT = 10;
/** How long a "the repository is private" answer is trusted. */
export const PRIVACY_CHECK_MS  = 60 * 60 * 1000;
