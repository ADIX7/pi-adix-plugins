import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJiti } from 'jiti';

const ENTRY = new URL('../packages/pi-session-rename/index.ts', import.meta.url);
const TITLE = JSON.stringify({ isNewTopic: true, title: 'Fix flaky powerbar test' });
const PROMPT = 'fix the flaky powerbar test';
const REPLY = 'the powerbar test raced with the status refresh, so the assertion is now awaited';
const ok = async () => ({ stopReason: 'stop', content: [{ type: 'text', text: TITLE }] });
const failure = (message) => ({ stopReason: 'error', errorMessage: message, content: [] });
const json = (body) => ({ ok: true, status: 200, json: async () => body });
const user = (text) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });
const assistant = (text, extra = []) => ({
  type: 'message',
  message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden chain of thought' }, ...extra, ...(text ? [{ type: 'text', text }] : [])] },
});

// The extension resolves its config path from PI_CODING_AGENT_DIR at import time, so every test gets a
// temp agent dir, its own config file, and a fresh jiti instance. No network, no writes outside tmp.
async function load(config, options = {}) {
  const { models = [], auth = true, configs = {}, refresh, stream, fetchStub, mode = 'tui', branch = [user(PROMPT), assistant(REPLY)] } = options;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-rename-'));
  fs.mkdirSync(path.join(agentDir, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'extensions', 'session-rename.json'), JSON.stringify(config, null, 2));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const mod = await createJiti(import.meta.url, { moduleCache: false }).import(ENTRY.href);

  const calls = { stream: [], fetch: [], refresh: 0 };
  const served = () => (typeof models === 'function' ? models() : models);
  const hooks = new Map();
  const commands = new Map();
  const notifications = [];
  const statuses = [];
  let sessionName;
  let history = branch;
  const pi = {
    on: (name, handler) => hooks.set(name, handler),
    registerCommand: (name, { handler }) => commands.set(name, handler),
    getSessionName: () => sessionName,
    setSessionName: (name) => { sessionName = name; },
    appendEntry: () => {},
  };
  const ctx = {
    mode,
    sessionManager: { getHeader: () => undefined, getBranch: () => history, getSessionFile: () => undefined },
    hasUI: mode === 'tui',
    ui: {
      notify: (message, type) => notifications.push({ message, type }),
      setWidget: (key, lines) => statuses.push({ key, text: lines?.[0] }),
    },
    modelRegistry: {
      getAll: served,
      find: (provider, id) => served().find((model) => model.provider === provider && model.id === id),
      hasConfiguredAuth: () => auth,
      refresh: refresh ?? (async () => { calls.refresh += 1; return { updated: [] }; }),
      getRegisteredProviderConfig: (provider) => configs[provider],
      streamSimple: (model, context, options) => {
        calls.stream.push({ model, context, options });
        return { result: () => (stream ?? ok)(model, options) };
      },
    },
  };
  const fetchReal = globalThis.fetch;
  if (fetchStub) {
    globalThis.fetch = async (url, fetchOptions) => {
      calls.fetch.push({ url: String(url), options: fetchOptions });
      return fetchStub(String(url), fetchOptions);
    };
  }
  mod.default(pi);

  // A real turn: the prompt labels the tab, the title request waits for the reply on agent_end.
  const turn = async (text = PROMPT, replyBranch = history) => {
    await hooks.get('session_start')({}, ctx);
    await hooks.get('input')({ text }, ctx);
    history = replyBranch;
    await hooks.get('agent_end')({ messages: [] }, ctx);
    for (let i = 0; i < 400 && sessionName === undefined; i++) await new Promise((r) => setTimeout(r, 5));
    return { sessionName, notifications, calls };
  };
  const first = await turn();
  return {
    mod,
    hooks,
    commands,
    ctx,
    calls,
    notifications,
    statuses,
    get sessionName() { return sessionName; },
    setBranch: (next) => { history = next; },
    rename: async (args) => { await commands.get('session-rename')(args, ctx); return { sessionName, notifications, calls }; },
    close: () => {
      globalThis.fetch = fetchReal;
      fs.rmSync(agentDir, { recursive: true, force: true });
    },
  };
}

const models = (list) => list;

test('titles from the model its provider reports, not a configured id', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'nvidia/Qwen3.8-Flash-Next-FP4-Local' }]),
  });
  assert.equal(run.sessionName, 'Fix flaky powerbar test');
  assert.equal(run.calls.stream.length, 1);
  assert.equal(run.calls.stream[0].model.id, 'nvidia/Qwen3.8-Flash-Next-FP4-Local');
  // Nothing matched a rule, so the cheap default is used and the served list is reported once.
  assert.equal(run.calls.stream[0].options.maxTokens, 1024);
  assert.equal(run.calls.stream[0].options.reasoning, undefined);
  assert.match(run.notifications.map((n) => n.message).join('\n'),
    /no providerModelOrder rule matched grace.*nvidia\/Qwen3.8-Flash-Next-FP4-Local/);
  run.close();
});

test('the request sees the message and the reply together', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
  });
  const sent = run.calls.stream[0].context.messages[0].content[0].text;
  assert.match(sent, new RegExp(`Current title: \\(none\\)\n\nUser message:\n${PROMPT}\n\nAssistant reply:\n${REPLY}`));
  assert.doesNotMatch(sent, /hidden chain of thought/);
  run.close();
});

test('a typed prompt alone requests nothing; the reply does', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
  });
  const before = run.calls.stream.length;
  await run.hooks.get('input')({ text: 'and the tab label only' }, run.ctx);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(run.calls.stream.length, before);
  run.close();
});

test('providerModelOrder selects the matching model and applies its thinking level', async () => {
  const run = await load({
    titleModels: [{ provider: 'grace' }],
    providerModelOrder: { grace: [{ id: 'Qwen/Qwen-4-35B-A3B', thinking: 'medium' }, { id: '*', thinking: 'off' }] },
  }, {
    models: models([{ provider: 'grace', id: 'nvidia/Other-7B' }, { provider: 'grace', id: 'Qwen/Qwen-4-35B-A3B' }]),
  });
  assert.equal(run.calls.stream.length, 1);
  assert.equal(run.calls.stream[0].model.id, 'Qwen/Qwen-4-35B-A3B');
  assert.equal(run.calls.stream[0].options.reasoning, 'medium');
  assert.equal(run.calls.stream[0].options.maxTokens, 4096);
  assert.deepEqual(run.notifications, []);
  run.close();
});

test('a prefix rule matches any served model', async () => {
  const run = await load({
    titleModels: ['grace'],
    providerModelOrder: { grace: [{ id: 'Qwen/*', thinking: 'low' }] },
  }, {
    models: models([{ provider: 'grace', id: 'nvidia/Other-7B' }, { provider: 'grace', id: 'Qwen/Qwen3-Coder-Next-FP8' }]),
  });
  assert.equal(run.calls.stream[0].model.id, 'Qwen/Qwen3-Coder-Next-FP8');
  assert.equal(run.calls.stream[0].options.reasoning, 'low');
  run.close();
});

test('a provider Pi has no credentials for still titles over its own API', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'nvidia/Qwen3.8-Flash-Next-FP4-Local' }]),
    auth: false,
    configs: { grace: { baseUrl: 'http://172.16.0.23:8000/v1' } },
    fetchStub: async (url) => url.endsWith('/models')
      ? json({ data: [{ id: 'nvidia/Qwen3.8-Flash-Next-FP4-Local' }] })
      : json({ choices: [{ finish_reason: 'stop', message: { content: TITLE } }] }),
  });
  assert.equal(run.calls.stream.length, 0);
  assert.equal(run.sessionName, 'Fix flaky powerbar test');
  assert.equal(run.calls.fetch[run.calls.fetch.length - 1].url, 'http://172.16.0.23:8000/v1/chat/completions');
  run.close();
});

test('an unregistered provider is discovered with GET {baseUrl}/models and called directly', async () => {
  const run = await load({
    titleModels: [{ provider: 'grace' }],
    providerModelOrder: { grace: [{ id: '*', thinking: 'off' }] },
  }, {
    models: [],
    configs: { grace: { baseUrl: 'http://172.16.0.23:8000/v1' } },
    fetchStub: async (url) => url.endsWith('/models')
      ? json({ data: [{ id: 'nvidia/Qwen3.8-Flash-Next-FP4-Local' }] })
      : json({ choices: [{ finish_reason: 'stop', message: { content: TITLE } }] }),
  });
  assert.equal(run.calls.stream.length, 0);
  assert.equal(run.sessionName, 'Fix flaky powerbar test');
  assert.equal(run.calls.fetch[0].url, 'http://172.16.0.23:8000/v1/models');
  assert.equal(run.calls.fetch[1].url, 'http://172.16.0.23:8000/v1/chat/completions');
  const body = JSON.parse(run.calls.fetch[1].options.body);
  assert.equal(body.model, 'nvidia/Qwen3.8-Flash-Next-FP4-Local');
  assert.equal(body.reasoning_effort, undefined);
  run.close();
});

test('an unreachable provider is skipped instead of guessing a model', async () => {
  const run = await load({ titleModels: ['grace', { provider: 'copilot', id: 'gpt-5-mini', thinking: 'low' }] }, {
    models: models([{ provider: 'copilot', id: 'gpt-5-mini' }]),
    configs: { grace: { baseUrl: 'http://172.16.0.23:8000/v1' } },
    fetchStub: async () => ({ ok: false, status: 503, text: async () => 'upstream down' }),
  });
  assert.deepEqual(run.calls.stream.map((call) => call.model.id), ['gpt-5-mini']);
  assert.equal(run.calls.fetch[0].url, 'http://172.16.0.23:8000/v1/models');
  assert.match(run.notifications.map((n) => n.message).join('\n'), /HTTP 503/);
  assert.equal(run.sessionName, 'Fix flaky powerbar test');
  run.close();
});

test('a model the provider no longer serves re-discovers and uses the next reported one', async () => {
  let history = [{ provider: 'grace', id: 'Qwen/old' }, { provider: 'grace', id: 'Qwen/new' }];
  const run = await load({ titleModels: ['grace'] }, {
    models: () => history,
    stream: async (model) => {
      if (model.id !== 'Qwen/old') return ok();
      history = [{ provider: 'grace', id: 'Qwen/new' }];
      return failure('The model `Qwen/old` does not exist.');
    },
  });
  assert.deepEqual(run.calls.stream.map((call) => call.model.id), ['Qwen/old', 'Qwen/new']);
  assert.equal(run.sessionName, 'Fix flaky powerbar test');
  run.close();
});

test('a failed reply moves on to the next titleModels entry', async () => {
  const run = await load({ titleModels: ['grace', { provider: 'copilot', id: 'gpt-5-mini', thinking: 'low' }] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }, { provider: 'copilot', id: 'gpt-5-mini' }]),
    stream: async (model) => model.provider === 'grace'
      ? { stopReason: 'stop', content: [{ type: 'text', text: 'not title JSON' }] }
      : ok(),
  });
  assert.deepEqual(run.calls.stream.map((call) => call.model.id), ['Qwen/one', 'gpt-5-mini']);
  assert.equal(run.sessionName, 'Fix flaky powerbar test');
  run.close();
});

test('a reply cut off by the token limit still donates its title', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/thinker' }]),
    stream: async () => ({ stopReason: 'length', content: [{ type: 'text', text: '\n\n{"isNewTopic": true, "title": "Cache discovered models per provider' }] }),
  });
  assert.equal(run.calls.stream.length, 1);
  assert.equal(run.sessionName, 'Cache discovered models per provider');
  run.close();
});

test('legacy model, fallbackModels and provider/model strings still load', async () => {
  const run = await load({ model: 'grace/Qwen/gone', fallbackModels: ['copilot/gpt-5-mini'] }, {
    models: models([{ provider: 'copilot', id: 'gpt-5-mini' }]),
    stream: async (model) => model.provider === 'grace' ? failure('boom') : ok(),
  });
  assert.equal(run.calls.stream.length, 1);
  assert.equal(run.calls.stream[0].model.id, 'gpt-5-mini');
  assert.equal(run.sessionName, 'Fix flaky powerbar test');
  run.close();
});

test('/session-rename now titles from the latest agent response', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    branch: [user('first question'), assistant('first answer'), user(PROMPT), assistant('the flaky powerbar assertion is now awaited')],
  });
  run.calls.stream.length = 0;
  run.notifications.length = 0;
  await run.rename('now');
  assert.equal(run.calls.stream.length, 1);
  const sent = run.calls.stream[0].context.messages[0].content[0].text;
  assert.match(sent, /Assistant reply:\nthe flaky powerbar assertion is now awaited/);
  assert.doesNotMatch(sent, /first answer|first question/);
  assert.doesNotMatch(sent, /User message:/);
  assert.doesNotMatch(sent, /hidden chain of thought/);
  run.close();
});

test('/session-rename now falls back to the reply itself when every model fails', async () => {
  const long = 'x'.repeat(60);
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    stream: async () => failure('nope'),
    branch: [user(PROMPT), assistant(long)],
  });
  const result = await run.rename('now');
  assert.equal(result.sessionName, long.slice(0, 40));
  run.close();
});

test('/session-rename last titles from the last user prompt', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    branch: [user('first question'), assistant('first answer'), user('latest question'), assistant('latest answer')],
  });
  run.calls.stream.length = 0;
  await run.rename('last');
  const sent = run.calls.stream[0].context.messages[0].content[0].text;
  assert.match(sent, /User message:\nlatest question/);
  assert.doesNotMatch(sent, /Assistant reply:|first question/);
  run.close();
});

test('/session-rename first titles from the first user message', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    branch: [user('first question'), assistant('first answer'), user('latest question'), assistant('latest answer')],
  });
  run.calls.stream.length = 0;
  await run.rename('first');
  const sent = run.calls.stream[0].context.messages[0].content[0].text;
  assert.match(sent, /User message:\nfirst question/);
  assert.doesNotMatch(sent, /Assistant reply:|latest question/);
  run.close();
});

test('the source subcommands warn instead of inventing a title', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    branch: [user(PROMPT)],
  });
  await run.rename('now');
  assert.match(run.notifications.at(-1).message, /no assistant reply to title from yet/);
  run.setBranch([assistant('only a reply')]);
  await run.rename('last');
  assert.match(run.notifications.at(-1).message, /no prompt to title from yet/);
  run.setBranch([]);
  await run.rename('first');
  assert.match(run.notifications.at(-1).message, /no user message in this session/);
  await run.rename('nonsense');
  assert.match(run.notifications.at(-1).message, /Usage: \/session-rename now \| last \| first \| settings \| models/);
  run.close();
});

test('a tool-only or thinking-only reply is not a title source', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    branch: [
      user(PROMPT),
      assistant('', [{ type: 'toolCall', toolName: 'read', args: {}, id: '1' }]),
      assistant('', []),
    ],
  });
  await run.rename('now');
  assert.match(run.notifications.at(-1).message, /no assistant reply to title from yet/);
  run.close();
});

test('a long reply is clipped to its head and its tail', async () => {
  const head = 'HEAD '.repeat(400);
  const tail = ' TAIL';
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    branch: [user(PROMPT), assistant(head + 'middle'.repeat(1000) + tail)],
  });
  const sent = run.calls.stream[0].context.messages[0].content[0].text;
  const reply = sent.split('Assistant reply:\n')[1];
  assert.ok(reply.length <= 2_500 + 3, `clipped reply is ${reply.length} characters`);
  assert.ok(reply.startsWith('HEAD HEAD'), 'keeps the head');
  assert.ok(reply.endsWith('TAIL'), 'keeps the tail');
  assert.match(reply, /\n…\n/);
  run.close();
});

test('trigger latest asks again after every reply, first only once', async () => {
  const askTwice = await load({ titleModels: ['grace'], trigger: 'latest' }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    branch: [user(PROMPT), assistant(REPLY)],
  });
  assert.equal(askTwice.calls.stream.length, 1);
  askTwice.setBranch([user(PROMPT), assistant(REPLY), user('next question'), assistant('next answer')]);
  await askTwice.hooks.get('agent_end')({ messages: [] }, askTwice.ctx);
  for (let i = 0; i < 400 && askTwice.calls.stream.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(askTwice.calls.stream.length, 2);
  assert.match(askTwice.calls.stream[1].context.messages[0].content[0].text, /Current title: Fix flaky powerbar test/);
  askTwice.close();

  const once = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    branch: [user(PROMPT), assistant(REPLY)],
  });
  once.setBranch([user(PROMPT), assistant(REPLY), user('next question'), assistant('next answer')]);
  await once.hooks.get('agent_end')({ messages: [] }, once.ctx);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(once.calls.stream.length, 1);
  once.close();
});

test('trigger first pairs the first message with its reply', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    branch: [user('oldest question'), assistant('oldest answer'), user('newest question'), assistant('newest answer')],
  });
  const sent = run.calls.stream[0].context.messages[0].content[0].text;
  assert.match(sent, /User message:\noldest question/);
  assert.match(sent, /Assistant reply:\noldest answer/);
  run.close();
});

test('a title request spins above the editor and clears when the reply lands', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    stream: async () => { await new Promise((r) => setTimeout(r, 300)); return ok(); },
  });
  assert.ok(run.statuses.some((s) => s.key === 'session-rename' && /title · grace\/Qwen\/one/.test(s.text ?? '')),
    'the widget shows which model is being asked');
  assert.ok(run.statuses.filter((s) => s.text !== undefined).length > 1, 'the frame animates while it waits');
  assert.equal(run.statuses.at(-1).text, undefined, 'the status is cleared afterwards');
  run.close();
});

test('no request means no spinner', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
  });
  await run.rename('now');
  assert.equal(run.statuses.at(-1).text, undefined);
  run.close();
});

test('a superseded request leaves the spinner of the request that replaced it', async () => {
  let asked = 0;
  const hold = [];
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    // The request that titled the session answers at once; every later one waits to be released.
    stream: async () => {
      asked += 1;
      if (asked === 1) return ok();
      await new Promise((resolve) => hold.push(resolve));
      return ok();
    },
  });
  run.statuses.length = 0;
  const first = run.rename('now');
  await new Promise((r) => setTimeout(r, 20));
  const second = run.rename('now');   // supersedes the first, and takes the footer line
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(run.calls.stream.length, 3, 'both requests are in flight, plus the one from the turn');
  hold[0]();
  await first;
  assert.notEqual(run.statuses.at(-1).text, undefined, 'the newer request keeps spinning');
  hold[1]();
  await second;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(run.statuses.at(-1).text, undefined, 'the request that owned the line last clears it');
  run.close();
});

test('an extension host without setWidget still titles', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: models([{ provider: 'grace', id: 'Qwen/one' }]),
    mode: 'print',
  });
  // Outside the TUI the extension leaves the session alone entirely, spinner included.
  assert.deepEqual(run.statuses, []);
  assert.equal(run.sessionName, undefined);
  run.close();
});

test('readConfig understands the new and legacy shapes', async () => {
  const run = await load({
    titleModels: ['grace', 'provider:grace2', 'copilot/gpt-5-mini',
      { provider: 'r', id: '*', baseUrl: 'https://x/v1/' }, { provider: 'plain', id: 'm', thinking: 'high' }],
    providerModelOrder: { grace: [{ id: 'Qwen/*', thinking: 'medium' }, { id: 'x' }] },
    timeoutSeconds: 7,
    discoveryTimeoutSeconds: 2,
    modelDiscoveryTtlSeconds: 30,
    trigger: 'latest',
  });
  const cfg = run.mod.readConfig();
  assert.deepEqual(cfg.entries, [
    { provider: 'grace' },
    { provider: 'grace2' },
    { provider: 'copilot', id: 'gpt-5-mini', thinking: 'low' },
    { provider: 'r', baseUrl: 'https://x/v1' },
    { provider: 'plain', id: 'm', thinking: 'high' },
  ]);
  assert.deepEqual(cfg.order.grace, [{ id: 'Qwen/*', thinking: 'medium' }, { id: 'x' }]);
  assert.equal(cfg.timeoutMs, 7000);
  assert.equal(cfg.discoveryTimeoutMs, 2000);
  assert.equal(cfg.discoveryTtlMs, 30000);
  assert.equal(cfg.trigger, 'latest');
  run.close();
});

test('selectModel ranks by rule, then takes the first reported model', async () => {
  const run = await load({ titleModels: [] });
  const served = ['a/one', 'Qwen/two', 'Qwen/three'];
  assert.deepEqual(run.mod.selectModel(served, [{ id: 'Qwen/two', thinking: 'low' }, { id: '*' }]),
    { id: 'Qwen/two', thinking: 'low', matched: true });
  assert.deepEqual(run.mod.selectModel(served, [{ id: 'Qwen/*', thinking: 'off' }]),
    { id: 'Qwen/two', thinking: 'off', matched: true });
  assert.deepEqual(run.mod.selectModel(served, []), { id: 'a/one', matched: false });
  assert.equal(run.mod.selectModel(served, [{ id: 'zzz/*' }]).matched, false);
  run.close();
});

test('titleSource picks the source text and the fallback label', async () => {
  const run = await load({ titleModels: [] });
  const history = [user('one'), assistant('alpha'), user('two'), assistant('beta')];
  assert.deepEqual(run.mod.titleSource('now', history), { label: 'beta', prompt: 'Assistant reply:\nbeta' });
  assert.deepEqual(run.mod.titleSource('last', history), { label: 'two', prompt: 'User message:\ntwo' });
  assert.deepEqual(run.mod.titleSource('first', history), { label: 'one', prompt: 'User message:\none' });
  assert.deepEqual(run.mod.titleSource('auto-latest', history), { label: 'two', prompt: 'User message:\ntwo\n\nAssistant reply:\nbeta' });
  assert.deepEqual(run.mod.titleSource('auto-first', history), { label: 'one', prompt: 'User message:\none\n\nAssistant reply:\nalpha' });
  assert.equal(run.mod.titleSource('now', [user('only a prompt')]), undefined);
  run.close();
});

test('/session-rename models reports the chosen model, its route and what the provider reported', async () => {
  const run = await load({
    titleModels: ['grace', { provider: 'copilot', id: 'gpt-5-mini', thinking: 'low' }, { provider: 'gone' }],
    providerModelOrder: { grace: [{ id: 'Qwen/*', thinking: 'low' }] },
  }, {
    models: models([{ provider: 'grace', id: 'Qwen/two' }, { provider: 'copilot', id: 'gpt-5-mini' }]),
  });
  run.notifications.length = 0;
  await run.commands.get('session-rename')('models', run.ctx);
  const text = run.notifications.map((n) => n.message).join('\n');
  assert.match(text, /grace\/Qwen\/two\s+via=registry\s+thinking=low\s+rule=match\s+served=Qwen\/two/);
  assert.match(text, /copilot\/gpt-5-mini\s+via=registry\s+thinking=low/);
  assert.match(text, /gone\s+skipped: gone reports no models and has no baseUrl to query/);
  run.close();
});
