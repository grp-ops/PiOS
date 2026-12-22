// Offline integration tests: no API calls, secrets, or session writes.
import assert from 'node:assert/strict';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const base = resolve(dirname(process.execPath), '../lib/node_modules/@earendil-works/pi-coding-agent');
const { loadExtensions } = await import(base + '/dist/core/extensions/loader.js');
const { loadThemeFromPath } = await import(base + '/dist/modes/interactive/theme/theme.js');
const { KeybindingsManager } = await import(base + '/dist/core/keybindings.js');
const { visibleWidth } = await import(base + '/node_modules/@earendil-works/pi-tui/dist/index.js');
const loaded = await loadExtensions([join(here, 'index.ts')], here);
assert.deepEqual(loaded.errors, []);
const ext = loaded.extensions[0];
const tool = ext.tools.get('ask').definition;
const alias = ext.tools.get('ask_user_question').definition;
assert.equal(tool.executionMode, 'sequential');
assert.equal(alias.executionMode, 'sequential');
assert.equal(alias.exposure, 'model-only');
assert.equal(alias.parameters, tool.parameters);
const theme = loadThemeFromPath(resolve(base, 'dist/modes/interactive/theme/dark.json'), 'truecolor');
const keys = new KeybindingsManager();
const tui = { terminal: { rows: 40, columns: 100 }, requestRender() {} };
const baseQuestion = { question: 'Choose a direction', options: [{ label: 'A', description: 'First option', recommended: true }, { label: 'B' }] };
let nextInteraction;
const ctx = { mode: 'tui', ui: { custom: async (factory, opts) => {
  assert.equal(opts.overlay, true);
  return new Promise((resolve, reject) => {
    const component = factory(tui, theme, keys, resolve);
    component.focused = true;
    try { nextInteraction(component); } catch (error) { reject(error); }
  });
} } };
const run = (params, interaction, signal) => {
  nextInteraction = interaction;
  return tool.execute('test', params, signal, undefined, ctx);
};
const enter = '\r', esc = '\x1b', down = '\x1b[B', up = '\x1b[A';
function renderCheck(component) {
  for (const height of [12, 24, 40]) {
    tui.terminal.rows = height;
    for (const width of [1, 5, 6, 20, 40, 100]) {
      const lines = component.render(width);
      for (const line of lines) assert.ok(visibleWidth(line) <= width, `Overflow ${visibleWidth(line)} > ${width}`);
      assert.ok(lines.length <= Math.max(5, Math.floor(height * 0.7)));
      component.invalidate();
    }
  }
  tui.terminal.rows = 40;
}
let result = await run(baseQuestion, c => { renderCheck(c); c.handleInput(down); c.handleInput(enter); });
assert.equal(result.details.status, 'answered');
assert.deepEqual(result.details.selected, ['B']);
result = await run(baseQuestion, c => c.handleInput('1'));
assert.deepEqual(result.details.selected, ['A']);
nextInteraction = c => c.handleInput('1');
const legacy = await alias.execute('legacy', baseQuestion, undefined, undefined, ctx);
assert.deepEqual(legacy.details.selected, ['A']);
result = await run(baseQuestion, c => c.handleInput(esc));
assert.equal(result.details.status, 'cancelled');
assert.deepEqual(result.details.selected, []);
result = await run(baseQuestion, c => { c.handleInput('3'); c.handleInput('Custom 日本語'); renderCheck(c); c.handleInput(enter); });
assert.equal(result.details.custom, 'Custom 日本語');
result = await run(baseQuestion, c => { c.handleInput('3'); c.handleInput('discard me'); c.handleInput(esc); c.handleInput(up); c.handleInput(enter); });
assert.deepEqual(result.details.selected, ['B']);
assert.equal(result.details.custom, null);
result = await run({ question: 'Free text?' }, c => { c.handleInput(enter); renderCheck(c); c.handleInput('My answer'); c.handleInput(enter); });
assert.equal(result.details.custom, 'My answer');
result = await run({ ...baseQuestion, multiSelect: true }, c => {
  c.handleInput('\x13'); // Empty submission stays in the dialog.
  c.handleInput(' '); c.handleInput(down); c.handleInput(' ');
  c.handleInput('3'); c.handleInput('and custom'); c.handleInput(enter);
  renderCheck(c); c.handleInput(enter); // Explicit Submit row.
});
assert.deepEqual(result.details.selected, ['A', 'B']);
assert.equal(result.details.custom, 'and custom');
result = await run({ ...baseQuestion, multiSelect: true }, c => { c.handleInput('1'); c.handleInput(esc); });
assert.equal(result.details.status, 'cancelled');
assert.deepEqual(result.details.selected, []); // No partial answers leak on dismissal.
result = await run({ ...baseQuestion, multiSelect: true }, c => { c.handleInput('1'); c.handleInput('1'); c.handleInput('2'); c.handleInput('\x13'); });
assert.deepEqual(result.details.selected, ['B']);
result = await run({ question: 'Long question 日本語 '.repeat(60), options: baseQuestion.options }, c => {
  renderCheck(c); c.handleInput('\x1b[6~'); renderCheck(c); c.handleInput('\x1b[5~'); renderCheck(c); c.handleInput('\x03');
});
assert.equal(result.details.status, 'cancelled');
await assert.rejects(run(baseQuestion, () => assert.fail('Aborted calls must not open UI'), AbortSignal.abort()));
const controller = new AbortController();
await assert.rejects(run(baseQuestion, c => { renderCheck(c); controller.abort(); }, controller.signal));
// Normal completion removes its abort listener.
const listenerSignal = new AbortController().signal;
let listeners = 0;
const add = listenerSignal.addEventListener.bind(listenerSignal), remove = listenerSignal.removeEventListener.bind(listenerSignal);
listenerSignal.addEventListener = (...args) => { listeners++; return add(...args); };
listenerSignal.removeEventListener = (...args) => { listeners--; return remove(...args); };
await run(baseQuestion, c => c.handleInput(enter), listenerSignal);
assert.equal(listeners, 0);
for (const mode of ['rpc', 'json', 'print']) {
  result = await tool.execute('test', baseQuestion, undefined, undefined, { mode });
  assert.equal(result.details.status, 'unavailable');
}
await assert.rejects(run({ question: ' ' }, () => {}), /blank/);
await assert.rejects(run({ question: '?', options: [{ label: 'A' }, { label: ' A ' }] }, () => {}), /unique/);
for (const args of [{}, baseQuestion]) {
  const c = tool.renderCall(args, theme, {});
  for (const line of c.render(40)) assert.ok(visibleWidth(line) <= 40);
}
for (const isPartial of [false, true]) {
  const c = tool.renderResult(result, { isPartial, expanded: true }, theme, { isError: false });
  for (const line of c.render(40)) assert.ok(visibleWidth(line) <= 40);
}
console.log('PASS: load; sequential tool; single/multiple/custom/free-text answers; blank guard; dismiss discards partial answers; abort before/during UI; listener cleanup; non-TUI fallback; long text, Unicode, scrolling, resize; renderers.');
