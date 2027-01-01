import { requestUrl, RequestUrlParam, RequestUrlResponse } from "obsidian";
import { GITHUB_API_BASE } from "./constants";

/**
 * The only place this plugin talks to the network.
 *
 * Every request must be for the one configured repository. The single exception
 * is a read of the token's own repo list, used to refuse tokens that can see
 * more than that repository. Anything else throws before it is sent.
 */
export const REPO_LIST_URL = `${GITHUB_API_BASE}/user/repos?visibility=private&per_page=100`;

export function isAllowedUrl(url: string, method: string, owner: string, repo: string): boolean {
  const isGet = method.toUpperCase() === "GET";
  if (url === REPO_LIST_URL || url === `${GITHUB_API_BASE}/repos/${owner}/${repo}`) return isGet;
  const git = `https://github.com/${owner}/${repo}.git`;
  return (
    (isGet && (url === `${git}/info/refs?service=git-upload-pack` ||
               url === `${git}/info/refs?service=git-receive-pack`)) ||
    (method.toUpperCase() === "POST" && (url === `${git}/git-upload-pack` ||
                                         url === `${git}/git-receive-pack`))
  );
}

export async function repoRequest(owner: string, repo: string, req: RequestUrlParam): Promise<RequestUrlResponse> {
  if (!isAllowedUrl(req.url, req.method ?? "GET", owner, repo)) {
    throw new Error("Blocked a request outside the configured repository.");
  }
  return requestUrl(req);
}
