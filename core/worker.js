import { parentPort, workerData } from 'node:worker_threads';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
// OMP's standalone Bun worker does not search the extension's node_modules.
import { createTwoFilesPatch } from '../node_modules/diff/libesm/index.js';
import { Journal } from './journal.js';
import { DependencyIndex } from './dependency-index.js';
import { Architecture } from './architecture.js';

const {root, log} = workerData;
const warn = warning => parentPort.postMessage({warning});
const journal = new Journal(log, warn);
const index = new DependencyIndex(root);
const architecture = new Architecture(root, append, mapStatus => parentPort.postMessage({mapStatus}));
const restored = new Map();
// AST edits can report paths without a before-image. Keep only a bounded
// working set for these operations, never the entire project's source.
const recent = new Map();
let characters = 0;
function remember(path, text) {
  characters -= recent.get(path)?.length ?? 0;
  recent.delete(path);
  const limit = 2 ** 21;
  if (typeof text !== 'string' || text.length > limit) return;
  while (characters + text.length > limit) {
    const oldest = recent.keys().next().value;
    characters -= recent.get(oldest).length;
    recent.delete(oldest);
  }
  recent.set(path, text);
  characters += text.length;
}
let batch = [];
function publish() {
  if (!batch.length) return;
  parentPort.postMessage({batch});
  batch = [];
}
function stage(event, location) {
  const {diff, text, ...metadata} = event;
  // Ephemeral sessions and a failed journal must never spill into another log.
  batch.push({metadata, content:diff === undefined && text === undefined ? undefined : location ?? diff ?? text});
  if (batch.length === 100) publish();
}
async function restore() {
  await journal.restore((event, location) => {
    stage(event, location);
    if (event.type !== 'change' && event.type !== 'edges') {
      architecture.restore(event);
      return;
    }
    if (event.kind === 'deleted') restored.delete(event.path);
    else restored.set(event.path, event.edges);
  });
  publish();
  await architecture.start();
  publish();
}
async function append(event) {
  stage(event, await journal.append(event));
}
async function currentText(path) {
  try {
    const file = resolve(root, path);
    const info = await stat(file);
    if (info.isFile() && info.size <= 2 ** 20) return await readFile(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') warn(`Graph snapshot: ${error.message}`);
  }
}
async function processMessage(message) {
  if (message.type === 'project') return architecture.start(message.project);
  if (message.type === 'close') {
    architecture.close();
    await journal.close();
    parentPort.postMessage({closed:true});
    return;
  }
  if (message.type === 'read' || message.type === 'references') return append(message);
  const {before = recent.get(message.path), after, ...event} = message;
  const {path, kind} = event;
  const text = after === undefined && kind !== 'deleted' ? await currentText(path) : after;
  remember(path, text);
  if (!event.diff && before !== undefined && text !== undefined) {
    event.diff = createTwoFilesPatch(path, path, before ?? '', text ?? '', '', '', {timeout:80});
  }
  event.diff ||= kind === 'created' && text === '' ? 'Created empty file' : 'Diff unavailable';
  await append(event);
  await architecture.change(path, kind === 'deleted' ? null : text);
  if (restored.size) {
    await index.restore(restored);
    restored.clear();
  }
  for (const update of await index.change(path, kind, text)) await append(update);
}
// Preserve edit/edge ordering even when a resolver or disk operation yields.
let queue = restore().catch(error => architecture.failed(error)).finally(() => {
  parentPort.postMessage({ready:true});
});
parentPort.on('message', message => {
  // Deliver an edit and its edges together so unchanged links never flicker
  // out of the simulation between the two journal writes.
  queue = queue.then(() => processMessage(message))
    .catch(error => warn(`Graph worker: ${error.message}`))
    .finally(publish);
});
