import { expect, it } from 'vitest';
import { renderCard } from '../../../src/card/run-renderer';
import { initialState, markInterrupted, markIdleTimeout, reduce, startRunRuntime, updateRunRuntime } from '../../../src/card/run-state';
function callbacks(value: unknown): Record<string, unknown>[] {
  if (!value || typeof value !== 'object') return [];
  const row = value as Record<string, unknown>;
  return [...(row.type === 'callback' && row.value ? [row.value as Record<string, unknown>] : []), ...Object.values(row).flatMap(callbacks)];
}
it('keeps exactly stop and refresh in every auxiliary state, including after completion', () => {
  for (const state of [initialState, reduce(initialState, { type: 'done', terminationReason: 'normal' }),
    reduce(initialState, { type: 'error', message: 'failed', terminationReason: 'failed' }), markInterrupted(initialState)]) {
    const values = callbacks(renderCard(state, { auxiliary: true, auxiliaryRunId: 'run-a', showStopButton: false }));
    expect(values.map(v => v.cmd)).toEqual(['stop', 'refresh']);
    expect(values[0]).toMatchObject({ auxiliaryRunId: 'run-a' });
  }
});
it('preserves the normal personal group management controls', () => {
  expect(callbacks(renderCard(initialState)).map(v => v.cmd)).toEqual(['stop', 'config', 'refresh', 'fork', 'finish']);
});

interface Element {
  tag: string;
  content?: string;
  text?: { content: string; lines?: number };
  expanded?: boolean;
  elements?: Element[];
}
function body(state: typeof initialState, auxiliary = true, auxiliaryPreviousReply = false): Element[] {
  return (renderCard(state, { auxiliary, auxiliaryPreviousReply }) as { body: { elements: Element[] } }).body.elements;
}
it('renders a Markdown table as readable rows while keeping an identical fenced example and links intact', () => {
  const table = '| 项目 | 数量 | 状态 | 详情 |\n| --- | --- | --- | --- |\n| `a\\|b` | 0 | 完成 | [查看](https://example.com/long/path/) |\n| B |  | 正常 | 待复核 |';
  const code = '```markdown\n' + table + '\n```';
  const full = code + '\n\n' + table + '\n\n**结论。**';
  const state = reduce(initialState, { type: 'text', delta: full });
  const content = body(state, false)[0]?.content;
  expect(content).toContain(code);
  expect(content?.slice(code.length)).toContain(
    '**项目**\n\n- **`a|b`**\n  - 数量：0\n  - 状态：完成\n  - 详情：[查看](https://example.com/long/path/)\n- **B**\n  - 数量：—\n  - 状态：正常\n  - 详情：待复核',
  );
  expect(content).toMatch(/\n+\*\*结论。\*\*$/);
});
it('keeps short commentary and final output inline while excluding thinking and tool details', () => {
  let state = reduce(initialState, { type: 'thinking', delta: 'private source history path' });
  state = reduce(state, { type: 'text', delta: 'Earlier progress update' });
  state = reduce(state, { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'pwd' } });
  state = reduce(state, { type: 'text', delta: '**已完成。**' });
  const elements = body(state);
  expect(elements.slice(0, 2)).toMatchObject([{ tag: 'markdown', content: 'Earlier progress update' }, { tag: 'markdown', content: '**已完成。**' }]);
  expect(elements.some(e => e.tag === 'collapsible_panel')).toBe(false);
  expect(JSON.stringify(elements)).not.toContain('pwd');
  expect(JSON.stringify(elements)).not.toContain('private source history path');
  expect(body(state, false)[0]).toMatchObject({ tag: 'markdown', content: 'Earlier progress update' });
});
it('shows a bounded Unicode-safe preview while retaining a long Markdown answer verbatim in details', () => {
  const full = '详细说明'.repeat(300) + '\n\n**' + '😀'.repeat(170) + '**\n\n```ts\n// **不是结论**\n```';
  const state = reduce(initialState, { type: 'text', delta: full });
  const elements = body(state, true, true);
  expect(body(state).some(e => e.tag === 'collapsible_panel')).toBe(false);
  expect(elements[0]).toMatchObject({ tag: 'markdown', content: '**' + '😀'.repeat(149) + '…**' });
  expect(elements.find(e => e.tag === 'collapsible_panel')).toMatchObject({
    expanded: false, elements: [{ tag: 'markdown', content: full }],
  });
  expect(body(state, false)[0]).toMatchObject({ tag: 'markdown', content: full });
});
it('keeps the latest answer complete and concise older replies inline', () => {
  for (const content of ['```ts\n' + 'const ok = true;\n'.repeat(10) + '```', '一\n二\n三\n四\n五\n六', '😀'.repeat(1000)]) {
    const state = reduce(initialState, { type: 'text', delta: content });
    for (const previous of [true, false]) {
      const elements = body(state, true, previous);
      expect(elements[0]).toMatchObject({ tag: 'markdown', content });
      expect(elements.some(e => e.tag === 'collapsible_panel')).toBe(false);
    }
  }
  const state = reduce(initialState, { type: 'text', delta: '😀'.repeat(1001) });
  expect(body(state).some(e => e.tag === 'collapsible_panel')).toBe(false);
  expect(body(state, true, true).some(e => e.tag === 'collapsible_panel')).toBe(true);
});
it('folds a tall previous reply and uses the last paragraph when no standalone bold text exists', () => {
  const details = Array.from({ length: 10 }, () => '详细说明'.repeat(10)).join('\n');
  const full = details + '\n\n最后一段包含一个 **重点**。';
  const state = reduce(reduce(initialState, { type: 'text', delta: full }), { type: 'done', terminationReason: 'normal' });
  expect(body(state, true, true)[0]).toMatchObject({ tag: 'markdown', content: '最后一段包含一个 重点。' });
  expect(body(state, true, true)[1]).toMatchObject({ tag: 'collapsible_panel', expanded: false });
  expect(body(state)[0]).toMatchObject({ tag: 'markdown', content: full });
  const tenLines = reduce(initialState, { type: 'text', delta: details });
  expect(body(tenLines, true, true)[0]).toMatchObject({ tag: 'markdown', content: details });
});
it.each([299, 300])('keeps the short-reply minimum for many-line text at %i characters', length => {
  const firstLines = Array.from({ length: 10 }, () => '字'.repeat(20)).join('\n') + '\n';
  const state = reduce(initialState, { type: 'text', delta: firstLines + '字'.repeat(length - firstLines.length) });
  expect(body(state, true, true).some(element => element.tag === 'collapsible_panel')).toBe(length === 300);
});
it('shows the last three standalone bold paragraphs in order and ignores quoted and fenced text', () => {
  const full = '过程'.repeat(600) + '\n\n**过早的结论**\n\n- **先前结论**\n- **最终结论**\n\n**下一步。**\n\n> **引用**\n\n```\n**代码**\n```';
  const state = reduce(initialState, { type: 'text', delta: full });
  expect(body(state, true, true)[0]).toMatchObject({ tag: 'markdown', content: '**先前结论**\n\n**最终结论**\n\n**下一步。**' });
});
it('keeps adjacent standalone bold lines separate and gives each room within the shared limit', () => {
  const full = ['说明'.repeat(600), '', '**第一段**', '**' + '😀'.repeat(200) + '**',
    '正文里的 **提示**。', '**最后一段**'].join('\n');
  const state = reduce(initialState, { type: 'text', delta: full });
  expect(body(state, true, true)[0]).toMatchObject({ tag: 'markdown',
    content: '**第一段**\n\n**' + '😀'.repeat(142) + '…**\n\n**最后一段**' });
});
it('keeps a previously folded card closed when the rendered reply becomes shorter', () => {
  const content = '**最终结论。**';
  const state = reduce(reduce(initialState, { type: 'text', delta: content }), { type: 'done', terminationReason: 'normal' });
  const card = renderCard(state, { collapseReply: 'always' });
  expect(card).toMatchObject({ body: { elements: [
    { tag: 'markdown', content },
    { tag: 'collapsible_panel', expanded: false },
  ] } });
});
it('does not add an empty details panel to a concise answer or a thinking-only update', () => {
  expect(body(reduce(initialState, { type: 'text', delta: '已完成。' })).some(e => e.tag === 'collapsible_panel')).toBe(false);
  expect(body(reduce(initialState, { type: 'thinking', delta: 'internal reasoning' })).some(e => e.tag === 'collapsible_panel')).toBe(false);
});
it.each([1, 1000, 1001])('keeps previous replies inline through 1000 Unicode characters (%i)', length => {
  const content = '😀'.repeat(length);
  const text = reduce(initialState, { type: 'text', delta: content });
  const state = reduce(text, { type: 'done', terminationReason: 'normal' });
  for (const auxiliary of [false, true]) {
    const card = renderCard(state, { auxiliary, collapseReply: true }) as { body: { elements: Element[] } };
    expect(card.body.elements.some(element => element.tag === 'collapsible_panel')).toBe(length > 1000);
    if (length <= 1000) expect(card.body.elements[0]).toMatchObject({ tag: 'markdown', content });
  }
});
it.each(['done', 'error', 'interrupted', 'idle_timeout'] as const)('folds status and controls only for long output after %s', terminal => {
  for (const detailed of [false, true]) {
    let running = startRunRuntime(initialState, 1_000);
    running = reduce(running, { type: 'text', delta: detailed ? '详细回答。'.repeat(300) : '简短回答。' });
    running = updateRunRuntime(running, { nowMs: 2_000 });
    const visible = body(running);
    expect(visible.some(e => e.tag === 'column_set')).toBe(true);
    expect(visible.some(e => e.content?.includes('运行中'))).toBe(true);
    const finished = terminal === 'interrupted' ? markInterrupted(running)
      : terminal === 'idle_timeout' ? markIdleTimeout(running, 5)
      : reduce(running, terminal === 'done' ? { type: 'done', terminationReason: 'normal' }
        : { type: 'error', message: 'visible failure', terminationReason: 'failed' });
    const elements = body(finished, true, true);
    expect(body(finished).some(e => e.tag === 'collapsible_panel')).toBe(false);
    const panels = elements.filter(e => e.tag === 'collapsible_panel');
    if (!detailed) {
      expect(panels).toHaveLength(0);
      expect(elements.some(e => e.tag === 'column_set')).toBe(true);
      expect(JSON.stringify(elements)).toContain('最近更新');
      expect(callbacks(elements).map(v => v.cmd)).toEqual(['stop', 'refresh']);
      continue;
    }
    expect(panels).toHaveLength(1);
    expect(panels[0]!.expanded).toBe(false);
    expect(elements.some(e => e.tag === 'column_set')).toBe(false);
    expect(elements.some(e => e.content?.includes('最近更新'))).toBe(false);
    expect(JSON.stringify(panels[0])).toContain('最近更新');
    expect(callbacks(panels[0]).map(v => v.cmd)).toEqual(['stop', 'refresh']);
    expect(body(finished, false).some(e => e.tag === 'column_set')).toBe(true);
  }
});
