// Exercise the actual desktop view and persistence code against the CLI's
// SQLite database. Only the Tauri transport is replaced with host stdio.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { workspaceSources } from './workspace-sources.mjs';

async function desktopClient(fixtureRoot, fixtureRpc) {
  const ui = fileURLToPath(new URL('../packages/@codepapr/ui/src/', import.meta.url));
  const require = createRequire(path.join(ui, 'fixture.cjs'));
  const bridge = path.join(fixtureRoot, 'desktop-bridge.mjs');
  const outfile = path.join(fixtureRoot, 'desktop-projection.mjs');
  fs.writeFileSync(bridge, 'export let invoke; export function connect(fn) { invoke = fn; }');
  await require('esbuild').build({
    stdin: {
      resolveDir: ui,
      contents: `
        export { connect } from '@tauri-apps/api/core';
        export { hydrateSessionContext, maintainContextSurface } from './store/internals/contextSurfaceStore';
        export { loadSessions, loadSessionMessages, rememberLoadedMessageBatch, saveMessageBatch } from './utils/projectStorage';
        export { buildEffectiveContextMessages } from './utils/contextCompaction';
      `,
    },
    bundle: true, platform: 'node', format: 'esm', outfile,
    alias: { ...workspaceSources, '@tauri-apps/api/core': bridge },
  });
  const desktop = await import(pathToFileURL(outfile).href);
  const methods = {
    load_sessions: 'db/loadSessions', load_session_messages: 'db/loadSessionSnapshot',
    save_message_batch: 'db/saveDesktopSession', load_context_surface: 'db/loadContextSurface',
    save_context_surface: 'db/saveContextSurface',
  };
  desktop.connect(async (command, { workspacePath, ...params }) => {
    if (!methods[command]) throw new Error('Unexpected desktop operation: ' + command);
    return fixtureRpc(workspacePath, methods[command], params);
  });
  return desktop;
}

export async function reopenDesktopAfterCli({
  fixtureRoot, fixtureRpc, workspace, sessionId, run, startMockProvider, sseContent, check,
}) {
  const desktop = await desktopClient(fixtureRoot, fixtureRpc);
  const load = () => fixtureRpc(workspace, 'db/loadSessionSnapshot', { sessionId });
  const afterCli = load();
  const session = (await desktop.loadSessions(workspace)).find(row => row.id === sessionId);
  const { messages: rows, revision } = await desktop.loadSessionMessages(workspace, sessionId);
  desktop.rememberLoadedMessageBatch(workspace, sessionId, rows, revision, session);
  const first = await desktop.hydrateSessionContext(workspace, sessionId, rows);
  const content = desktop.buildEffectiveContextMessages(first.messages).map(m => m.content);
  check('desktop reopens the CLI reply without reintroducing skipped history',
    !first.degraded && content.includes('desktop-reopen-response-mark') && !content.includes('desktop-unmounted-mark'));

  const time = Date.now();
  rows.push(
    { id: 'hidden-user', role: 'user', content: 'hidden-user-mark', hidden: true, timestamp: time },
    { id: 'evidence', role: 'assistant', content: 'desktop-evidence-mark', hidden: true,
      synthetic: true, carryForwardInContext: true, timestamp: time + 1 },
    { id: 'new-user', role: 'user', content: 'desktop-continued-mark', timestamp: time + 2 },
    { id: 'new-assistant', role: 'assistant', content: 'desktop-response-mark', timestamp: time + 3 },
  );
  const saved = await desktop.saveMessageBatch(workspace, session, rows);
  await desktop.maintainContextSurface(workspace, sessionId, rows, saved.revision);
  const expected = [...afterCli.contextMessageIds, 'evidence', 'new-user', 'new-assistant'];
  const persisted = fixtureRpc(workspace, 'db/loadContextSurface', { sessionId });
  const sameIds = ids => JSON.stringify(ids) === JSON.stringify(expected);
  check('desktop and CLI agree on the new model context',
    sameIds(persisted.nodes.map(node => node.messageId)) && sameIds(load().contextMessageIds));

  const provider = await startMockProvider([sseContent('cli-confirmed-mark')]);
  try {
    const result = await run(provider, 'confirm-order-mark', 'cli-reopen-desktop');
    const sent = provider.requests[0]?.messages?.map(m => m.content) ?? [];
    const wanted = ['desktop-compacted-summary-mark', 'desktop-retained-user-mark', 'desktop-retained-assistant-mark',
      'desktop-reopen-user-mark', 'desktop-reopen-response-mark', 'desktop-evidence-mark',
      'desktop-continued-mark', 'desktop-response-mark', 'confirm-order-mark'];
    const indexes = wanted.map(text => sent.indexOf(text));
    check('CLI receives each retained turn exactly once in order after a desktop save',
      result.code === 0 && result.doc?.sessionPersistence?.status === 'saved'
      && !sent.includes('desktop-unmounted-mark') && !sent.includes('hidden-user-mark')
      && indexes.every((index, i) => index >= 0 && index === sent.lastIndexOf(wanted[i]) && (!i || indexes[i - 1] < index)),
      `exit=${result.code}, positions=${indexes.join(',')}`);
    const archive = JSON.parse(load().messagesJson);
    check('unselected archive rows survive both round trips',
      ['desktop-unmounted-mark', 'hidden-user-mark', 'cli-confirmed-mark'].every(text =>
        archive.filter(m => m.content === text).length === 1));
  } finally {
    provider.close();
  }
}
