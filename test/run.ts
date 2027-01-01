import "./globals"; // must come first
import test from "node:test";
import assert from "node:assert/strict";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, execFileSync } from "child_process";
import { sent, DiskAdapter } from "obsidian";
import GitSyncPlugin from "../src/main";
import { isAllowedUrl } from "../src/net";
import { parseRepo } from "../src/github/api";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "onerepo-"));
const bare = path.join(tmp, "srv/me/notes.git");
fs.mkdirSync(bare, { recursive: true });
execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
execFileSync("git", ["-C", bare, "config", "http.receivepack", "true"]);

const notes = { full_name: "me/notes", private: true };
const pub = { full_name: "me/site", private: false };
const secret = { full_name: "me/secret", private: true };
// What each fake token can do. GitHub is simulated here, not contacted.
const tokens: Record<string, any> = {
  github_pat_good: { repos: [notes, pub], write: true },
  github_pat_broad: { repos: [notes, secret], write: true },
  github_pat_readonly: { repos: [notes], write: false },
  github_pat_wrongrepo: { repos: [secret], write: true },
  github_pat_public: { repos: [pub], write: true },
  ghp_classic: { repos: [notes], write: true },
};
const server = http.createServer((req, res) => {
  const auth = req.headers.authorization ?? "";
  const key = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString().split(":")[1] : auth.replace("Bearer ", "");
  const tok = tokens[key];
  const url = new URL(req.url!, "http://x");
  const json = (s: number, b: unknown) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (!tok) { res.writeHead(401, { "www-authenticate": "Basic" }); return res.end(); }
  if (url.pathname === "/api/user/repos") return json(200, tok.repos.filter((r: any) => r.private));
  const m = /^\/api\/repos\/(.+)$/.exec(url.pathname);
  if (m) { const r = tok.repos.find((x: any) => x.full_name === m[1].toLowerCase()); return r ? json(200, r) : json(404, {}); }
  if (!tok.write && req.url!.includes("receive-pack")) { res.writeHead(403); return res.end(); }
  const cgi = spawn("git", ["http-backend"], { env: { ...process.env, GIT_PROJECT_ROOT: path.join(tmp, "srv"), GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "me", PATH_INFO: url.pathname.replace("/git", ""), QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers["content-type"] ?? "", ...(req.headers["content-length"] ? { CONTENT_LENGTH: req.headers["content-length"] } : {}) } });
  req.pipe(cgi.stdin);
  const chunks: Buffer[] = [];
  cgi.stdout.on("data", (c) => chunks.push(c));
  cgi.on("close", () => {
    const all = Buffer.concat(chunks); const i = all.indexOf("\r\n\r\n");
    let status = 200;
    for (const l of all.subarray(0, i).toString().split("\r\n")) { const [k, v] = l.split(/: (.*)/); k === "Status" ? (status = parseInt(v)) : res.setHeader(k, v); }
    res.writeHead(status); res.end(all.subarray(i + 4));
  });
});
function device(name: string, upstreamOn = false) {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, ".obsidian/plugins/git-sync-one-repo"), { recursive: true });
  const app = {
    vault: { adapter: new (DiskAdapter as any)(root), configDir: ".obsidian", getName: () => name },
    workspace: { onLayoutReady() {} },
    plugins: { enabledPlugins: new Set(upstreamOn ? ["git-obsi-sync"] : []) },
  };
  const plugin: any = new (GitSyncPlugin as any)(app);
  return {
    plugin, root,
    write: (f: string, s: string) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s); },
    read: (f: string) => fs.readFileSync(path.join(root, f), "utf8"),
    has: (f: string) => fs.existsSync(path.join(root, f)),
    sync: () => plugin.gitSync.sync(),
  };
}
test.before(async () => { await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)); process.env.TEST_SERVER = `http://127.0.0.1:${(server.address() as any).port}`; });
test.after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test("unsafe tokens are refused and never saved", async () => {
  for (const [token, repo, why] of [
    ["ghp_classic", "me/notes", /fine-grained/], ["gho_oauth", "me/notes", /fine-grained/],
    ["github_pat_broad", "me/notes", /can also reach me\/secret/], ["github_pat_wrongrepo", "me/notes", /cannot see/],
    ["github_pat_readonly", "me/notes", /cannot write/], ["github_pat_public", "me/site", /public/],
    ["github_pat_unknown", "me/notes", /rejected/], ["github_pat_good", "nonsense", /owner\/name/],
  ] as const) {
    const d = device(`bad-${token}-${repo.replace("/", "_")}`); await d.plugin.onload();
    await assert.rejects(d.plugin.connectRepo(repo, token), why, token);
    assert.equal(d.plugin.data, null); assert.equal(d.has(".git"), false);
  }
});
test("will not run beside the original plugin", async () => {
  const d = device("both", true); await d.plugin.onload();
  await assert.rejects(d.plugin.connectRepo("me/notes", "github_pat_good"), /original/);
});
test("only the one repository is reachable", () => {
  const ok = (u: string, m = "GET") => isAllowedUrl(u, m, "me", "notes");
  assert.ok(ok("https://github.com/me/notes.git/git-upload-pack", "POST"));
  for (const [u, m] of [["https://github.com/me/secret.git/git-receive-pack", "POST"], ["https://api.github.com/user/repos", "POST"], ["https://api.github.com/repos/me/notes", "DELETE"], ["https://github.com/me/notes.git/../secret.git/git-receive-pack", "POST"], ["https://evil.example/me/notes.git/git-receive-pack", "POST"], ["http://github.com/me/notes.git/git-receive-pack", "POST"]]) assert.equal(ok(u, m), false, u);
  assert.equal(parseRepo("me/.."), null); assert.equal(parseRepo("https://evil.example/me/notes"), null);
  assert.deepEqual(parseRepo("https://github.com/me/notes.git"), { owner: "me", repo: "notes" });
});
test("two devices and an outside git client sync both ways", async () => {
  const ipad = device("ipad"), pc = device("pc");
  await ipad.plugin.onload(); await pc.plugin.onload();
  ipad.write("A.md", "one\ntwo\nthree\n"); ipad.write("dir/B.md", "bee\n"); ipad.write(".obsidian/plugins/git-sync-one-repo/data.json", "TOKEN");
  await ipad.plugin.connectRepo("me/notes", "github_pat_good");
  await pc.plugin.connectRepo("me/notes", "github_pat_good");
  assert.equal(pc.read("dir/B.md"), "bee\n");
  pc.write("C.md", "sea\n"); fs.unlinkSync(path.join(pc.root, "dir/B.md"));
  assert.equal((await pc.sync()).success, true); assert.equal((await ipad.sync()).success, true);
  assert.equal(ipad.read("C.md"), "sea\n"); assert.equal(ipad.has("dir/B.md"), false);
  // plain git, as Claude would push
  const cl = path.join(tmp, "cl"); const g = (...a: string[]) => execFileSync("git", ["-C", cl, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "pipe" }).toString();
  execFileSync("git", ["clone", "-q", bare, cl]);
  assert.equal(g("ls-files").includes(".obsidian"), false);
  fs.writeFileSync(path.join(cl, "D.md"), "dee\n"); g("add", "."); g("commit", "-qm", "outside"); g("push", "-q");
  ipad.write("E.md", "ee\n");
  assert.equal((await ipad.sync()).success, true); assert.equal(ipad.read("D.md"), "dee\n");
  await pc.sync(); assert.equal(pc.read("E.md"), "ee\n");
  // same line changed on both
  ipad.write("A.md", "one\nIPAD\nthree\n"); pc.write("A.md", "one\nPCPC\nthree\n");
  await ipad.sync(); const r = await pc.sync();
  assert.equal(r.conflictFiles.length, 1); assert.equal(pc.read("A.md"), "one\nPCPC\nthree\n");
  await pc.plugin.gitSync.resolveConflict("A.md", "one\nBOTH\nthree\n"); await ipad.sync();
  assert.equal(ipad.read("A.md"), "one\nBOTH\nthree\n");
  execFileSync("git", ["-C", bare, "fsck", "--strict"], { stdio: "pipe" });
});
test("takes over a vault already linked by git, keeping history", async () => {
  const d = device("takeover"); execFileSync("git", ["clone", "-q", bare, path.join(tmp, "tk")]);
  fs.cpSync(path.join(tmp, "tk"), d.root, { recursive: true });
  const before = execFileSync("git", ["-C", bare, "rev-list", "--count", "main"]).toString();
  await d.plugin.onload(); await d.plugin.connectRepo("me/notes", "github_pat_good");
  assert.equal(execFileSync("git", ["-C", bare, "rev-list", "--count", "main"]).toString(), before);
});
test("an expired token gives a clear error and loses nothing", async () => {
  const d = device("expired"); await d.plugin.onload(); await d.plugin.connectRepo("me/notes", "github_pat_good");
  const saved = tokens.github_pat_good; delete tokens.github_pat_good; d.write("F.md", "eff\n");
  const r = await d.sync(); tokens.github_pat_good = saved;
  assert.match(r.error, /expired/); assert.equal(d.read("F.md"), "eff\n"); assert.equal((await d.sync()).success, true);
});
test("nothing else was contacted", () => {
  for (const s of sent) assert.match(s, /^(GET|POST) https:\/\/(github\.com\/me\/notes\.git\/|api\.github\.com\/(repos\/me\/(notes|site)$|user\/repos\?visibility=private))/);
});
