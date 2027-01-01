import { GITHUB_API_BASE } from "../constants";
import { REPO_LIST_URL, repoRequest } from "../net";

export interface RepoRef { owner: string; repo: string }

/** Accepts "owner/name" or a github.com URL. Returns null if it is neither. */
export function parseRepo(input: string): RepoRef | null {
  const s = input.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)$/.exec(s);
  if (!m || m[2] === "." || m[2] === "..") return null;
  return { owner: m[1], repo: m[2] };
}

/** Only fine-grained tokens can be limited to one repository. */
export function isFineGrainedToken(token: string): boolean {
  return /^github_pat_[A-Za-z0-9_]+$/.test(token);
}

async function getJson(url: string, token: string, { owner, repo }: RepoRef) {
  const res = await repoRequest(owner, repo, {
    url,
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    throw: false,
  });
  return { status: res.status, json: res.status === 200 ? (res.json as unknown) : null };
}

/** The repository is definitely unsafe to upload to, as opposed to unreachable. */
export class UploadBlockedError extends Error {}

/** Throws UploadBlockedError if the repository is public or out of reach. */
export async function checkStillPrivate(token: string, ref: RepoRef): Promise<void> {
  const res = await getJson(`${GITHUB_API_BASE}/repos/${ref.owner}/${ref.repo}`, token, ref);
  if (res.status === 401) throw new UploadBlockedError("GitHub rejected the token. It may have expired: disconnect, then enter a new one in the plugin settings.");
  if (res.status === 404) throw new UploadBlockedError(`The token can no longer see ${ref.owner}/${ref.repo}.`);
  if (res.status !== 200) throw new Error(`Could not check that the repository is private (GitHub returned ${res.status}). Uploads will retry.`);
  if ((res.json as { private?: boolean }).private !== true) {
    throw new UploadBlockedError(`Uploads stopped: ${ref.owner}/${ref.repo} is public, so anyone can read your notes. Make it private again on GitHub.`);
  }
}

/**
 * Check the token before anything is saved or synced. Throws with a message for
 * the user unless the repo is reachable and private, and the token can see no
 * other private repo. (GitHub has no way to ask a token for its exact scope, so
 * a token that also covers public repos only cannot be detected here.)
 */
export async function verifyAccess(token: string, ref: RepoRef): Promise<RepoRef> {
  if (!isFineGrainedToken(token)) {
    throw new Error("Use a fine-grained token (it starts with github_pat_). Other tokens can reach all your repos.");
  }

  const target = await getJson(`${GITHUB_API_BASE}/repos/${ref.owner}/${ref.repo}`, token, ref);
  if (target.status === 401) throw new Error("GitHub rejected the token. It may be mistyped or expired.");
  if (target.status === 404) throw new Error(`The token cannot see ${ref.owner}/${ref.repo}. Check the repo name and the token's repository access.`);
  if (target.status !== 200) throw new Error(`GitHub returned ${target.status} for the repository.`);
  const info = target.json as { private?: boolean; full_name?: string };
  if (info.private !== true) throw new Error("That repository is public, so your notes would be too. Make it private first.");

  // A renamed repo answers under its new name; the redirect would hide that.
  const actual = parseRepo(info.full_name ?? "");
  const same = (a: RepoRef, b: RepoRef) =>
    a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
  if (!actual || !same(actual, ref)) throw new Error(`That repository is now called ${info.full_name}. Enter that name instead.`);

  const list = await getJson(REPO_LIST_URL, token, ref);
  if (list.status !== 200 || !Array.isArray(list.json)) {
    throw new Error(`Could not check what else the token can reach (GitHub returned ${list.status}).`);
  }
  const others = (list.json as { full_name: string; private: boolean }[])
    .filter((r) => r.private && r.full_name.toLowerCase() !== `${ref.owner}/${ref.repo}`.toLowerCase());
  if (others.length > 0) {
    throw new Error(`Token refused: it can also reach ${others[0].full_name}${others.length > 1 ? ` and ${others.length - 1} more` : ""}. Limit it to ${ref.owner}/${ref.repo} only.`);
  }
  return actual;
}
