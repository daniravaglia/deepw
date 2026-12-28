import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Graph } from '../../core/graph.js';

// OMP binds the factory separately in each child session.
const agents = new Map();
const key = (ctx, event) => `${ctx.agent.id}:${event.toolCallId}`;

export default function graphExtension(pi) {
  let graph;
  pi.on('session_start', (_, ctx) => {
    if (ctx.agent.kind === 'main') {
      const session = ctx.sessionManager;
      const dir = session.getSessionFile() && session.getArtifactsDir();
      const log = dir ? join(dir, `graph-${session.getSessionId()}.jsonl`) : undefined;
      graph = new Graph(ctx.cwd, log, message => ctx.ui.notify(message, 'warning'));
      graph.ensureWorker();
    } else graph = agents.get(ctx.agent.parentId);
    if (graph) agents.set(ctx.agent.id, graph);
  });
  pi.on('tool_execution_start', (event, ctx) => {
    graph?.start(key(ctx, event), ctx.cwd, event.toolName, event.args);
  });
  pi.on('tool_call', (event, ctx) => {
    // Nested eval invocations have no execution-start event of their own.
    if (event.parentToolCallId) graph?.start(key(ctx, event), ctx.cwd, event.toolName, event.input);
    // Do not race the initial snapshot with the first disk mutation.
    if (['edit','write','apply_patch','ast_edit','bash','eval'].includes(event.toolName)) return graph?.ready;
  });
  pi.on('tool_result', (event, ctx) => {
    graph?.result(key(ctx, event), ctx.cwd, ctx.agent.id, event);
  });
  pi.on('tool_execution_end', (event, ctx) => { graph?.end(key(ctx, event)); });
  pi.registerCommand('graph', {
    description: 'Open the live software map: /graph [project directory]',
    async handler(args, ctx) {
      if (!graph) return ctx.ui.notify('No active graph session', 'warning');
      const project = typeof args === 'string' ? args.trim() : args?.project || args?.path;
      const url = await graph.open(project);
      ctx.ui.notify(`Software map: ${url}`, 'info');
      const child = spawn('xdg-open', [url], {detached:true, stdio:'ignore'});
      child.on('error', () => ctx.ui.notify(`Open ${url} in your browser`, 'warning'));
      child.unref();
    }
  });
  pi.on('session_shutdown', (_, ctx) => {
    if (agents.get(ctx.agent.id) === graph) agents.delete(ctx.agent.id);
    const closing = ctx.agent.kind === 'main' ? graph?.close() : undefined;
    graph = undefined;
    return closing;
  });
}
