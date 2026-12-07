// manual, network: drives the extension against the real grace vLLM endpoint. Not part of npm test.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { createJiti } from 'jiti';
const ENTRY = new URL('../packages/pi-session-rename/index.ts', import.meta.url);
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-live-'));
fs.mkdirSync(path.join(agentDir, 'extensions'), { recursive: true });
fs.writeFileSync(path.join(agentDir, 'extensions', 'session-rename.json'), JSON.stringify({
  titleModels: [{ provider: 'grace' }, { provider: 'copilot', id: 'gpt-5-mini', thinking: 'low' }],
  providerModelOrder: { grace: [{ id: 'Qwen/*', thinking: 'medium' }, { id: '*', thinking: 'off' }] },
  timeoutSeconds: 25, discoveryTimeoutSeconds: 5,
}, null, 2));
process.env.PI_CODING_AGENT_DIR = agentDir;
const mod = await createJiti(import.meta.url, { moduleCache: false }).import(ENTRY.href);

const PROMPT = 'refactor the vllm model fetcher so it caches discovered models per provider';
const REPLY = 'the fetcher now keeps one entry per provider, refreshed on demand and invalidated when a model disappears';
const branch = [
  { type: 'message', message: { role: 'user', content: [{ type: 'text', text: PROMPT }] } },
  { type: 'message', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: REPLY }] } },
];

const calls = []; const hooks = new Map(); const notes = []; const statuses = []; let name; let cmd;
const pi = { on: (n, h) => hooks.set(n, h), registerCommand: (n, o) => { cmd = o.handler; }, getSessionName: () => name, setSessionName: (v) => { name = v; }, appendEntry: () => {} };
const ctx = { mode: 'tui', hasUI: true, sessionManager: { getHeader: () => undefined, getBranch: () => branch, getSessionFile: () => undefined }, ui: { notify: (m, t) => notes.push(`${t}: ${m}`), setWidget: (k, lines) => statuses.push(`${k}=${lines?.[0]}`) },
  modelRegistry: { getAll: () => [], find: () => undefined, hasConfiguredAuth: () => true, refresh: async () => ({}), getRegisteredProviderConfig: (p) => p === 'grace' ? { baseUrl: 'http://172.16.0.23:8000/v1' } : undefined,
    streamSimple: (model, c, o) => { calls.push(model.id); return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ isNewTopic: true, title: 'copilot fallback title' }) }] }) }; } } };
mod.default(pi);
await hooks.get('session_start')({}, ctx);
await hooks.get('input')({ text: PROMPT }, ctx);
await hooks.get('agent_end')({ messages: [] }, ctx);
for (let i = 0; i < 600 && name === undefined; i++) await new Promise(r => setTimeout(r, 20));
console.log('automatic:', { name, registryCalls: calls, notes, spinnerFrames: statuses.length, firstFrames: statuses.slice(0, 4) });
await cmd('models', ctx);
await cmd('now', ctx);
console.log('now:', { name, notes });
fs.rmSync(agentDir, { recursive: true, force: true });
