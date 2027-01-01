// Minimal stand-in for Obsidian: a disk-backed vault adapter, and requestUrl
// pointed at a local server instead of GitHub.
import * as fs from "fs";
import * as path from "path";
export const sent: string[] = [];
export async function requestUrl(req: any) {
  sent.push(`${req.method ?? "GET"} ${req.url}`);
  const local = process.env.TEST_SERVER!;
  const url = req.url.replace("https://api.github.com", `${local}/api`).replace("https://github.com", `${local}/git`);
  const r = await fetch(url, { method: req.method, headers: req.headers, body: req.body });
  const arrayBuffer = await r.arrayBuffer();
  const headers: Record<string, string> = {};
  r.headers.forEach((v, k) => (headers[k] = v));
  return { status: r.status, headers, arrayBuffer, get json() { return JSON.parse(Buffer.from(arrayBuffer).toString()); } };
}
export class DiskAdapter {
  constructor(private root: string) {}
  private p(x: string) { return path.join(this.root, x); }
  async readBinary(x: string) { const b = fs.readFileSync(this.p(x)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); }
  async write(x: string, d: string) { fs.writeFileSync(this.p(x), d); }
  async writeBinary(x: string, d: ArrayBuffer) { fs.writeFileSync(this.p(x), Buffer.from(d)); }
  async remove(x: string) { fs.unlinkSync(this.p(x)); }
  async mkdir(x: string) { fs.mkdirSync(this.p(x), { recursive: true }); }
  async rmdir(x: string, r: boolean) { r ? fs.rmSync(this.p(x), { recursive: true }) : fs.rmdirSync(this.p(x)); }
  async exists(x: string) { return fs.existsSync(this.p(x)); }
  async stat(x: string) { if (!fs.existsSync(this.p(x))) return null; const s = fs.statSync(this.p(x)); return { type: s.isDirectory() ? "folder" : "file", size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs }; }
  async list(x: string) {
    const out = { files: [] as string[], folders: [] as string[] };
    for (const e of fs.readdirSync(this.p(x), { withFileTypes: true }))
      (e.isDirectory() ? out.folders : out.files).push(x ? `${x}/${e.name}` : e.name);
    return out;
  }
}
export const notices: string[] = [];
export class Notice { constructor(m: string) { notices.push(m); } }
export const Platform = { isMobile: true };
export class FileSystemAdapter {}
export class TextFileView {}
export const modals: any[] = [];
export class Modal { contentEl = { empty() {} }; onClose() {} constructor(public app: any) {} open() { modals.push(this); } close() { this.onClose(); } }
export class Setting {}
export class Component {}
export const MarkdownRenderer = {};
export class PluginSettingTab { constructor(public app: any, public plugin: any) {} }
export class Plugin {
  data: any = null;
  constructor(public app: any) {}
  async loadData() { return this.data; }
  async saveData(d: any) { this.data = JSON.parse(JSON.stringify(d)); }
  addStatusBarItem() { return { addClass() {}, setText() {}, setAttribute() {}, addEventListener() {} }; }
  addRibbonIcon(_i: string, _t: string, cb: () => void) { const el: any = { on: new Set(), click: cb, toggleClass(c: string, v: boolean) { v ? el.on.add(c) : el.on.delete(c); }, setAttribute() {} }; return el; }
  addSettingTab() {} addCommand() {} registerEvent() {} registerDomEvent() {} registerInterval(t: any) { clearInterval(t); }
}
