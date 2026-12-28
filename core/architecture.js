import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { relative, resolve, isAbsolute, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';

export const engine = process.env.CODEMAP_BIN || resolve(import.meta.dirname, '../build/codemap');
export const broadRoot = path => ['/', homedir(), tmpdir(), '/tmp', '/var/tmp'].includes(path);
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 24);

// A private native index per session. Feed exact tool snapshots, not the next
// version of a file that happens to be on disk when the worker catches up.
export class Architecture {
  constructor(root, append, report) {
    this.root = root;
    this.append = append;
    this.report = report;
    this.saved = new Map();
  }
  restore(event) {
    if (event.type === 'mapStart') {
      this.project = event.project;
      this.saved.clear();
      this.complete = false;
    } else if (event.type === 'unit') this.remember(event);
    else if (event.type === 'mapReady') this.complete = true;
  }
  remember(event) {
    if (event.removed) this.saved.delete(event.path);
    else this.saved.set(event.path, {digest:event.digest, links:hash(JSON.stringify(event.edges))});
  }
  async receive() {
    const line = await this.lines.next();
    if (line.done) throw new Error(this.stderr || 'Codemap stopped before sending a result');
    const data = JSON.parse(line.value);
    if (data.error) throw new Error(data.error);
    return data;
  }
  async start(project = this.project || this.root) {
    if (this.child && project === this.project) return;
    this.close();
    if (broadRoot(project)) return this.report('Select a project with /graph /path/to/project');
    try {
      if (!(await stat(project)).isDirectory()) throw new Error('Expected a project directory');
      await access(engine, constants.X_OK);
      this.stderr = '';
      const process = this.child = spawn(engine, ['stream', project], {stdio:['pipe','pipe','pipe']});
      process.on('error', error => { this.stderr = error.message; });
      process.stdin.on('error', error => { this.stderr = error.message; });
      process.stderr.on('data', data => { this.stderr = String(data).slice(-512); });
      this.lines = createInterface({input:process.stdout, crlfDelay:Infinity})[Symbol.asyncIterator]();
      const initial = await this.receive();
      const resume = this.complete && this.project === project;
      const baseline = !resume;
      this.project = project;
      if (!resume) {
        this.saved.clear();
        await this.append({type:'mapStart', project, root:this.root});
      }
      const missing = new Set(this.saved.keys());
      for (const file of initial.files) missing.delete(file.path);
      initial.removed = [...missing];
      await this.apply(initial, resume, baseline);
      if (!resume) await this.append({type:'mapReady'});
      this.complete = true;
      this.report('');
    } catch (error) { this.failed(error); }
  }
  async apply({files, removed}, sync = false, baseline = false) {
    for (const path of removed) {
      if (!this.saved.delete(path)) continue;
      await this.append({type:'unit', path, removed:true, sync});
    }
    for (const file of files) {
      const {path, text, edges} = file;
      const old = this.saved.get(path);
      const digest = text === undefined ? old?.digest : hash(text);
      if (old && digest === old.digest && old.links === hash(JSON.stringify(edges))) continue;
      const unit = {type:'unit', path, digest, edges, sync, baseline};
      if (text !== undefined) {
        unit.text = text;
        const lines = text.split('\n');
        unit.symbols = file.symbols.map(symbol => ({...symbol,
          digest:hash(lines.slice(symbol.line - 1, symbol.end_line).join('\n'))}));
      }
      this.remember(unit);
      await this.append(unit);
    }
  }
  async change(name, text) {
    if (!this.child || !name.endsWith('.py') || text === undefined) return;
    const path = relative(this.project, resolve(this.root, name));
    if (isAbsolute(path) || path.startsWith('..' + sep)) return;
    try {
      this.child.stdin.write(JSON.stringify({path,text}) + '\n');
      await this.apply(await this.receive());
    } catch (error) { this.failed(error); }
  }
  failed(error) {
    this.close();
    this.report(`Codemap: ${error.message}`);
  }
  close() {
    this.child?.stdin.end();
    this.child?.kill();
    this.child = undefined;
  }
}
