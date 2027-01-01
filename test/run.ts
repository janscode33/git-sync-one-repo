import { ticks } from "./globals"; // must come first
import test from "node:test";
import assert from "node:assert/strict";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, execFileSync } from "child_process";
import { sent, DiskAdapter, modals, notices } from "./obsidian-mock";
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
let flaky = false;
let activeView: any = null;
const mainDoc = { visibilityState: "visible" };
const server = http.createServer((req, res) => {
  const auth = req.headers.authorization ?? "";
  const key = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString().split(":")[1] : auth.replace("Bearer ", "");
  const tok = tokens[key];
  const url = new URL(req.url!, "http://x");
  const json = (s: number, b: unknown) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (!tok) { res.writeHead(401, { "www-authenticate": "Basic" }); return res.end(); }
  if (url.pathname === "/api/user/repos") return json(200, tok.repos.filter((r: any) => r.private));
  const m = /^\/api\/repos\/(.+)$/.exec(url.pathname);
  if (m && flaky) return json(503, {});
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
function device(name: string, upstreamOn = false, secrets?: Map<string, string>) {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, ".obsidian/plugins/git-sync-one-repo"), { recursive: true });
  const app = {
    vault: { adapter: new (DiskAdapter as any)(root), configDir: ".obsidian", getName: () => name },
    workspace: { onLayoutReady() {}, on() {}, getActiveViewOfType: () => activeView, containerEl: { ownerDocument: mainDoc } },
    plugins: { enabledPlugins: new Set(upstreamOn ? ["git-obsi-sync"] : []) },
  };
  if (secrets) (app as any).secretStorage = { setSecret: (k: string, v: string) => { assert.match(k, /^[a-z0-9-]+$/); secrets.set(k, v); }, getSecret: (k: string) => secrets.get(k) ?? null };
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
const onServer = () => execFileSync("git", ["-C", bare, "ls-tree", "-r", "--name-only", "main"]).toString().split("\n").filter(Boolean);
async function connected(name: string, secrets?: Map<string, string>) {
  const d = device(name, false, secrets); await d.plugin.onload(); await d.plugin.connectRepo("me/notes", "github_pat_good"); return d;
}
test("a file over 50 MB is skipped and everything else syncs", async () => {
  const d = await connected("big");
  d.write("small-then-big.md", "v1\n"); await d.sync();
  fs.writeFileSync(path.join(d.root, "huge.bin"), Buffer.alloc(51 * 1024 * 1024)); fs.writeFileSync(path.join(d.root, "small-then-big.md"), Buffer.alloc(51 * 1024 * 1024, 97)); d.write("beside.md", "ok\n");
  notices.length = 0; await d.plugin.triggerManualSync();
  assert.ok(notices.some((n) => /over 50 MB/.test(n) && /huge\.bin/.test(n)), notices.join("|"));
  const names = onServer(); assert.ok(names.includes("beside.md")); assert.ok(!names.includes("huge.bin"));
  assert.equal(execFileSync("git", ["-C", bare, "show", "main:small-then-big.md"]).toString(), "v1\n");
  assert.ok(d.has("huge.bin")); assert.equal(fs.statSync(path.join(d.root, "small-then-big.md")).size, 51 * 1024 * 1024);
  fs.unlinkSync(path.join(d.root, "huge.bin")); d.write("small-then-big.md", "v2\n"); d.write("later.md", "ok\n");
  const r = await d.sync(); assert.equal(r.success, true); assert.deepEqual(r.oversized, []); assert.ok(onServer().includes("later.md"));
  const fresh = device("big-first"); fs.writeFileSync(path.join(fresh.root, "huge2.bin"), Buffer.alloc(51 * 1024 * 1024)); await fresh.plugin.onload();
  await fresh.plugin.connectRepo("me/notes", "github_pat_good"); assert.ok(!onServer().includes("huge2.bin")); assert.ok(fresh.has("huge2.bin"));
});
test("ten or more deletions wait for an answer; other changes sync", async () => {
  const d = await connected("del"), other = await connected("del-other");
  for (let i = 0; i < 12; i++) d.write(`pile/n${i}.md`, `note ${i}\n`); await d.sync(); await other.sync();
  const wipe = () => { for (let i = 0; i < 12; i++) fs.rmSync(path.join(d.root, `pile/n${i}.md`), { force: true }); };
  const left = () => onServer().filter((f) => f.startsWith("pile/")).length;
  wipe(); d.write("during.md", "still syncs\n"); modals.length = 0;
  await d.plugin.runSync("auto"); assert.equal(left(), 12); assert.ok(onServer().includes("during.md")); assert.equal(modals.length, 1);
  modals[0].close(); await d.plugin.runSync("auto"); assert.equal(modals.length, 1, "not asked twice"); assert.equal(left(), 12);
  // the other device edits one of them meanwhile: that edit comes back
  other.write("pile/n3.md", "edited elsewhere\n"); await other.sync(); await d.sync(); assert.equal(d.read("pile/n3.md"), "edited elsewhere\n"); wipe();
  await d.plugin.triggerManualSync(); assert.equal(modals.length, 2);
  await d.plugin.applyDeletionChoice("restore", modals[1].paths); assert.equal(left(), 12); assert.equal(d.read("pile/n7.md"), "note 7\n"); assert.equal(d.read("pile/n3.md"), "edited elsewhere\n");
  wipe(); const held = (await d.sync()).heldDeletions; assert.equal(held.length, 12);
  await d.plugin.applyDeletionChoice("delete", held); assert.equal(left(), 0); await other.sync(); assert.equal(other.has("pile/n7.md"), false);
});
test("moving a folder or deleting a few notes is not questioned", async () => {
  const d = await connected("move"); for (let i = 0; i < 15; i++) d.write(`old/m${i}.md`, `move ${i}\n`); await d.sync();
  fs.renameSync(path.join(d.root, "old"), path.join(d.root, "new")); let r = await d.sync(); assert.deepEqual(r.heldDeletions, []);
  assert.equal(onServer().filter((f) => f.startsWith("new/")).length, 15); assert.equal(onServer().filter((f) => f.startsWith("old/")).length, 0);
  for (let i = 0; i < 9; i++) fs.unlinkSync(path.join(d.root, `new/m${i}.md`)); r = await d.sync(); assert.deepEqual(r.heldDeletions, []); assert.equal(onServer().filter((f) => f.startsWith("new/")).length, 6);
});
test("keep both saves the other device's version beside yours", async () => {
  const a = await connected("kb-a"), b = await connected("kb-b");
  a.write("maps/c.canvas", "{\n\"v\": 0\n}"); await a.sync(); await b.sync();
  a.write("maps/c.canvas", "{\n\"v\": 1\n}"); b.write("maps/c.canvas", "{\n\"v\": 2\n}"); await a.sync();
  const [c] = (await b.sync()).conflictFiles; await b.plugin.gitSync.resolveConflict(c.path, c.ours, c.theirs); await a.sync();
  for (const d of [a, b]) { assert.equal(d.read("maps/c.canvas"), "{\n\"v\": 2\n}"); const copy = fs.readdirSync(path.join(d.root, "maps")).filter((f) => /^c \(conflict .*\)\.canvas$/.test(f)); assert.equal(copy.length, 1); assert.equal(d.read(`maps/${copy[0]}`), "{\n\"v\": 1\n}"); }
});
test("a repository that becomes public gets no more uploads", async () => {
  const d = await connected("pub"), o = await connected("pub-other"); await o.sync();
  d.plugin.privateCheckedAt = 0; notes.private = false; d.write("secret.md", "s\n");
  try {
    o.write("incoming.md", "in\n"); assert.equal((await o.sync()).success, true); // checked within the hour
    const r = await d.sync(); assert.match(r.error, /public/); assert.ok(!onServer().includes("secret.md")); assert.ok(d.has("incoming.md"), "downloads continue"); assert.equal(d.read("secret.md"), "s\n");
  } finally { notes.private = true; }
  assert.equal((await d.sync()).success, true); assert.ok(onServer().includes("secret.md"));
  // GitHub's API unreachable: an earlier yes this session counts, none does not
  flaky = true;
  try {
    d.plugin.privateCheckedAt = 1; d.write("f1.md", "1\n"); assert.equal((await d.sync()).success, true);
    d.plugin.privateCheckedAt = 0; d.write("f2.md", "2\n"); assert.match((await d.sync()).error, /retry/);
  } finally { flaky = false; }
  assert.equal((await d.sync()).success, true);
});
test("upgrading from 1.0.0 moves the token out of the settings file", async () => {
  const old = await connected("up"); assert.equal(old.plugin.data.githubToken, "github_pat_good", "no secret storage: unchanged");
  const secrets = new Map<string, string>(); const d = device("up", false, secrets); d.plugin.data = { ...old.plugin.data, excludePatterns: ["x/*"] };
  await d.plugin.onload(); assert.equal(d.plugin.data.githubToken, ""); assert.deepEqual([...secrets.values()], ["github_pat_good"]); assert.deepEqual(d.plugin.data.excludePatterns, ["x/*"]);
  d.write("upgraded.md", "u\n"); await d.plugin.triggerManualSync(); assert.ok(onServer().includes("upgraded.md")); assert.ok(!JSON.stringify(d.plugin.data).includes("github_pat"));
  const again = device("up", false, secrets); again.plugin.data = d.plugin.data; await again.plugin.onload(); assert.equal(again.plugin.settings.githubToken, "github_pat_good"); assert.equal(again.plugin.isSyncReady(), true);
  const broken = device("up2", false, { set() { throw new Error("locked"); }, get: () => null } as any); broken.plugin.data = { ...old.plugin.data }; await broken.plugin.onload(); await broken.plugin.saveSettings(); assert.equal(broken.plugin.data.githubToken, "github_pat_good", "kept when secret storage fails");
  await again.plugin.disconnect(); assert.deepEqual([...secrets.values()], [""]); assert.equal(again.plugin.data.githubToken, "");
  const lost = device("up3", false, new Map()); lost.plugin.data = { ...d.plugin.data }; notices.length = 0; await lost.plugin.onload(); assert.ok(notices.some((n) => /token is missing/.test(n)));
});
test("disconnecting cancels a sync that was waiting", async () => {
  const d = await connected("disc"); d.plugin.settings.syncIntervalMs = 50; const q = d.plugin.syncQueue; d.write("after.md", "no\n"); q.enqueue();
  await d.plugin.disconnect(); q.enqueue(); await q.flushNow(); await new Promise((r) => setTimeout(r, 250)); assert.ok(!onServer().includes("after.md"));
  const c = await connected("disc2"); c.plugin.settings.syncIntervalMs = 50; c.write("auto.md", "yes\n"); c.plugin.syncQueue.enqueue(); await new Promise((r) => setTimeout(r, 2500)); assert.ok(onServer().includes("auto.md"), "the timer itself works");
});
test("checks pick up changes without commits or uploads of their own", async () => {
  const a = await connected("chk-a"), b = await connected("chk-b"); await a.sync(); await b.sync();
  const count = () => Number(execFileSync("git", ["-C", bare, "rev-list", "--count", "main"]).toString());
  const local = (d: any) => execFileSync("git", ["-C", d.root, "rev-list", "--count", "main"]).toString();
  let now = Date.now() + 1e7; const check = (d: any) => d.plugin.checkIfDue((now += 61_000));
  // an hour of idle checks on both devices
  const before = count(), la = local(a), lb = local(b), data = JSON.stringify(a.plugin.data); sent.length = 0;
  for (let i = 0; i < 60; i++) { await check(a); await check(b); }
  assert.equal(count(), before); assert.equal(local(a), la); assert.equal(local(b), lb); assert.equal(JSON.stringify(a.plugin.data), data);
  assert.equal(sent.length, 120); assert.ok(sent.every((s) => s === "GET https://github.com/me/notes.git/info/refs?service=git-upload-pack"), [...new Set(sent)].join());
  // one real edit: exactly one commit in total, however often both check afterwards
  a.write("live.md", "hello\n"); await a.sync(); assert.equal(count(), before + 1);
  await check(b); assert.equal(b.read("live.md"), "hello\n"); b.plugin.syncQueue.enqueue(); await b.plugin.syncQueue.flushNow(); // Obsidian reports the written file as changed
  for (let i = 0; i < 10; i++) { await check(a); await check(b); } assert.equal(count(), before + 1);
  // not due, off, auto-sync off, typing, or edits waiting: no request at all
  sent.length = 0; await b.plugin.checkIfDue(now + 30_000); b.plugin.settings.checkMinutes = 0; await check(b); b.plugin.settings.checkMinutes = 5; await check(b); b.plugin.settings.checkMinutes = 1;
  b.plugin.settings.autoSync = false; await check(b); b.plugin.settings.autoSync = true; b.plugin.lastInputTime = now + 60_000; await check(b); b.plugin.lastInputTime = 0;
  b.plugin.syncQueue.dirty = true; await check(b); b.plugin.syncQueue.dirty = false; assert.deepEqual(sent, []);
  // a conflict is announced once and then left for the user
  a.write("live.md", "AAA\n"); await a.sync(); b.write("live.md", "BBB\n"); notices.length = 0; for (let i = 0; i < 5; i++) await check(b);
  assert.equal(notices.filter((n) => /two devices/.test(n)).length, 1); await b.plugin.gitSync.resolveConflict("live.md", "BBB\n");
  // expired token: told once; other trouble stays quiet
  const saved = tokens.github_pat_good; delete tokens.github_pat_good; notices.length = 0; for (let i = 0; i < 3; i++) await check(b); tokens.github_pat_good = saved;
  assert.equal(notices.length, 1); assert.match(notices[0], /rejected the token/); await check(b);
  const url = process.env.TEST_SERVER; process.env.TEST_SERVER = "http://127.0.0.1:1"; notices.length = 0; await check(b); process.env.TEST_SERVER = url; assert.deepEqual(notices, []);
});
test("the timer checks even if the plugin was loaded from the Settings window", async () => {
  const g = globalThis as any, real = g.activeDocument; const other = await connected("win-other");
  const settingsWindow = { visibilityState: "visible" }; g.activeDocument = settingsWindow;
  try {
    const d = device("win"); await d.plugin.onload(); const tick = ticks[ticks.length - 1]; await d.plugin.connectRepo("me/notes", "github_pat_good"); await d.sync();
    settingsWindow.visibilityState = "hidden"; g.activeDocument = mainDoc; // Settings closed
    other.write("from-ipad.md", "hi\n"); await other.sync();
    const settle = async () => { for (let i = 0; i < 100 && (d.plugin.checking || i < 3); i++) await new Promise((r) => setTimeout(r, 50)); };
    mainDoc.visibilityState = "hidden"; tick(); await settle(); assert.equal(d.plugin.lastCheck, null, "no checks while hidden");
    mainDoc.visibilityState = "visible"; tick(); await settle();
    assert.equal(d.plugin.lastCheck?.result, "changes found"); assert.equal(d.read("from-ipad.md"), "hi\n");
  } finally { g.activeDocument = real; mainDoc.visibilityState = "visible"; }
});
test("save-on-click mode: nothing moves until a save, and a save is one commit", async () => {
  const count = () => Number(execFileSync("git", ["-C", bare, "rev-list", "--count", "main"]).toString());
  const a = await connected("man-a"), other = await connected("man-b"); await a.sync(); await other.sync();
  const marked = (d: any) => d.plugin.status === "unsaved" && d.plugin.saveButton.on.has("git-sync-unsaved");
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  a.plugin.settings.syncIntervalMs = 50; a.write("pending.md", "x\n"); a.plugin.onVaultChange("pending.md"); await a.plugin.setAutoSync(false); // turned off while a sync was waiting
  assert.ok(marked(a)); const before = count(), local = execFileSync("git", ["-C", a.root, "rev-list", "--count", "main"]).toString(); sent.length = 0;
  for (let i = 0; i < 200; i++) { a.write("heavy.md", `edit ${i}\n`); a.plugin.onVaultChange("heavy.md"); if (i % 50 === 0) await wait(60); }
  await a.plugin.runSync("open"); await a.plugin.runSync("resume"); await a.plugin.runSync("auto"); await a.plugin.syncQueue.flushNow(); await a.plugin.checkIfDue(Date.now() + 1e9); await wait(1800);
  assert.deepEqual(sent, [], "no contact with GitHub"); assert.equal(count(), before); assert.equal(execFileSync("git", ["-C", a.root, "rev-list", "--count", "main"]).toString(), local, "no local commits either"); assert.ok(marked(a));
  // restart with unsaved edits: still marked, still nothing sent
  const again = device("man-a"); again.plugin.data = a.plugin.data; await again.plugin.onload(); await again.plugin.refreshUnsaved(); assert.ok(marked(again)); assert.deepEqual(sent, []);
  // the button saves everything as one commit
  again.plugin.saveButton.click(); for (let i = 0; i < 100 && again.plugin.status !== "idle"; i++) await wait(50);
  assert.equal(count(), before + 1); assert.equal(marked(again), false); await other.sync(); assert.equal(other.read("heavy.md"), "edit 199\n"); assert.ok(other.has("pending.md"));
  await again.plugin.triggerManualSync(); assert.equal(count(), before + 1, "saving with nothing new adds nothing");
  // downloaded changes are not mistaken for unsaved edits
  other.write("down.md", "d\n"); await other.sync(); await again.plugin.triggerManualSync(); again.plugin.onVaultChange("down.md"); await wait(1800); assert.equal(again.plugin.status, "idle"); assert.equal(again.read("down.md"), "d\n");
  // offline save: stays unsaved on disk, and goes out with the next save
  again.write("off.md", "o\n"); const url = process.env.TEST_SERVER; process.env.TEST_SERVER = "http://127.0.0.1:1"; await again.plugin.triggerManualSync(); process.env.TEST_SERVER = url;
  assert.equal(again.plugin.status, "error"); assert.equal(await again.plugin.gitSync.hasUnsavedChanges(), true); await again.plugin.triggerManualSync(); assert.ok(onServer().includes("off.md")); assert.equal(await again.plugin.gitSync.hasUnsavedChanges(), false);
  // typing that Obsidian has not written to disk yet is part of the save
  activeView = { save: async () => again.write("typed.md", "last words\n") }; await again.plugin.triggerManualSync(); activeView = null; await other.sync(); assert.equal(other.read("typed.md"), "last words\n");
  // turning auto-sync back on catches up straight away
  again.write("back.md", "b\n"); await again.plugin.setAutoSync(true); assert.ok(onServer().includes("back.md"));
});
test("nothing else was contacted", () => {
  for (const s of sent) assert.match(s, /^(GET|POST) https:\/\/(github\.com\/me\/notes\.git\/|api\.github\.com\/(repos\/me\/(notes|site)$|user\/repos\?visibility=private))/);
});
