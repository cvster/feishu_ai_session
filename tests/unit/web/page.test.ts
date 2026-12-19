import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { WebMarkdown } from '../../../src/web/markdown';
import { bridgeWebPage } from '../../../apps/bridge-web/page';

// Exercise the shipped browser script with controlled HTTP/SSE arrival order.
class Element {
  children: Element[] = [];
  textContent = '';
  className = '';
  src = '';
  hidden = false;
  value = '';
  name = '';
  disabled = false;
  clientHeight = 480;
  private top = 0;
  onclick?: (event?: { stopPropagation(): void }) => void | Promise<void>;
  oninput?: () => void;
  onerror?: () => void;
  onsubmit?: (event: { preventDefault(): void }) => Promise<void>;
  onkeydown?: (event: { key: string; preventDefault(): void }) => void;
  oncancel?: (event: { preventDefault(): void }) => void;
  open = false;
  isConnected = true;
  style: Record<string, string> = {};
  checked = false;
  pointer?: number;
  setPointerCapture(id: number) { this.pointer = id; }
  hasPointerCapture(id: number) { return this.pointer === id; }
  releasePointerCapture() { this.pointer = undefined; }
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  offsetWidth = 176;
  offsetHeight = 128;
  classList = { remove() {}, toggle() {} };
  constructor(readonly tag = 'div', readonly id = '') {}
  parent?: Element;
  select() {}
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
  append(...children: Element[]) { for (const child of children) child.parent = this; this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
  setAttribute(key: string, value: string) { this.attributes.set(key, value); if (key.startsWith('data-')) this.dataset[key.slice(5)] = value; }
  getAttribute(key: string) { return this.attributes.get(key); }
  getBoundingClientRect() { return { right: 285, top: 150, bottom: 180 }; }
  contains(target: Element): boolean { return this === target || this.children.some(child => child.contains(target)); }
  listeners = new Map<string, () => void>();
  addEventListener(name: string, callback: () => void) { this.listeners.set(name, callback); }
  close() { this.open = false; }
  showModal() { this.open = true; }
  focus() {}
  get scrollHeight(): number { return this.id === 'messages' ? Math.max(480, (this.children[0]?.children.length ?? 0) * 240) : 480; }
  get scrollTop() { return Math.min(this.top, this.scrollHeight - this.clientHeight); }
  set scrollTop(value: number) { this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); }
  querySelectorAll(selector: string): Element[] { const match = (child: Element) => selector.startsWith('.') ? child.className.split(' ').includes(selector.slice(1)) : selector === 'button:not(:disabled)' ? child.tag === 'button' && !child.disabled : selector === 'input[name],select[name]' ? ['input', 'select'].includes(child.tag) && !!child.name : child.tag === selector; return this.children.flatMap(child => [...(match(child) ? [child] : []), ...child.querySelectorAll(selector)]); }
  querySelector(tag: string) { return this.querySelectorAll(tag)[0]; }
  get text(): string { return this.textContent + this.children.map(child => child.text).join(''); }
}

function harness(preferences?: unknown, count = 2, savedStorage?: Map<string, string>, updatedAtMs?: number[], extra: { agentDefaults?: any } = {}) {
  const ids = [...bridgeWebPage.matchAll(/id="([^"]+)"/g)].map(match => match[1]!);
  const elements = new Map(ids.map(id => [id, new Element('div', id)]));
  const node = (id: string) => elements.get(id)!;
  node('app').style.setProperty = ((key: string, value: string) => { node('app').style[key] = value; }) as any;
  node('session-menu').hidden = true; node('session-menu').append(node('session-rename'), node('session-archive'), node('session-copy'), node('session-a2a'), node('session-remove-recent'));
  for (const action of ['stop', 'refresh', 'fork', 'finish', 'config']) { const button = new Element('button'); const img = new Element('img'); img.src = '/assets/run-controls/' + action + '.png'; button.append(img); button.setAttribute('data-control', action); node('session-controls').append(button); }
  const rows = Array.from({ length: count }, (_, i) => String.fromCharCode(97 + i)).map((id, index) => ({ id: id.repeat(64), toolId: index ? 'another' : 'generic', tool: index ? 'Other' : 'Tool', favorite: false, updatedAtMs: updatedAtMs?.[index] ?? count - index,
    project: 'project', cwd: '/project', scope: 'oc_' + id, name: '会话' + index, online: true, canSend: true, canRename: true }));
  const conversation = (index: number, answer = '回答', count = 12) => ({ session: rows[index], turns: Array.from({ length: count }, (_, i) => ({
    id: String(i), input: '问题' + i, answer, status: 'completed', origin: 'native', createdAtMs: 1,
  })) });
  const settings = { elements: [{ kind: 'select', name: 'model', value: 'model-a', options: [{ value: 'model-a', text: 'Model A' }, { value: 'model-b', text: 'Model B' }] }, { kind: 'select', name: 'reasoning_effort', value: 'high', options: [{ value: 'high', text: '高' }, { value: 'medium', text: '中' }] }, { kind: 'button', command: 'config.submit', action: 'inline-save' }, { kind: 'button', command: 'config.models.0', action: 'inline-refresh' }] };
  const requests: { id: string; path: string; data?: any; resolve(value: unknown): void; reject(error: Error): void }[] = [];
  const writes: { path: string; data: any }[] = [];
  class Stream {
    static all: Stream[] = [];
    listeners = new Map<string, (event: { data: string }) => void>();
    closed = false;
    constructor(readonly url: string) { Stream.all.push(this); }
    addEventListener(name: string, listener: (event: { data: string }) => void) { this.listeners.set(name, listener); }
    close() { this.closed = true; }
    emit(name: string, data: unknown) { this.listeners.get(name)?.({ data: JSON.stringify(data) }); }
  }
  const response = (value: unknown) => ({ ok: true, json: async () => value });
  const storage = savedStorage ?? new Map(preferences === undefined ? [] : [['bridge-web-preferences', JSON.stringify(preferences)]]);
  const clipboard = { writeText: vi.fn(async (_text: string) => {}) }, body = new Element('body');
  const fallbackCopy = vi.fn((_command: string) => true);
  const browserWindow = { innerWidth: 1280, innerHeight: 900, addEventListener() {} };
  runInNewContext(bridgeWebPage.match(/<script>([\s\S]*?)<\/script>/)![1]!, {
    document: { getElementById: node, createElement: (tag: string) => new Element(tag), createElementNS: (_ns: string, tag: string) => new Element(tag), body, execCommand: fallbackCopy, addEventListener() {} },
    navigator: { clipboard },
    window: browserWindow, URL,
    fetch: async (path: string, options?: { body?: string }) => {
      if (path === '/api/access') return response({ loginRequired: false });
      if (path === '/api/settings' && !options?.body) return response({ sharedSessionPrefix: false });
      if (path.startsWith('/api/agent-defaults')) { if (options?.body) { const input = JSON.parse(options.body); writes.push({ path, data: input }); return response({ tools: (extra.agentDefaults?.tools ?? []).map((tool: any) => ({ ...tool, value: input.value, effective: input.value })) }); } writes.push({ path, data: undefined }); return response(extra.agentDefaults ?? { tools: [] }); }
      if (path === '/api/sessions' && !options?.body) return response(rows);
      // Deliberately allow a response after abort to check the selection guard.
      return new Promise((resolve, reject) => requests.push({ id: path.split('/').at(-1)!, path, data: options?.body ? JSON.parse(options.body) : undefined, resolve: value => resolve(response(value)), reject }));
    },
    EventSource: Stream, AbortController, crypto: webcrypto, localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
  });
  const ready = () => vi.waitFor(() => expect(requests).toHaveLength(1));
  const choose = (index: number) => { void node('tree').querySelectorAll('button').find(button => button.textContent === rows[index]!.name)!.onclick!(); };
  const menu = (index: number) => node('tree').querySelectorAll('button').find(button => button.getAttribute('aria-label') === rows[index]!.name + '的会话选项')!.onclick!({ stopPropagation() {} });
  const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  const snapshot = (index: number, answer?: string, count?: number) => Stream.all.at(-1)!.emit('snapshot', { sessions: rows, conversation: conversation(index, answer, count) });
  return { node, rows, requests, writes, ready, choose, menu, settle, snapshot, conversation, streams: Stream.all, storage, browserWindow, settings, clipboard, fallbackCopy, body };
}

it('queries A2A config, issues and copies a member credential, and clears the secret on close', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.menu(0); h.node('session-a2a').onclick!();
  expect(h.requests[1]!.path).toBe(`/api/sessions/${h.rows[0]!.id}/a2a`);
  const config = { configured: true, listenerEnabled: true, enabled: false, alias: '', baseUrl: 'http://10.88.1.2:36999/Test/agents/session-test', agentCard: 'http://10.88.1.2:36999/Test/agents/session-test/agent-card.json', keys: [] };
  h.requests[1]!.resolve(config); await h.settle();
  expect(h.node('a2a-dialog').open).toBe(true); expect(h.node('a2a-create').disabled).toBe(false);
  expect(JSON.parse(h.node('a2a-config').value).headers).toEqual({ 'A2A-Version': '1.0' });
  h.node('a2a-alias').value = 'map'; h.node('a2a-name').value = 'my-agent';
  const creating = h.node('a2a-form').onsubmit!({ preventDefault() {} });
  expect(h.requests[2]!.data).toEqual({ alias: 'map', name: 'my-agent' });
  expect(h.node('a2a-close').disabled).toBe(true);
  h.node('a2a-dialog').oncancel!({ preventDefault() {} }); expect(h.node('a2a-dialog').open).toBe(true);
  h.requests[2]!.resolve({ ...config, enabled: true, alias: 'map', credential: { token: 'a2a_private-token', role: 'member' }, keys: [{ name: 'my-agent', role: 'member', active: true }] }); await creating;
  expect(h.node('a2a-state').textContent).toContain('请复制');
  await h.node('a2a-copy').onclick!();
  expect(JSON.parse(h.clipboard.writeText.mock.calls[0]![0]).headers.Authorization).toBe('Bearer a2a_private-token');
  expect([...h.storage.values()].join('')).not.toContain('a2a_private-token');
  h.node('a2a-close').onclick!(); expect(h.node('a2a-config').value).toBe(''); expect(h.node('a2a-dialog').open).toBe(false);
});

it('does not expose a late A2A secret after authentication is revoked', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.menu(0); h.node('session-a2a').onclick!();
  const config = { configured: true, listenerEnabled: true, enabled: true, baseUrl: 'http://10.88.1.2/agent', agentCard: 'http://10.88.1.2/agent/agent-card.json', keys: [] };
  h.requests[1]!.resolve(config); await h.settle(); h.node('a2a-name').value = 'caller';
  const creating = h.node('a2a-form').onsubmit!({ preventDefault() {} });
  h.streams.at(-1)!.emit('auth', {});
  h.requests[2]!.resolve({ ...config, credential: { token: 'must-stay-hidden' } }); await creating;
  expect(h.node('a2a-dialog').open).toBe(false); expect(h.node('a2a-config').value).toBe('');
});

it('keeps the composer enabled at mobile width for a locally writable session',async()=>{
  const h=harness();h.browserWindow.innerWidth=375;await h.ready();
  h.requests[0]!.resolve(h.conversation(0));await h.settle();
  expect(h.node('composer').hidden).toBe(false);expect(h.node('input').disabled).toBe(false);expect(h.node('send').disabled).toBe(false);
});

it('shows diagrams using local image URLs with zoom, downloads, source and failure fallback', async () => {
  const h = harness(); await h.ready();
  const source = 'flowchart TD\nA[开始]-->B[完成]', sections = [{ nodes: new WebMarkdown().parse('```mermaid\n' + source + '\n```') }];
  const c = h.conversation(0, '', 1);
  h.requests[0]!.resolve({ ...c, turns: [{ ...c.turns[0], answerSections: sections }] }); await h.settle();
  const box = h.node('messages').querySelector('.diagram')!, image = box.querySelector('img')!;
  expect(image.src).toMatch(/^\/api\/diagrams\/[a-f0-9]{64}\.svg$/);
  expect(box.querySelector('code')?.textContent).toBe(source);
  expect(box.querySelectorAll('a').map(a => a.getAttribute('href'))).toEqual([image.src + '?download=1', image.src.replace(/svg$/, 'png') + '?download=1']);
  box.querySelector('button')!.onclick!();
  const dialog = h.body.querySelector('dialog')!;
  expect(dialog.open).toBe(true); expect(dialog.querySelector('img')?.src).toBe(image.src);
  dialog.querySelectorAll('button').at(-1)!.onclick!(); expect(dialog.open).toBe(false);
  image.onerror!(); expect(image.hidden).toBe(true); expect(box.querySelector('details')?.open).toBe(true);
  expect(box.text).toContain('图表暂无法显示');
});

it.each([true, false])('opens the most recently updated session on entry when recent visibility is %s and preserves later selections', async showRecent => {
  const h = harness({ showRecent }, 3, undefined, [10, 30, 20]); await h.ready();
  expect(h.requests[0]!.path).toBe('/api/sessions/' + h.rows[1]!.id);
  expect(h.node('title').textContent).toBe(h.rows[1]!.name);
  if (showRecent) expect(h.node('tree').children[1]!.querySelector('.session')?.textContent).toBe(h.rows[1]!.name);
  h.requests[0]!.resolve(h.conversation(1)); await h.settle();
  h.choose(0); h.requests[1]!.resolve(h.conversation(0)); await h.settle();
  h.rows[2]!.updatedAtMs = 40;
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows });
  expect(h.node('title').textContent).toBe(h.rows[0]!.name); expect(h.requests).toHaveLength(2);
});

it('reuses cached content without another history request and restores each session scroll position', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  const box = h.node('messages'), content = box.children[0];
  expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
  box.scrollTop = 310;
  h.choose(1); h.requests[1]!.resolve(h.conversation(1)); await h.settle();
  h.choose(0);
  expect(h.requests).toHaveLength(2);
  expect(box.children[0]).toBe(content);
  expect(box.scrollTop).toBe(310);
  expect(box.text).not.toContain('正在读取会话');
  const connections = h.streams.length; h.choose(0); expect(h.streams).toHaveLength(connections);
});

it('keeps the stop label on completion and restores its active state when new input or running work appears', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  const stop = h.node('session-controls').querySelectorAll('button')[0]!;
  expect(stop.textContent).toBe(''); expect(stop.dataset.completed).toBe('true'); expect(stop.disabled).toBe(true);
  expect(stop.querySelector('img')!.src).toBe('/assets/run-controls/stop-completed.png');
  const requests = h.requests.length; stop.onclick!(); expect(h.requests).toHaveLength(requests);
  for (const status of ['running', 'interrupted', 'error', 'waiting_input', 'queued', 'unknown']) {
    const c = h.conversation(0, '回答', 1); c.turns[0]!.status = status;
    h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: c });
    expect(stop.textContent).toBe(''); expect(stop.dataset.completed).toBe('false'); expect(stop.disabled).toBe(false);
    expect(stop.querySelector('img')!.src).toBe('/assets/run-controls/stop.png');
  }
  h.snapshot(0, '完成', 1); expect(stop.disabled).toBe(true);
  h.node('input').value = '新消息';
  const sending = h.node('composer').onsubmit!({ preventDefault() {} });
  expect(stop.textContent).toBe(''); expect(stop.disabled).toBe(false);
  h.requests.at(-1)!.resolve({ status: 'queued' }); await sending;
  expect(stop.textContent).toBe(''); expect(stop.disabled).toBe(false);
});

it('renders each shared sender name beside its original message as text', async () => {
  const h = harness(); await h.ready();
  const conversation = h.conversation(0, '共享回复', 1);
  Object.assign(conversation.turns[0]!, { input: '问题一\n\n问题二', origin: 'bridge', inputMessages: [
    { senderName: 'Nick Yang', text: '问题一' }, { senderName: '<img src=x onerror=alert(1)>', text: '问题二' },
  ] });
  h.requests[0]!.resolve(conversation); await h.settle();
  expect(h.node('messages').text).toContain('来自辅助群');
  expect(h.node('messages').querySelectorAll('.user').map(el => el.textContent)).toEqual(['Nick Yang：\n问题一', '<img src=x onerror=alert(1)>：\n问题二']);
  expect(h.node('messages').querySelectorAll('img')).toHaveLength(0);
  expect(h.node('messages').text).toContain('共享回复');
});

it('keeps the reading position on live updates and follows new replies only when already near the bottom', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  const box = h.node('messages'); box.scrollTop = 400;
  h.snapshot(0, '新回答', 13); expect(box.scrollTop).toBe(400);
  box.scrollTop = box.scrollHeight;
  h.snapshot(0, '后续回答', 14); expect(box.scrollTop).toBe(box.scrollHeight - box.clientHeight);
  expect(bridgeWebPage).not.toContain('scroll-behavior:smooth');
});

it('ignores late HTTP and closed-stream responses after switching sessions', async () => {
  const h = harness(); await h.ready(); const oldStream = h.streams[0]!;
  h.choose(1); h.requests[1]!.resolve(h.conversation(1, '当前回答')); await h.settle();
  const box = h.node('messages'); box.scrollTop = 100;
  h.requests[0]!.resolve(h.conversation(0, '过期回答')); await h.settle();
  oldStream.emit('snapshot', { sessions: h.rows, conversation: h.conversation(0, '过期推送') });
  expect(box.text).toContain('当前回答'); expect(box.text).not.toContain('过期'); expect(box.scrollTop).toBe(100);
});

it('does not overwrite a newer live snapshot with the initial HTTP response', async () => {
  const h = harness(); await h.ready(); h.snapshot(0, '实时新回答');
  h.node('messages').scrollTop = 250;
  h.requests[0]!.resolve(h.conversation(0, '旧历史')); await h.settle();
  expect(h.node('messages').text).toContain('实时新回答');
  expect(h.node('messages').text).not.toContain('旧历史'); expect(h.node('messages').scrollTop).toBe(250);
});

it('removes cached history for revoked bindings and clears visible content on authentication changes', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.streams.at(-1)!.emit('snapshot', { sessions: [h.rows[1]], conversation: h.conversation(0, '撤销后的回答') });
  expect(h.node('messages').text).toBe(''); expect(h.node('composer').hidden).toBe(true);
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows }); h.choose(0);
  expect(h.requests).toHaveLength(2); h.requests[1]!.resolve(h.conversation(0)); await h.settle();
  h.menu(1); h.node('session-rename').onclick!();
  expect(h.node('rename-dialog').open).toBe(true);
  h.streams.at(-1)!.emit('auth', {});
  expect(h.node('messages').text).toBe(''); expect(h.node('composer').hidden).toBe(true);
  expect(h.node('rename-dialog').open).toBe(false); expect(h.node('session-menu').hidden).toBe(true);
});


it('renames the sidebar menu target without loading or editing the displayed conversation', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.menu(1); expect(h.node('session-menu').hidden).toBe(false); expect(h.requests).toHaveLength(1);
  h.node('session-rename').onclick!(); expect(h.node('new-name').value).toBe(h.rows[1]!.name);
  h.node('new-name').value = '修改的第二个会话';
  const saving = h.node('rename-form').onsubmit!({ preventDefault() {} });
  expect(h.requests[1]).toMatchObject({ path: '/api/sessions/' + h.rows[1]!.id + '/rename', data: { name: '修改的第二个会话' } });
  h.requests[1]!.resolve({ name: '修改的第二个会话' }); await saving;
  expect(h.rows[0]!.name).toBe('会话0'); expect(h.rows[1]!.name).toBe('修改的第二个会话');
  expect(h.node('title').textContent).toBe('会话0'); expect(h.node('rename-dialog').open).toBe(false);
});

it.each(['session-archive', 'session-copy'])('keeps %s confirmation callbacks tied to an unselected sidebar target', async button => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.menu(1); h.node(button).onclick!();
  expect(h.requests[1]).toMatchObject({ path: '/api/sessions/' + h.rows[1]!.id + '/control', data: { action: button === 'session-archive' ? 'finish' : 'fork' } });
  h.requests[1]!.resolve({ elements: [{ kind: 'button', text: '确认', action: 'signed-target-choice', danger: true }] }); await h.settle();
  expect(h.node('controls-title').textContent).toContain('会话1'); expect(h.node('title').textContent).toBe('会话0');
  h.node('controls-body').querySelector('button')!.onclick!();
  expect(h.requests[2]).toMatchObject({ path: '/api/sessions/' + h.rows[1]!.id + '/control', data: { action: 'signed-target-choice' } });
  const copy = { ...h.rows[1]!, id: 'c'.repeat(64), scope: 'oc_copy', name: '新复制会话', updatedAtMs: Date.now() };
  h.requests[2]!.resolve({ elements: [{ kind: 'text', text: '完成' }], sessions: [...h.rows, copy] }); await h.settle();
  expect(h.node('tree').text).toContain('新复制会话');
  const recent = h.node('tree').children.find(e => e.querySelector('summary')?.text.includes('最近更新'))!;
  expect(recent.querySelectorAll('button')[0]!.text).toContain('新复制会话');
});

it('shows the default copy name with its label and submits edits for the sidebar target', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.menu(1); h.node('session-copy').onclick!();
  h.requests[1]!.resolve({ elements: [
    { kind: 'input', name: 'new_session_name', label: '新会话名字', value: '会话1-2' },
    { kind: 'button', text: '复制', action: 'signed-copy-choice' },
  ] }); await h.settle();
  const input = h.node('controls-body').querySelector('input')!;
  expect(input.value).toBe('会话1-2'); expect(input.getAttribute('aria-label')).toBe('新会话名字');
  expect(h.node('controls-body').querySelector('label')?.text).toBe('新会话名字');
  input.value = '自定义名字'; h.node('controls-body').querySelector('button')!.onclick!();
  expect(h.requests[2]).toMatchObject({ path: '/api/sessions/' + h.rows[1]!.id + '/control', data: { action: 'signed-copy-choice', values: { new_session_name: '自定义名字' } } });
  h.requests[2]!.resolve({ elements: [{ kind: 'text', text: '完成' }] }); await h.settle();
});

it('drops late menu results after a session switch and re-enables other session menus after archival', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.menu(1); h.node('session-archive').onclick!(); h.choose(1);
  h.requests[2]!.resolve(h.conversation(1)); await h.settle();
  h.requests[1]!.resolve({ elements: [{ kind: 'button', text: '过期确认', action: 'old-choice' }] }); await h.settle();
  expect(h.node('controls-dialog').open).toBe(false); expect(h.node('controls-body').text).not.toContain('过期确认');
  h.menu(1); h.node('session-archive').onclick!();
  h.streams.at(-1)!.emit('snapshot', { sessions: [h.rows[0]], conversation: h.conversation(1) });
  h.requests[3]!.resolve({ elements: [{ kind: 'text', text: '已归档' }] }); await h.settle();
  expect(h.node('tree').querySelectorAll('.session-more').every(button => !button.disabled)).toBe(true);
});

it('renders tool icons and flat favorites across tools with project labels, without loading conversation history', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  const root = h.node('tree'), favorite = (name: string) => root.querySelectorAll('.session-favorite').find(b => b.getAttribute('aria-label') === name + '的收藏')!;
  expect(root.children[0]!.querySelector('summary')!.text).toBe('收藏0');
  expect(root.querySelectorAll('.tool-icon').map(e => e.getAttribute('aria-label'))).toEqual(['Tool', 'Other', 'Tool', 'Other']);
  favorite(h.rows[1]!.name).onclick!({ stopPropagation() {} });
  expect(h.requests[1]).toMatchObject({ path: '/api/sessions/' + h.rows[1]!.id + '/favorite', data: { favorite: true } });
  expect(favorite(h.rows[1]!.name).disabled).toBe(true);
  h.requests[1]!.resolve({ favorite: true }); await h.settle();
  favorite(h.rows[0]!.name).onclick!({ stopPropagation() {} }); h.requests[2]!.resolve({ favorite: true }); await h.settle();
  const saved = root.children[0]!;
  expect(saved.querySelector('summary')!.text).toBe('收藏2');
  expect(saved.querySelectorAll('details')).toHaveLength(0);
  expect(saved.querySelectorAll('.session-project').map(e => e.text)).toEqual(['project', 'project']);
  expect(saved.querySelectorAll('.session')).toHaveLength(2);
  expect(root.querySelectorAll('.session-favorite').every(b => b.getAttribute('aria-pressed') === 'true' && b.className.includes('favorited') && b.querySelector('svg'))).toBe(true);
  expect(h.node('title').textContent).toBe(h.rows[0]!.name); expect(h.requests).toHaveLength(3);
  favorite(h.rows[1]!.name).onclick!({ stopPropagation() {} }); h.requests[3]!.resolve({ favorite: false }); await h.settle();
  expect(root.children[0]!.querySelectorAll('.session')).toHaveLength(1);
  expect(favorite(h.rows[1]!.name).getAttribute('aria-pressed')).toBe('false');
});

it('limits recent updates before search, shows flat sessions with project labels, and follows SSE timestamps without reading history', async () => {
  const h = harness(undefined, 12, undefined, Array.from({ length: 12 }, (_, i) => i + 1)); await h.ready();
  const recent = () => h.node('tree').children[1]!;
  expect(recent().querySelector('summary')!.text).toBe('最近更新9');
  expect(recent().querySelectorAll('details')).toHaveLength(0);
  expect(recent().querySelectorAll('.session-project').map(e => e.text)).toEqual(Array(9).fill('project'));
  expect(recent().querySelectorAll('.session').map(e => e.textContent)).toEqual(Array.from({ length: 9 }, (_, i) => '会话' + (11 - i)));
  h.rows[0]!.updatedAtMs = 20;
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows });
  expect(recent().querySelectorAll('.session')[0]!.textContent).toBe('会话0');
  h.node('search').value = '会话1'; (h.node('search') as any).oninput();
  expect(recent().querySelectorAll('.session').map(e => e.textContent)).toEqual(['会话11', '会话10']);
  expect(h.requests).toHaveLength(1);
});

it('persists recent visibility and count, validates settings, and cancels unsaved changes', async () => {
  const h = harness(undefined, 12); await h.ready();
  h.node('settings').onclick!();
  expect(h.node('show-recent').checked).toBe(true); expect(h.node('recent-count').value).toBe('9');
  h.node('recent-count').value = '0'; await h.node('settings-form').onsubmit!({ preventDefault() {} });
  expect(h.node('settings-dialog').open).toBe(true); expect(h.storage.has('bridge-web-preferences')).toBe(false);
  h.node('recent-count').value = '3'; await h.node('settings-form').onsubmit!({ preventDefault() {} });
  expect(h.node('tree').children[1]!.querySelector('summary')!.text).toBe('最近更新3');
  expect(h.node('settings-dialog').open).toBe(false);
  h.node('settings').onclick!(); h.node('show-recent').checked = false; (h.node('show-recent') as any).onchange();
  expect(h.node('recent-count').disabled).toBe(true);
  await h.node('settings-form').onsubmit!({ preventDefault() {} });
  expect(h.node('tree').children.some(e => e.querySelector('summary')!.text.startsWith('最近更新'))).toBe(false);
  const saved = JSON.parse(h.storage.get('bridge-web-preferences')!);
  const restored = harness(saved); await restored.ready();
  restored.node('settings').onclick!(); expect(restored.node('show-recent').checked).toBe(false); expect(restored.node('recent-count').value).toBe('3');
  restored.node('show-recent').checked = true; restored.node('cancel-settings').onclick!();
  expect(restored.node('tree').children.some(e => e.querySelector('summary')!.text.startsWith('最近更新'))).toBe(false);
  expect(h.requests).toHaveLength(1);
});

it('clamps and persists mouse and keyboard sidebar resizing, restores cancellation, and ignores mobile dragging', async () => {
  const h = harness(); await h.ready(); const handle = h.node('sidebar-resizer') as any;
  const down = (clientX = 325) => handle.onpointerdown({ button: 0, clientX, pointerId: 1, preventDefault() {} });
  const move = (clientX: number) => handle.onpointermove({ clientX, pointerId: 1 });
  expect(h.node('app').style['--sidebar-width']).toBe('325px');
  down(); move(410); expect(h.node('app').style['--sidebar-width']).toBe('410px');
  handle.onpointerup({ pointerId: 1 });
  expect(JSON.parse(h.storage.get('bridge-web-preferences')!).sidebarWidth).toBe(410);
  down(410); move(900); expect(handle.getAttribute('aria-valuenow')).toBe('520'); handle.onpointercancel({ pointerId: 1 });
  expect(h.node('app').style['--sidebar-width']).toBe('410px');
  handle.onkeydown({ key: 'Home', preventDefault() {} }); expect(h.node('app').style['--sidebar-width']).toBe('240px');
  handle.ondblclick(); expect(h.node('app').style['--sidebar-width']).toBe('325px');
  const restored = harness({ ...JSON.parse(h.storage.get('bridge-web-preferences')!), sidebarWidth: 410 }); await restored.ready();
  expect(restored.node('app').style['--sidebar-width']).toBe('410px');
  h.browserWindow.innerWidth = 500; down(); move(1000); expect(h.node('app').style['--sidebar-width']).toBe('325px');
});

it('updates thought and tool count summaries through SSE as plain non-expandable text', async () => {
  const h = harness(); await h.ready();
  const view = h.conversation(0, 'public answer', 1);
  const snapshot = { ...view, turns: [{ ...view.turns[0]!, progress: ['🧠 思考中', '🧰 2 个工具调用（进行中）'] }] };
  h.requests[0]!.resolve(snapshot); await h.settle();
  const summary = () => h.node('messages').querySelector('.progress')!;
  expect(summary().text).toBe('🧠 思考中🧰 2 个工具调用（进行中）');
  expect(summary().children.every(e => e.tag === 'span' && !e.onclick)).toBe(true);
  expect(summary().querySelectorAll('button')).toHaveLength(0); expect(summary().querySelectorAll('details')).toHaveLength(0);
  snapshot.turns[0]!.progress = ['🧠 思考完成', '🧰 2 个工具调用（已完成）'];
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: snapshot });
  expect(summary().text).toBe('🧠 思考完成🧰 2 个工具调用（已完成）');
  expect(h.requests).toHaveLength(1);
});

it('shows a sending bubble and clears the composer before HTTP completes, then replaces it by the confirmed turn', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.node('messages').scrollTop = 200; h.node('input').value = '立即显示的消息';
  const submit = h.node('composer').onsubmit!({ preventDefault() {} });
  expect(h.node('input').value).toBe(''); expect(h.node('send').disabled).toBe(true);
  expect(h.node('messages').querySelectorAll('.user').filter(e => e.text === '立即显示的消息')).toHaveLength(1);
  expect(h.node('messages').querySelector('.sending')!.text).toBe('发送中…');
  expect(h.node('messages').scrollTop).toBe(200);
  const requestId = h.requests[1]!.data.requestId;
  h.requests[1]!.resolve({ requestId, status: 'submitted', queuedMessages: [] }); await submit;
  expect(h.node('queued-messages').hidden).toBe(true);
  expect(h.node('messages').querySelector('.submitted')!.text).toContain('已提交');
  expect(h.node('messages').querySelectorAll('.queued')).toHaveLength(0);
  expect(h.node('messages').text).toContain('立即显示的消息');
  expect(h.node('send').disabled).toBe(false); expect(h.node('send').textContent).toBe('发送');
  const view = h.conversation(0);
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { ...view, turns: [...view.turns, {
    id: 'job:server', input: '立即显示的消息', answer: '实时回答', requestIds: [requestId], status: 'running', origin: 'bridge', createdAtMs: Date.now(),
  }] } });
  expect(h.node('messages').querySelectorAll('.user').filter(e => e.text === '立即显示的消息')).toHaveLength(1);
  expect(h.node('messages').text).toContain('实时回答'); expect(h.node('messages').querySelectorAll('.queued')).toHaveLength(0);
});

it('deduplicates by request identity for identical inputs and when a batch confirms multiple optimistic messages', async () => {
  const h = harness(); await h.ready(); const history = h.conversation(0, '', 1); history.turns[0]!.input = 'same';
  h.requests[0]!.resolve(history); await h.settle();
  h.node('input').value = 'same'; const first = h.node('composer').onsubmit!({ preventDefault() {} });
  expect(h.node('messages').querySelectorAll('.user').filter(e => e.text === 'same')).toHaveLength(2);
  const firstId = h.requests[1]!.data.requestId; h.requests[1]!.resolve({ status: 'submitted' }); await first;
  h.node('input').value = 'same'; const second = h.node('composer').onsubmit!({ preventDefault() {} });
  const secondId = h.requests[2]!.data.requestId;
  expect(firstId).not.toBe(secondId); expect(h.node('messages').querySelectorAll('.user')).toHaveLength(2);
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { ...history, turns: [...history.turns, {
    id: 'job:batch', input: 'same\n\nsame', answer: '', requestIds: [firstId, secondId], status: 'running', origin: 'bridge', createdAtMs: Date.now(),
  }] } });
  h.requests[2]!.resolve({ status: 'queued' }); await second;
  expect(h.node('messages').querySelectorAll('.user').map(e => e.text)).toEqual(['same', 'same\n\nsame']);
  expect(h.node('messages').querySelectorAll('.sending')).toHaveLength(0);
  expect(h.node('messages').querySelectorAll('.queued')).toHaveLength(0);
});

it('keeps a failed send across reload and reuses its request ID and bubble on retry', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0, '', 0)); await h.settle();
  h.node('input').value = '重试消息'; const submit = h.node('composer').onsubmit!({ preventDefault() {} });
  const data = h.requests[1]!.data;
  h.requests[1]!.reject(new Error('network unavailable')); await submit;
  expect(h.node('messages').querySelector('.send_unknown')!.text).toContain('发送未确认');
  expect(h.node('send').textContent).toBe('发送');
  const restored = harness(undefined, 2, h.storage); await restored.ready();
  restored.requests[0]!.resolve(restored.conversation(0, '', 0)); await restored.settle();
  expect(restored.node('messages').text).toContain('重试消息');
  const retryButton=restored.node('messages').querySelector('.failed-actions')!.querySelectorAll('button')[0]!;
  expect(retryButton.textContent).toBe('重发');expect(retryButton.disabled).toBe(false);
  const retry = retryButton.onclick!();
  expect(restored.requests[1]!.data).toEqual(data);
  expect(restored.node('messages').querySelectorAll('.user')).toHaveLength(1);
  restored.requests[1]!.resolve({ status: 'queued' }); await retry;
  expect(restored.node('messages').querySelectorAll('.user')).toHaveLength(0);
  expect(restored.storage.has('bridge-web-draft:' + restored.rows[0]!.id)).toBe(false);
});

it('keeps multiple failed sends independently, allows new input, and deletes only the chosen local record',async()=>{
  const h=harness();await h.ready();h.requests[0]!.resolve(h.conversation(0,'',0));await h.settle();
  h.node('input').value='失败一';const first=h.node('composer').onsubmit!({preventDefault(){}});
  const firstId=h.requests[1]!.data.requestId;h.requests[1]!.reject(Error('offline'));await first;
  expect((h.node('input') as any).readOnly).toBe(false);expect(h.node('send').disabled).toBe(false);
  h.node('input').value='失败二';const second=h.node('composer').onsubmit!({preventDefault(){}});
  const secondId=h.requests[2]!.data.requestId;expect(secondId).not.toBe(firstId);expect(h.requests[2]!.data.text).toBe('失败二');
  h.requests[2]!.reject(Error('offline'));await second;
  const key='bridge-web-draft:'+h.rows[0]!.id;
  expect(JSON.parse(h.storage.get(key)!).map((r:any)=>r.requestId)).toEqual([firstId,secondId]);
  h.node('input').value='未发送的草稿';h.node('input').oninput!();
  const actions=h.node('messages').querySelectorAll('.failed-actions');expect(actions).toHaveLength(2);
  await actions[0]!.querySelectorAll('button')[1]!.onclick!();
  expect(h.node('messages').text).not.toContain('失败一');expect(h.node('messages').text).toContain('失败二');
  expect(h.node('input').value).toBe('未发送的草稿');expect(h.requests).toHaveLength(3);
  expect(JSON.parse(h.storage.get(key)!).map((r:any)=>r.requestId)).toEqual([secondId]);
  const restored=harness(undefined,2,h.storage);await restored.ready();restored.requests[0]!.resolve(restored.conversation(0,'',0));await restored.settle();
  expect(restored.node('messages').text).not.toContain('失败一');expect(restored.node('messages').text).toContain('失败二');
  expect(restored.node('input').value).toBe('未发送的草稿');
  const retry=restored.node('messages').querySelector('.failed-actions')!.querySelectorAll('button')[0]!.onclick!();
  expect(restored.requests[1]!.data).toEqual({requestId:secondId,text:'失败二'});
  restored.requests[1]!.resolve({status:'submitted'});await retry;
  expect(restored.node('input').value).toBe('未发送的草稿');expect(restored.storage.has(key)).toBe(false);
});

it('restores legacy single pending requests in the queue with usable retry and delete buttons',async()=>{
  const h=harness();const id=h.rows[0]!.id;
  h.storage.set('bridge-web-draft:'+id,JSON.stringify({requestId:'legacy-request-12345',text:'旧版未确认消息',placement:'queue'}));
  await h.settle();expect(h.node('notice').textContent).toBe('');await h.ready();h.requests[0]!.resolve(h.conversation(0,'',0));await h.settle();
  const actions=h.node('queued-messages').querySelector('.failed-actions')!;expect(actions).toBeDefined();
  expect(actions.querySelectorAll('button').map(b=>[b.textContent,b.disabled])).toEqual([['重发',false],['删除',false]]);
  await actions.querySelectorAll('button')[1]!.onclick!();expect(h.node('queued-messages').hidden).toBe(true);
  expect(h.storage.has('bridge-web-draft:'+id)).toBe(false);expect(h.requests).toHaveLength(1);
});

it('accepts SSE confirmation before a lost HTTP acknowledgement without reverting a real turn to a failed bubble', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0, '', 0)); await h.settle();
  h.node('input').value = '已确认消息'; const submit = h.node('composer').onsubmit!({ preventDefault() {} });
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { session: h.rows[0], turns: [{
    id: 'receipt:known', input: '已确认消息', answer: '', requestIds: [h.requests[1]!.data.requestId], status: 'queued', origin: 'bridge', createdAtMs: Date.now(),
  }] } });
  h.requests[1]!.reject(new Error('lost acknowledgement')); await submit;
  expect(h.node('messages').querySelectorAll('.user')).toHaveLength(0);
  expect(h.node('messages').querySelectorAll('.send_unknown')).toHaveLength(0);
  expect(h.node('message-error').textContent).toBe(''); expect(h.node('send').textContent).toBe('发送');
});

it('retains an optimistic message when the initial history arrives later', async () => {
  const h = harness(); await h.ready();
  h.node('input').value = '历史加载中的新消息'; const submit = h.node('composer').onsubmit!({ preventDefault() {} });
  expect(h.node('messages').text).toContain('历史加载中的新消息');
  h.requests[0]!.resolve(h.conversation(0, '原有历史', 1)); await h.settle();
  expect(h.node('messages').text).toContain('原有历史');
  expect(h.node('messages').text).toContain('历史加载中的新消息');
  h.requests[1]!.resolve({ status: 'queued' }); await submit;
});

it('isolates late send results on session switches and clears optimistic content on binding revocation and auth changes', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0, '', 0)); await h.settle();
  h.node('input').value = '第一会话的消息'; const submit = h.node('composer').onsubmit!({ preventDefault() {} });
  h.choose(1); h.requests[2]!.resolve(h.conversation(1, '', 0)); await h.settle();
  h.node('input').value = '第二会话的草稿'; h.requests[1]!.reject(new Error('late failure')); await submit;
  expect(h.node('messages').text).not.toContain('第一会话的消息'); expect(h.node('input').value).toBe('第二会话的草稿');
  expect(h.node('message-error').textContent).toBe('');
  h.choose(0); expect(h.node('messages').text).toContain('第一会话的消息');
  const retry = h.node('messages').querySelector('.failed-actions')!.querySelectorAll('button')[0]!.onclick!();
  h.streams.at(-1)!.emit('snapshot', { sessions: [h.rows[1]], conversation: h.conversation(0, '', 0) });
  h.requests[3]!.resolve({ status: 'queued' }); await retry;
  expect(h.node('messages').text).toBe(''); expect(h.node('composer').hidden).toBe(true);
  h.streams.at(-1)!.emit('auth', {}); expect(h.node('messages').text).toBe('');
});


it('renders rich Markdown and separates answer messages without losing streaming or cache updates', async () => {
  const h = harness(); await h.ready();
  const md = new WebMarkdown(), c = h.conversation(0, '', 1);
  const sections = (final: string) => [{ nodes: md.parse('正在检查。') }, { nodes: md.parse(final) }];
  const final = '## 结果\n\n| 工具 | 状态 |\n| -- | -- |\n| **Worker** | `正常` |\n\n[文档](https://example.com)\n\n3. 已修复\n4. 已验证\n\n<script>alert(1)</script>';
  Object.assign(c.turns[0]!, { answer: '正在检查。\n\n' + final, answerSections: sections('**进行中') });
  h.requests[0]!.resolve(c); await h.settle();
  expect(h.node('messages').querySelectorAll('.answer-section')).toHaveLength(2);
  Object.assign(c.turns[0]!, { answerSections: sections(final) });
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: c });
  const box = h.node('messages'), content = box.children[0];
  expect(box.querySelectorAll('h2').map(n => n.text)).toEqual(['结果']);
  expect(box.querySelectorAll('td').map(n => n.text)).toEqual(['Worker', '正常']);
  expect(box.querySelector('.table-scroll')?.getAttribute('tabindex')).toBe('0');
  expect(box.querySelector('ol')?.getAttribute('start')).toBe('3');
  const link = box.querySelector('a')!;
  expect(link.getAttribute('href')).toBe('https://example.com');
  expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  expect(box.querySelectorAll('script')).toHaveLength(0); expect(box.text).toContain('<script>alert(1)</script>');
  expect(box.querySelectorAll('.answer-section').map(n => n.text.startsWith('正在检查。'))).toEqual([true, false]);
  h.choose(1); h.requests[1]!.resolve(h.conversation(1)); await h.settle(); h.choose(0);
  expect(box.children[0]).toBe(content); expect(h.requests).toHaveLength(2);
});

it('shows the live queue above the composer and deletes one message without adding a chat message', async () => {
  const h = harness(); await h.ready();
  const items = [{ id: '1'.repeat(48), text: 'first long message '.repeat(80) }, { id: '2'.repeat(48), text: 'second queued message' }];
  const view = h.conversation(0);
  h.requests[0]!.resolve({ ...view, turns: [...view.turns, { id: 'receipt:pending', input: items[0]!.text, answer: '', status: 'queued', createdAtMs: Date.now() }], queuedMessages: items }); await h.settle();
  expect(h.node('messages').text).not.toContain('first long');
  const queue = h.node('queued-messages'); expect(queue.hidden).toBe(false);
  expect(queue.children[0]!.text).toBe('排队消息（2）');
  const button = queue.children[1]!.querySelectorAll('button').find(b => b.text === '删除')!;
  const clicked = button.onclick!(); await h.settle();
  expect(button.disabled).toBe(true);
  expect(h.requests[1]!.path).toBe('/api/sessions/' + h.rows[0]!.id + '/queue');
  expect(h.requests[1]!.data).toEqual({ id: items[0]!.id });
  h.requests[1]!.resolve({ removed: true, queuedMessages: [items[1]] }); await clicked;
  expect(queue.children[0]!.text).toBe('排队消息（1）'); expect(queue.text).not.toContain('first long');
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { ...h.conversation(0), queuedMessages: [] } });
  expect(queue.hidden).toBe(true);
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { ...view, turns: [...view.turns, { id: 'receipt:pending', input: items[0]!.text, answer: '', status: 'cancelled', createdAtMs: Date.now() }, { id: 'job:next', input: items[1]!.text, answer: '', status: 'running', createdAtMs: Date.now() }], queuedMessages: [] } });
  expect(h.node('messages').text).not.toContain('first long');
  expect(h.node('messages').querySelectorAll('.user').filter(e => e.text === items[1]!.text)).toHaveLength(1);
});

it('keeps unsent drafts isolated across session switches and browser reloads', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.node('input').value = '第一份草稿'; (h.node('input') as any).oninput();
  h.choose(1); h.requests[1]!.resolve(h.conversation(1)); await h.settle();
  expect(h.node('input').value).toBe(''); h.node('input').value = '第二份草稿';
  h.choose(0); expect(h.node('input').value).toBe('第一份草稿');
  h.choose(1); expect(h.node('input').value).toBe('第二份草稿');
  const restored = harness(undefined, 2, h.storage); await restored.ready();
  expect(restored.node('input').value).toBe('第二份草稿');
  restored.node('input').value = ''; (restored.node('input') as any).oninput();
  restored.choose(0); restored.choose(1); expect(restored.node('input').value).toBe('');
});

it('only offers immediate execution on the queue item with a worker steering token', async () => {
  const h = harness(); await h.ready();
  const a = { id: 'a'.repeat(48), steerId: 'b'.repeat(48), text: '追加本条' };
  const b = { id: 'c'.repeat(48), text: '继续排队' };
  const view = h.conversation(0);
  h.requests[0]!.resolve({ ...view, queuedMessages: [{ id: a.id, text: a.text, submitting: true }, b] }); await h.settle();
  const queue = h.node('queued-messages');
  expect(queue.children[1]!.text).toContain('提交中');
  const actions = () => queue.children[1]!.querySelectorAll('button').map(button => [button.text, button.disabled]);
  expect(actions()).toEqual([['复制', false], ['立即执行', true], ['删除', false]]);
  expect(queue.children[2]!.querySelectorAll('button').map(button => button.text)).toEqual(['复制', '删除']);
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { ...view,
    queuedMessages: [{ id: a.id, text: a.text, submitting: true, removeDisabled: true }, b] } });
  expect(actions()).toEqual([['复制', false], ['立即执行', true], ['删除', true]]);
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { ...view, queuedMessages: [a, b] } });
  expect(actions()).toEqual([['复制', false], ['立即执行', false], ['删除', false]]);
  const buttons = queue.querySelectorAll('button').filter(button => button.text === '立即执行');
  expect(buttons).toHaveLength(1);
  const click = buttons[0]!.onclick!(); await h.settle();
  expect(h.requests[1]!.data).toEqual({ action: 'steer', id: a.steerId });
  h.requests[1]!.resolve({ steered: true, queuedMessages: [b] }); await click;
  expect(queue.text).not.toContain(a.text);
  expect(queue.text).toContain(b.text);
});

it('creates in the selected project and opens model settings through the common controls', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  const add = h.node('tree').querySelector('.project-new')!;
  add.onclick!({ preventDefault() {}, stopPropagation() {} } as any);
  expect(h.node('create-dialog').open).toBe(true); expect(h.node('create-target').text).toContain('/project');
  h.node('create-name').value = 'AA-new'; const create = h.node('create-form').onsubmit!({ preventDefault() {} });
  expect(h.requests[1]!.data).toEqual({ toolId: 'generic', cwd: '/project', name: 'AA-new' });
  h.requests[1]!.resolve({ session: h.rows[1] }); await h.settle();
  // Harness session inventory uses the immediate response; selecting loads new history.
  h.requests[2]!.resolve(h.conversation(1)); await create;
  const config = h.node('session-controls').querySelectorAll('button').find(b => b.dataset.control === 'config')!;
  const opening = config.onclick!(); expect(h.requests[3]!.data).toEqual({ action: 'config' });
  h.requests[3]!.resolve(h.settings); await opening;
  expect(h.node('controls-dialog').open).toBe(true);
  const selects = h.node('controls-body').querySelectorAll('select');
  expect(selects.map(e => e.value)).toEqual(['model-a', 'high']);
  selects[0]!.value = 'model-b'; selects[1]!.value = 'medium';
  const saving = h.node('controls-body').querySelectorAll('button')[0]!.onclick!();
  expect(h.requests[4]!.data).toEqual({ action: 'inline-save', values: { model: 'model-b', reasoning_effort: 'medium' } });
  h.requests[4]!.resolve({ elements: [] }); await saving;

});

it.each(['turn', 'receipt'] as const)('clears a lost acknowledgement only after a later %s confirms the same request', async source => {
  const h = harness(); await h.ready(); const empty = h.conversation(0, '', 0); h.requests[0]!.resolve(empty); await h.settle();
  h.node('input').value = '迟到的确认'; const send = h.node('composer').onsubmit!({ preventDefault() {} });
  const requestId = h.requests[1]!.data.requestId; h.requests[1]!.reject(Error('connection interrupted')); await send;
  expect(h.node('send').textContent).toBe('发送'); expect(h.node('messages').text).toContain('发送未确认');
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: empty });
  expect(h.node('send').textContent).toBe('发送');
  const confirmation = source === 'turn' ? { turns: [{ id: 'job:confirmed', input: '迟到的确认', answer: '', status: 'running', requestIds: [requestId], createdAtMs: Date.now() }] } :
    { confirmedRequestIds: [requestId], queuedMessages: [{ id: 'a'.repeat(48), text: '迟到的确认', requestIds: [requestId] }] };
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { ...empty, ...confirmation } });
  expect(h.node('send').textContent).toBe('发送'); expect(h.node('message-error').textContent).toBe('');
  expect(h.node('messages').text).not.toContain('发送未确认'); expect(h.storage.has('bridge-web-draft:' + h.rows[0]!.id)).toBe(false);
  if (source === 'receipt') { expect(h.node('queued-messages').text).toContain('迟到的确认'); expect(h.node('messages').text).not.toContain('迟到的确认'); }
  else expect(h.node('messages').querySelectorAll('.user').filter(e => e.text === '迟到的确认')).toHaveLength(1);
  expect(h.requests).toHaveLength(2);
});

it('keeps mobile Enter as newline while desktop Enter sends and Shift+Enter remains newline', async () => {
  const h = harness(); await h.ready(); const submit = vi.fn(), preventDefault = vi.fn();
  (h.node('composer') as any).requestSubmit = submit;
  h.browserWindow.innerWidth = 500; h.node('input').onkeydown!({ key: 'Enter', preventDefault });
  expect(preventDefault).not.toHaveBeenCalled(); expect(submit).not.toHaveBeenCalled();
  h.browserWindow.innerWidth = 1280; h.node('input').onkeydown!({ key: 'Enter', shiftKey: true, preventDefault } as any);
  expect(submit).not.toHaveBeenCalled(); h.node('input').onkeydown!({ key: 'Enter', preventDefault });
  expect(submit).toHaveBeenCalledOnce(); expect(preventDefault).toHaveBeenCalledOnce();
});

it('ignores a late settings dialog after switching to a different session', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  const config = h.node('session-controls').querySelectorAll('button').find(b => b.dataset.control === 'config')!;
  const opening = config.onclick!();
  h.choose(1); h.requests[2]!.resolve(h.conversation(1)); await h.settle();
  h.requests[1]!.resolve(h.settings); await opening;
  expect(h.node('controls-dialog').open).toBe(false); expect(h.node('title').textContent).toBe(h.rows[1]!.name);
});

it('restores the last selected session after reload even when recent ordering changes', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.node('input').value = '第一会话草稿'; h.choose(1); h.requests[1]!.resolve(h.conversation(1)); await h.settle();
  h.node('input').value = '第二会话草稿'; (h.node('input') as any).oninput();
  const reloaded = harness(undefined, 2, h.storage, [100, 1]); await reloaded.ready();
  expect(reloaded.requests[0]!.path).toBe('/api/sessions/' + h.rows[1]!.id);
  expect(reloaded.node('title').textContent).toBe(h.rows[1]!.name);
  expect(reloaded.node('input').value).toBe('第二会话草稿');
});

it.each(['bad-data', 'f'.repeat(64)])('falls back to the latest visible session when the saved selection is %s', async saved => {
  const storage = new Map([['bridge-web-selected-session', saved]]);
  const h = harness(undefined, 2, storage, [1, 10]); await h.ready();
  expect(h.requests[0]!.path).toBe('/api/sessions/' + h.rows[1]!.id);
  expect(storage.get('bridge-web-selected-session')).toBe(h.rows[1]!.id);
});

it('updates the session URL when choosing another conversation, so reload does not follow the old deep link', async () => {
  const h = harness(); await h.ready();
  const browser = h.browserWindow as any;
  browser.location = { href: 'http://bridge/?session=' + h.rows[0]!.id + '&view=chat#anchor', search: '?session=' + h.rows[0]!.id };
  browser.history = { replaceState: vi.fn((_state, _title, value) => { browser.location.href = new URL(value, browser.location.href).href; browser.location.search = new URL(browser.location.href).search; }) };
  h.choose(1);
  expect(browser.location.search).toBe('?session=' + h.rows[1]!.id + '&view=chat');
  expect(new URL(browser.location.href).hash).toBe('#anchor');
  expect(h.storage.get('bridge-web-selected-session')).toBe(h.rows[1]!.id);
});

it('opens copy and archive from icon controls without executing either action before confirmation', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  const buttons = h.node('session-controls').querySelectorAll('button');
  expect(buttons.map(b => b.dataset.control)).toEqual(['stop', 'refresh', 'fork', 'finish', 'config']);
  expect(buttons.every(b => b.textContent === '' && b.querySelector('img'))).toBe(true);
  const copy = buttons.find(b => b.dataset.control === 'fork')!;
  const copying = copy.onclick!(); expect(h.requests[1]!.data).toEqual({ action: 'fork', values: undefined });
  h.requests[1]!.resolve({ elements: [{ kind: 'input', name: 'new_session_name', value: '副本' }, { kind: 'button', text: '确认复制', action: 'copy-choice', primary: true }] }); await copying;
  expect(h.node('controls-dialog').open).toBe(true); expect(h.requests).toHaveLength(2);
  const archive = buttons.find(b => b.dataset.control === 'finish')!;
  const archiving = archive.onclick!(); expect(h.requests[2]!.data.action).toBe('finish');
  h.requests[2]!.resolve({ elements: [{ kind: 'button', text: '归档', action: 'archive-choice', danger: true }, { kind: 'button', text: '归档并解散群', action: 'archive-dissolve-choice', danger: true }] }); await archiving;
  expect(h.node('controls-body').querySelectorAll('button').map(b => b.text)).toEqual(['归档', '归档并解散群']);
  expect(h.requests).toHaveLength(3);
});

it('persists sidebar expansion defaults and order while retaining manual section choices during updates', async () => {
  const h = harness({ showRecent: true }); await h.ready();
  expect(h.node('tree').children.slice(0, 2).map(e => e.open)).toEqual([true, true]);
  h.node('settings').onclick!();
  h.node('favorites-expanded').checked = false; h.node('recent-expanded').checked = false;
  h.node('sidebar-order').value = 'recent-first';
  await h.node('settings-form').onsubmit!({ preventDefault() {} });
  expect(h.node('tree').children.slice(0, 2).map(e => e.querySelector('summary')!.text)).toEqual(['最近更新2', '收藏0']);
  expect(h.node('tree').children.slice(0, 2).map(e => e.open)).toEqual([false, false]);
  const recent = h.node('tree').children[0]!; recent.open = true; recent.listeners.get('toggle')!();
  h.rows[0]!.name = 'updated'; h.streams.at(-1)!.emit('snapshot', { sessions: h.rows });
  expect(h.node('tree').children.slice(0, 2).map(e => e.open)).toEqual([true, false]);
  const restored = harness(undefined, 2, h.storage); await restored.ready();
  expect(restored.node('tree').children.slice(0, 2).map(e => e.open)).toEqual([false, false]);
  restored.node('settings').onclick!(); expect(restored.node('sidebar-order').value).toBe('recent-first');
});

it('renders the server Feishu status summary and color without private details', async () => {
  const h = harness(); await h.ready(); const conversation = h.conversation(0, 'answer', 1);
  Object.assign(conversation.turns[0]!, { statusText: '✅ 已完成 · 用时 2秒 · 项目 project · model-a · high', statusColor: 'green' });
  h.requests[0]!.resolve(conversation); await h.settle();
  expect(h.node('messages').querySelector('.status')!.text).toContain('项目 project · model-a · high');
  expect(h.node('messages').querySelector('.status')!.className).toContain('green');
  Object.assign(conversation.turns[0]!, { status: 'running', statusText: '运行中 · 正在输出 · 项目 project · model-a · high', statusColor: 'blue' });
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation });
  expect(h.node('messages').querySelector('.status')!.className).toContain('blue');
});

it('allows opening archive choices for an offline worker without reading model settings', async () => {
  const h = harness(); await h.ready(); h.rows[0]!.online = false; h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  const buttons = h.node('session-controls').querySelectorAll('button');
  expect(buttons.find(b => b.dataset.control === 'config')!.disabled).toBe(false);
  const archive = buttons.find(b => b.dataset.control === 'finish')!;
  expect(archive.disabled).toBe(false);
  const opening = archive.onclick!(); expect(h.requests[1]!.data.action).toBe('finish');
  h.requests[1]!.resolve({ elements: [{ kind: 'button', text: '归档', action: 'signed-archive' }, { kind: 'button', text: '归档并解散群', action: 'signed-dissolve' }] }); await opening;
  expect(h.node('controls-body').querySelectorAll('button').map(b => b.text)).toEqual(['归档', '归档并解散群']);
});

it('removes a session only from recent updates, persists the choice, and restores it on new activity', async () => {
  const h = harness({ recentCount: 2 }, 3); await h.ready();
  const recent = () => h.node('tree').children[1]!;
  const openRecentMenu = () => recent().querySelectorAll('.session-more')[0]!.onclick!({ stopPropagation() {} });
  h.node('tree').children[2]!.querySelector('.session-more')!.onclick!({ stopPropagation() {} });
  expect(h.node('session-remove-recent').hidden).toBe(true);
  h.node('session-menu').onkeydown!({ key: 'Escape', preventDefault() {} });
  openRecentMenu(); expect(h.node('session-remove-recent').hidden).toBe(false);
  h.node('session-remove-recent').onclick!();
  expect(recent().querySelectorAll('.session').map(e => e.textContent)).toEqual(['会话1', '会话2']);
  expect(h.node('tree').querySelectorAll('.session').some(e => e.textContent === '会话0')).toBe(true);
  expect(h.requests).toHaveLength(1);
  const restored = harness({ recentCount: 2 }, 3, h.storage); await restored.ready();
  expect(restored.node('tree').children[1]!.querySelectorAll('.session').map(e => e.textContent)).toEqual(['会话1', '会话2']);
  h.rows[0]!.updatedAtMs += 10; h.streams.at(-1)!.emit('snapshot', { sessions: h.rows });
  expect(recent().querySelectorAll('.session').map(e => e.textContent)).toEqual(['会话0', '会话1']);
});

it.each(['success', 'failure'] as const)('clears the previous queue immediately while another session loads (%s), then restores cached queues correctly', async result => {
  const h = harness(); await h.ready();
  const queued = { ...h.conversation(0), queuedMessages: [{ id: '1'.repeat(48), text: 'only session A' }] };
  h.requests[0]!.resolve(queued); await h.settle();
  const queue = h.node('queued-messages'), oldStream = h.streams.at(-1)!;
  expect(queue.hidden).toBe(false); expect(queue.text).toContain('only session A');
  h.choose(1);
  expect(h.node('messages').text).toContain('正在读取会话');
  expect(queue.hidden).toBe(true); expect(queue.children).toHaveLength(0);
  oldStream.emit('snapshot', { sessions: h.rows, conversation: queued });
  expect(queue.hidden).toBe(true); expect(queue.text).not.toContain('only session A');
  if (result === 'success') h.requests[1]!.resolve(h.conversation(1));
  else h.requests[1]!.reject(Error('session B unavailable'));
  await h.settle(); expect(queue.hidden).toBe(true);
  h.choose(0);
  expect(queue.hidden).toBe(false); expect(queue.text).toContain('only session A');
  if (result === 'success') {
    h.choose(1); expect(queue.hidden).toBe(true); expect(queue.children).toHaveLength(0);
    expect(h.requests).toHaveLength(2);
  }
});

it.each([false, true])('copies complete queue text without deleting or submitting it (HTTP fallback=%s)', async fallback => {
  const h = harness(); await h.ready();
  const text = '第一行\n  第二行  '+ 'long text '.repeat(100);
  h.requests[0]!.resolve({ ...h.conversation(0), queuedMessages: [{ id: 'a'.repeat(48), text }] }); await h.settle();
  const queue = h.node('queued-messages');
  if (fallback) h.clipboard.writeText.mockRejectedValue(Error('insecure origin'));
  let copied = ''; h.fallbackCopy.mockImplementation(command => { expect(command).toBe('copy'); copied = h.body.children.at(-1)!.value; return true; });
  const copy = queue.querySelectorAll('button').find(b => b.text === '复制')!;
  await copy.onclick!(); expect(h.clipboard.writeText).toHaveBeenCalledWith(text);
  expect(copy.text).toBe('已复制'); expect(queue.hidden).toBe(false); expect(h.requests).toHaveLength(1);
  if (fallback) { expect(copied).toBe(text); expect(h.body.children).toHaveLength(0); }
  else expect(h.fallbackCopy).not.toHaveBeenCalled();
});

it('opens the console in a separate browser tab', () => {
  expect(bridgeWebPage).toContain('<a href="/console" target="_blank" rel="noopener"');
});


it('defaults shared prefix naming off and saves it to the bridge instead of browser-only preferences', async () => {
  const h = harness(); await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.node('settings').onclick!(); await h.settle();
  expect(h.node('shared-session-prefix').checked).toBe(false);
  h.node('shared-session-prefix').checked = true;
  const saving = h.node('settings-form').onsubmit!({ preventDefault() {} });
  expect(h.requests.at(-1)).toMatchObject({ path: '/api/settings', data: { sharedSessionPrefix: true } });
  expect(h.node('shared-session-prefix').disabled).toBe(true);
  h.requests.at(-1)!.resolve({ sharedSessionPrefix: true, sessions: h.rows }); await saving;
  expect(h.node('settings-dialog').open).toBe(false); expect(h.node('shared-session-prefix').disabled).toBe(false);
  expect(JSON.parse(h.storage.get('bridge-web-preferences')!)).not.toHaveProperty('sharedSessionPrefix');
});


it('keeps the model default out of the session page settings and never calls the defaults API', async () => {
  const h = harness(undefined, 2, undefined, undefined, { agentDefaults: { tools: [{ tool: 'pi', label: 'Pi', value: 'a/b', options: [{ value: 'a/b', label: 'B' }] }] } });
  await h.ready(); h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.node('settings').onclick!(); await h.settle();
  expect(bridgeWebPage).not.toContain('pi-default');
  expect(h.writes).toEqual([]);
  await h.node('settings-form').onsubmit!({ preventDefault() {} });
  expect(h.writes.filter(write => write.data)).toEqual([]);
  expect(h.node('settings-dialog').open).toBe(false);
});

it('renders busy sends only in the queue from the first frame, merges receipt ids and moves once into history at execution', async () => {
  const h = harness(); await h.ready(); const view = h.conversation(0, '正在回复', 1); view.turns[0]!.status = 'running';
  h.requests[0]!.resolve(view); await h.settle();
  h.node('input').value = '下一条消息'; const send = h.node('composer').onsubmit!({ preventDefault() {} });
  const requestId = h.requests[1]!.data.requestId;
  expect(h.node('messages').text).not.toContain('下一条消息');
  expect(h.node('queued-messages').text).toContain('下一条消息'); expect(h.node('queued-messages').text).toContain('发送中');
  const queue = [{ id: 'a'.repeat(48), text: '下一条消息', requestIds: [requestId] }];
  h.requests[1]!.resolve({ requestId, status: 'queued', queuedMessages: queue }); await send;
  expect(h.node('queued-messages').querySelectorAll('.queue-row')).toHaveLength(1);
  expect(h.node('messages').text).not.toContain('下一条消息');
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { ...view, confirmedRequestIds: [requestId], queuedMessages: queue } });
  expect(h.node('queued-messages').querySelectorAll('.queue-row')).toHaveLength(1);
  const next = { id: 'job:next', input: '下一条消息', answer: '', status: 'running', requestIds: [requestId], createdAtMs: Date.now() };
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { ...view, turns: [...view.turns, next], queuedMessages: [] } });
  expect(h.node('queued-messages').hidden).toBe(true);
  expect(h.node('messages').querySelectorAll('.user').filter(e => e.text === '下一条消息')).toHaveLength(1);
});

it('keeps an idle submitted message in history while only its receipt is known, then merges the executing turn without queue flicker', async () => {
  const h = harness(); await h.ready(); const view = h.conversation(0, '', 0); h.requests[0]!.resolve(view); await h.settle();
  h.node('input').value = '保持原位置'; const send = h.node('composer').onsubmit!({ preventDefault() {} });
  const requestId = h.requests[1]!.data.requestId;
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { ...view, confirmedRequestIds: [requestId], queuedMessages: [] } });
  expect(h.node('messages').text).toContain('保持原位置'); expect(h.node('queued-messages').hidden).toBe(true);
  h.requests[1]!.resolve({ requestId, status: 'submitted', queuedMessages: [] }); await send;
  expect(h.node('messages').querySelector('.submitted')!.text).toContain('已提交');
  h.streams.at(-1)!.emit('snapshot', { sessions: h.rows, conversation: { ...view, turns: [{ id: 'receipt:next', input: '保持原位置', answer: '', status: 'submitted', requestIds: [requestId], createdAtMs: Date.now() }] } });
  expect(h.node('messages').querySelectorAll('.user')).toHaveLength(1); expect(h.node('queued-messages').hidden).toBe(true);
});

it('names the page 飞书AI助手 with a plain sidebar brand and keeps session details off the sidebar', () => {
  expect(bridgeWebPage).toContain('<title>飞书AI助手</title>');
  expect(bridgeWebPage).toContain('<strong>飞书AI助手</strong>');
  expect(bridgeWebPage).not.toContain('FEISHU BRIDGE');
  expect(bridgeWebPage).not.toContain('session-info');
  expect(bridgeWebPage).toContain('@media(min-width:601px){header{height:64px;padding:10px 32px}}');
  expect(bridgeWebPage).toContain('@media(max-width:600px){#sidebar-resizer,#composer-resizer{display:none}');
});

it('shows the current session name, tool, project and group link in the right header', async () => {
  const h = harness(); await h.ready();
  expect(h.node('title').textContent).toBe(h.rows[0]!.name);
  expect(h.node('subtitle').textContent).toBe('Tool / /project');
  expect((h.node('group') as any).href).toBe('https://applink.feishu.cn/client/chat/open?openChatId=oc_a');
  expect(h.node('group').hidden).toBe(false);
  h.requests[0]!.resolve(h.conversation(0)); await h.settle();
  h.choose(1); h.requests[1]!.resolve(h.conversation(1)); await h.settle();
  expect(h.node('title').textContent).toBe(h.rows[1]!.name);
  expect(h.node('subtitle').textContent).toBe('Other / /project');
  expect((h.node('group') as any).href).toContain('oc_b');
  h.rows[1]!.online = false; h.streams.at(-1)!.emit('snapshot', { sessions: h.rows });
  expect(h.node('subtitle').textContent).toBe('Other / /project · Worker 离线');
});

it('clamps and persists composer height from the drag handle, keyboard and double click', async () => {
  const h = harness(); await h.ready(); const handle = h.node('composer-resizer') as any, input = h.node('input');
  expect(input.style.height).toBe('88px'); expect(handle.getAttribute('aria-valuenow')).toBe('88');
  const down = (clientY = 700) => handle.onpointerdown({ button: 0, clientY, pointerId: 1, preventDefault() {} });
  const move = (clientY: number) => handle.onpointermove({ clientY, pointerId: 1 });
  down(); move(600); expect(input.style.height).toBe('188px');
  handle.onpointerup({ pointerId: 1 });
  expect(JSON.parse(h.storage.get('bridge-web-preferences')!).composerHeight).toBe(188);
  down(600); move(-100); expect(input.style.height).toBe('600px'); handle.onpointercancel({ pointerId: 1 });
  expect(input.style.height).toBe('188px');
  handle.onpointerdown({ button: 0, clientY: 600, pointerId: 1, preventDefault() {} }); move(900);
  expect(input.style.height).toBe('88px'); handle.onpointerup({ pointerId: 1 });
  handle.onkeydown({ key: 'End', preventDefault() {} }); expect(input.style.height).toBe('600px');
  handle.onkeydown({ key: 'ArrowDown', preventDefault() {} }); expect(input.style.height).toBe('584px');
  expect(JSON.parse(h.storage.get('bridge-web-preferences')!).composerHeight).toBe(584);
  handle.ondblclick(); expect(input.style.height).toBe('88px');
  const restored = harness({ composerHeight: 240 }); await restored.ready();
  expect(restored.node('input').style.height).toBe('240px');
  restored.browserWindow.innerHeight = 300; const restoredHandle = restored.node('composer-resizer') as any;
  restoredHandle.onkeydown({ key: 'End', preventDefault() {} }); expect(restored.node('input').style.height).toBe('88px');
  restored.browserWindow.innerWidth = 500; const narrow = restored.node('composer-resizer') as any;
  const before = restored.node('input').style.height; narrow.onpointerdown({ button: 0, clientY: 700, pointerId: 1, preventDefault() {} });
  narrow.onpointermove({ clientY: 600, pointerId: 1 }); expect(restored.node('input').style.height).toBe(before);
});
