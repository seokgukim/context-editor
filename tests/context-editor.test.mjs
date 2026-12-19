import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import setup from '../context-editor.ts';

// Use Pi's real branch and compaction logic, but drive the extension hooks locally.
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'context-editor-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const sm = SessionManager.inMemory(cwd);
  const dir = join(cwd, '.pi.local', 'context-editor', sm.getSessionId());
  const ctx = { cwd, sessionManager: sm, ui: { notify() {} } };
  const hooks = {}, tools = {};
  let active = [];
  function start() {
    setup({
      on: (name, fn) => { hooks[name] = fn; },
      registerTool: tool => { tools[tool.name] = tool; },
      registerCommand() {},
      getActiveTools: () => active,
      setActiveTools: names => { active = names; },
    });
    const previous = process.env.PI_CONTEXT_EDITOR;
    try {
      process.env.PI_CONTEXT_EDITOR = '1';
      hooks.session_start({}, ctx);
    } finally {
      if (previous === undefined) delete process.env.PI_CONTEXT_EDITOR;
      else process.env.PI_CONTEXT_EDITOR = previous;
    }
  }
  start();
  const project = (messages = sm.buildSessionContext().messages) =>
    hooks.context({ messages }, ctx)?.messages ?? messages;
  const index = () => readFileSync(join(dir, 'index.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  function fold(ranges) {
    project();
    const rows = ranges.map(([from, to]) => ({ from, to, summary: `fold-${from}` }));
    writeFileSync(join(dir, 'edits.json'), JSON.stringify({ base: index()[0].base, last_id: rows.at(-1).to, rows }));
  }
  async function lookup(args) {
    assert.ok(active.includes('context_editor_lookup'));
    const result = await tools.context_editor_lookup.execute('test', args, undefined, undefined, ctx);
    return result.content[0].text;
  }
  let timestamp = 0;
  const append = message => sm.appendMessage({ timestamp: timestamp++, ...message });
  const user = content => append({ role: 'user', content });
  const say = text => append({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] });
  return { sm, start, project, index, fold, lookup, append, user, say };
}

function history(t) {
  const f = fixture(t);
  const root = f.user('request');
  f.say('alpha');
  f.append({ role: 'assistant', stopReason: 'toolUse', content: [
    { type: 'thinking', thinking: 'PRIVATE_THOUGHT', thinkingSignature: 'PRIVATE_SIGNATURE' },
    { type: 'toolCall', name: 'read', id: 'T', arguments: { path: 'PRIVATE_ARGUMENT' } },
  ] });
  const result = f.append({ role: 'toolResult', toolCallId: 'T', toolName: 'read', isError: false,
    content: [{ type: 'text', text: 'ORIGINAL_OUTPUT' }] });
  const kept = f.say('gamma');
  f.say('delta');
  f.fold([[1, 2]]);
  assert.match(JSON.stringify(f.project()), /fold-1/);
  return { ...f, root, result, kept };
}

test('reloading the extension preserves valid summaries as history grows', t => {
  const f = history(t);
  f.say('later');
  f.start();
  assert.match(JSON.stringify(f.project()), /fold-1/);
});

test('changed tool output invalidates a saved summary', t => {
  const f = history(t);
  f.sm.getEntry(f.result).message.content[0].text = 'changed';
  const output = JSON.stringify(f.project());
  assert.doesNotMatch(output, /fold-1/);
  assert.match(output, /changed/);
});

test('a reordered request passes through unchanged', t => {
  const f = history(t);
  const messages = f.sm.buildSessionContext().messages;
  [messages[1], messages[4]] = [messages[4], messages[1]];
  assert.deepEqual(f.project(messages), structuredClone(messages));
  assert.ok(f.index()[0].edit_error);
});

test('native compaction keeps the native summary and original numbering', t => {
  const f = history(t);
  f.sm.appendCompaction('native', f.kept, 1000);
  const messages = f.sm.buildSessionContext().messages;
  assert.deepEqual(f.project(), messages);
  assert.deepEqual(f.index().slice(1).map(row => row.seq), [3, 4]);
});

test('lookup recovers compacted text without private blocks or arguments', async t => {
  const f = history(t);
  f.sm.appendCompaction('native', f.kept, 1000);
  for (const view of ['text', 'index']) {
    const output = await f.lookup({ from: 1, to: 2, view });
    assert.match(output, /ORIGINAL_OUTPUT/);
    assert.doesNotMatch(output, /PRIVATE/);
  }
});

test('a divergent branch cannot inherit a summary for the same numbers', t => {
  const f = history(t);
  f.sm.branch(f.root);
  for (const text of ['one', 'two', 'three', 'four']) f.say(text);
  assert.deepEqual(f.project(), f.sm.buildSessionContext().messages);
  assert.ok(f.index()[0].edit_error);
});

test('128 rows trigger a plan; applying it leaves four summaries and eight originals', t => {
  const f = fixture(t);
  for (let i = 1; i <= 128; i++) f.say(`step-${i}`);
  f.user('continue');
  const notice = f.project().at(-1).content.at(-1).text;
  assert.match(notice, /Compaction due/);
  const ranges = [[1, 64], [65, 96], [97, 112], [113, 120]];
  for (const [from, to] of ranges) assert.ok(notice.includes(`"from":${from},"to":${to}`));
  f.fold(ranges);
  const assistants = f.project().filter(m => m.role === 'assistant');
  assert.equal(assistants.length, 12);
  assert.equal(f.index()[0].live_rows, 12);
  assert.deepEqual(assistants.slice(4), f.sm.buildSessionContext().messages.slice(120, 128));
});

test('lookup continues a long step without dropping text', async t => {
  const f = fixture(t);
  const text = 'X'.repeat(12000) + 'END_OF_STEP';
  f.say(text);
  const first = await f.lookup({ from: 1, to: 1 });
  const [page, cursor] = first.split('\n\nContinue with context_editor_lookup ');
  const next = await f.lookup(JSON.parse(cursor));
  const body = s => s.slice(s.indexOf('\n') + 1);
  assert.ok((body(page) + body(next)).endsWith(text));
});
