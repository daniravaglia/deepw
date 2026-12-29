import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Graph} from '../core/graph.js';

const run = promisify(execFile);

test('Bash observes compound reads and script edits even on nonzero exit', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'deepw-shell-'));
  const root = join(dir, 'project');
  t.after(() => rm(dir, {recursive:true, force:true}));
  await mkdir(join(root, 'app'), {recursive:true});
  await mkdir(join(root, '.venv'));
  for (const path of ['app/orders.py', 'app/payments.py', 'app/remove.py', '.venv/ignored.py', '../outside.py']) {
    await writeFile(join(root, path), 'price = 10\n');
  }
  await symlink(join(dir, 'outside.py'), join(root, 'external.py'));
  const graph = new Graph(root);
  const url = await graph.open(root);
  t.after(() => { if (graph.worker.threadId !== -1) return graph.close(); });
  await graph.ready;
  async function send(action, id) {
    const response = await fetch(url + 'events', {method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({action, id, tool:'Bash'})});
    assert.equal(response.status, 204);
  }
  await send('start', 'first');
  await send('start', 'second');
  await run('bash', ['-c', `cd app && cat {orders,payments}.py | wc -l; grep price *.py; cat ../external.py ../.venv/ignored.py`], {cwd:root});
  await send('end', 'first');
  await assert.rejects(run('bash', ['-c', `python3 - <<'PY'
from pathlib import Path
Path('app/orders.py').write_text('price = 20\\n')
Path('app/new.py').write_text('value = 1\\n')
Path('app/remove.py').unlink()
PY
exit 2`], {cwd:root}), {code:2});
  await send('end', 'second');
  await graph.close();
  const refs = graph.history.filter(e => e.type === 'references').flatMap(e => e.paths);
  assert(refs.includes('app/payments.py'));
  assert(!refs.some(path => path.includes('ignored') || path.includes('external') || path.includes('outside')));
  const changes = graph.history.filter(e => e.type === 'change');
  assert.deepEqual(Object.fromEntries(changes.map(e => [e.path, e.kind])), {
    'app/orders.py':'modified', 'app/new.py':'created', 'app/remove.py':'deleted'
  });
  const diff = await graph.content(changes.find(e => e.path === 'app/orders.py').contentId);
  assert.match(diff, /-price = 10\n\+price = 20/);
});
