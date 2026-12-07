import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJiti } from 'jiti';

const ENTRY = new URL('../packages/pi-session-rename/index.ts', import.meta.url);
const TITLE = JSON.stringify({ isNewTopic: true, title: 'Fix flaky powerbar test' });
const PROMPT = 'fix the flaky powerbar test';
const ok = async () => ({ stopReason: 'stop', content: [{ type: 'text', text: TITLE }] });
const failure = (message) => ({ stopReason: 'error', errorMessage: message, content: [] });
const json = (body) => ({ ok: true, status: 200, json: async () => body });

// The extension resolves its config path from PI_CODING_AGENT_DIR at import time, so every test gets a
// temp agent dir, its own config file, and a fresh jiti instance. No network, no writes outside tmp.
async function load(config, options = {}) {
  const { models = [], auth = true, configs = {}, refresh, stream, fetchStub } = options;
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
  let sessionName;
  const pi = {
    on: (name, handler) => hooks.set(name, handler),
    registerCommand: (name, { handler }) => commands.set(name, handler),
    getSessionName: () => sessionName,
    setSessionName: (name) => { sessionName = name; },
    appendEntry: () => {},
  };
  const ctx = {
    mode: 'tui',
    sessionManager: { getHeader: () => undefined, getBranch: () => [], getSessionFile: () => undefined },
    ui: { notify: (message, type) => notifications.push({ message, type }) },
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

  const title = async (text = PROMPT) => {
    await hooks.get('session_start')({}, ctx);
    await hooks.get('input')({ text }, ctx);
    for (let i = 0; i < 400 && sessionName === undefined; i++) await new Promise((r) => setTimeout(r, 5));
    return { sessionName, notifications, calls };
  };
  const first = await title();
  return {
    mod,
    hooks,
    commands,
    ctx,
    ...first,
    title,
    close: () => {
      globalThis.fetch = fetchReal;
      fs.rmSync(agentDir, { recursive: true, force: true });
    },
  };
}

test('titles from the model its provider reports, not a configured id', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: [{ provider: 'grace', id: 'nvidia/Qwen3.8-Flash-Next-FP4-Local' }],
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

test('providerModelOrder selects the matching model and applies its thinking level', async () => {
  const run = await load({
    titleModels: [{ provider: 'grace' }],
    providerModelOrder: { grace: [{ id: 'Qwen/Qwen-4-35B-A3B', thinking: 'medium' }, { id: '*', thinking: 'off' }] },
  }, {
    models: [{ provider: 'grace', id: 'nvidia/Other-7B' }, { provider: 'grace', id: 'Qwen/Qwen-4-35B-A3B' }],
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
    models: [{ provider: 'grace', id: 'nvidia/Other-7B' }, { provider: 'grace', id: 'Qwen/Qwen3-Coder-Next-FP8' }],
  });
  assert.equal(run.calls.stream[0].model.id, 'Qwen/Qwen3-Coder-Next-FP8');
  assert.equal(run.calls.stream[0].options.reasoning, 'low');
  run.close();
});

test('a provider Pi has no credentials for still titles over its own API', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: [{ provider: 'grace', id: 'nvidia/Qwen3.8-Flash-Next-FP4-Local' }],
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
    models: [{ provider: 'copilot', id: 'gpt-5-mini' }],
    configs: { grace: { baseUrl: 'http://172.16.0.23:8000/v1' } },
    fetchStub: async () => ({ ok: false, status: 503, text: async () => 'upstream down' }),
  });
  // Only the fallback entry asked, and the warning carries the discovery failure.
  assert.deepEqual(run.calls.stream.map((call) => call.model.id), ['gpt-5-mini']);
  assert.equal(run.calls.fetch[0].url, 'http://172.16.0.23:8000/v1/models');
  assert.match(run.notifications.map((n) => n.message).join('\n'), /HTTP 503/);
  assert.equal(run.sessionName, 'Fix flaky powerbar test');
  run.close();
});

test('a model the provider no longer serves re-discovers and uses the next reported one', async () => {
  let served = [{ provider: 'grace', id: 'Qwen/old' }, { provider: 'grace', id: 'Qwen/new' }];
  const run = await load({ titleModels: ['grace'] }, {
    models: () => served,
    stream: async (model) => {
      if (model.id !== 'Qwen/old') return ok();
      served = [{ provider: 'grace', id: 'Qwen/new' }];
      return failure('The model `Qwen/old` does not exist.');
    },
  });
  assert.deepEqual(run.calls.stream.map((call) => call.model.id), ['Qwen/old', 'Qwen/new']);
  assert.equal(run.sessionName, 'Fix flaky powerbar test');
  run.close();
});

test('a failed reply moves on to the next titleModels entry', async () => {
  const run = await load({ titleModels: ['grace', { provider: 'copilot', id: 'gpt-5-mini', thinking: 'low' }] }, {
    models: [{ provider: 'grace', id: 'Qwen/one' }, { provider: 'copilot', id: 'gpt-5-mini' }],
    stream: async (model) => model.provider === 'grace'
      ? { stopReason: 'stop', content: [{ type: 'text', text: 'not title JSON' }] }
      : ok(),
  });
  assert.deepEqual(run.calls.stream.map((call) => call.model.id), ['Qwen/one', 'gpt-5-mini']);
  assert.equal(run.sessionName, 'Fix flaky powerbar test');
  run.close();
});

test('legacy model, fallbackModels and provider/model strings still load', async () => {
  const run = await load({ model: 'grace/Qwen/gone', fallbackModels: ['copilot/gpt-5-mini'] }, {
    models: [{ provider: 'copilot', id: 'gpt-5-mini' }],
    stream: async (model) => model.provider === 'grace'
      ? failure('boom')
      : ok(),
  });
  assert.equal(run.calls.stream.length, 1);
  assert.equal(run.calls.stream[0].model.id, 'gpt-5-mini');
  assert.equal(run.sessionName, 'Fix flaky powerbar test');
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

test('a reply cut off by the token limit still donates its title', async () => {
  const run = await load({ titleModels: ['grace'] }, {
    models: [{ provider: 'grace', id: 'Qwen/thinker' }],
    stream: async () => ({ stopReason: 'length', content: [{ type: 'text', text: '\n\n{"isNewTopic": true, "title": "Cache discovered models per provider' }] }),
  });
  assert.equal(run.calls.stream.length, 1);
  assert.equal(run.sessionName, 'Cache discovered models per provider');
  run.close();
});

test('/session-rename models reports the chosen model, its route and what the provider reported', async () => {
  const run = await load({
    titleModels: ['grace', { provider: 'copilot', id: 'gpt-5-mini', thinking: 'low' }, { provider: 'gone' }],
    providerModelOrder: { grace: [{ id: 'Qwen/*', thinking: 'low' }] },
  }, {
    models: [{ provider: 'grace', id: 'Qwen/two' }, { provider: 'copilot', id: 'gpt-5-mini' }],
  });
  run.notifications.length = 0;
  await run.commands.get('session-rename')('models', run.ctx);
  const text = run.notifications.map((n) => n.message).join('\n');
  assert.match(text, /grace\/Qwen\/two\s+via=registry\s+thinking=low\s+rule=match\s+served=Qwen\/two/);
  assert.match(text, /copilot\/gpt-5-mini\s+via=registry\s+thinking=low/);
  assert.match(text, /gone\s+skipped: gone reports no models and has no baseUrl to query/);
  run.close();
});
