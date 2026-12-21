import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createJiti } from 'jiti';
import jjPowerbar from '../packages/jj-powerbar/jj-powerbar.ts';
import contextExtra from '../packages/powerbar-context-extra/powerbar-context-extra.ts';

function createHarness(initialTools = []) {
  const hooks = new Map();
  const commands = new Map();
  const updates = [];
  const appended = [];
  let tools = initialTools;
  let branch = [];
  const sessionManager = {
    getBranch: () => branch,
    getLeafId: () => branch.at(-1)?.id ?? null,
  };
  return {
    hooks, commands, updates, appended, sessionManager,
    setBranch: (next) => { branch = next; },
    pi: {
      on: (name, handler) => hooks.set(name, handler),
      registerCommand: (name, { handler }) => commands.set(name, handler),
      registerFlag() {},
      registerShortcut() {},
      getActiveTools: () => tools,
      setActiveTools: (names) => { tools = names; },
      appendEntry: (customType, data) => { appended.push({ type: 'custom', customType, data }); },
      getFlag: () => false,
      events: { emit: (name, data) => { if (name === 'powerbar:update') updates.push(data); } },
    },
    ctx: {
      hasUI: true,
      sessionManager,
      ui: { setStatus() {}, notify() {}, theme: { fg: (_color, text) => text } },
    },
  };
}

const planEnter = (strict = false) => ({
  type: 'custom_message',
  customType: strict ? 'plan-strict-mode-enter' : 'plan-mode-enter',
});
const planExit = () => ({ type: 'custom_message', customType: 'plan-mode-exit' });
const planSnapshot = (tools) => ({ type: 'custom', customType: 'plan-tools', data: { tools } });

const TOOLS = ['read', 'bash', 'edit', 'write', 'custom'];

test('shows jj change and bookmark, then falls back to the Git branch', async () => {
  const { pi, ctx, hooks, updates } = createHarness();
  let inJj = true;
  pi.exec = async (command, args) => {
    if (command === 'jj') {
      if (!inJj) return { code: 1, stdout: '' };
      return { code: 0, stdout: args.includes('closest_bookmark(@)') ? 'main' : 'abcdef' };
    }
    return { code: 0, stdout: args[0] === 'symbolic-ref' ? 'feature' : 'true' };
  };
  jjPowerbar(pi);
  await hooks.get('session_start')({}, ctx);
  assert.equal(updates.at(-1).text, 'ab • main');
  inJj = false;
  await hooks.get('turn_end')({}, ctx);
  assert.match(updates.at(-1).text, /feature$/);
});

test('updates and resets the context usage segment', async () => {
  const { pi, ctx, hooks, updates } = createHarness();
  ctx.getContextUsage = () => ({ tokens: 7200, contextWindow: 8000 });
  contextExtra(pi);
  await hooks.get('turn_end')({}, ctx);
  assert.deepEqual(updates.at(-1), {
    id: 'context-usage-extra', text: '', suffix: '90% 󰛡 7,200 / 8k', bar: 90, color: 'error',
  });
  await hooks.get('session_start')({}, ctx);
  assert.deepEqual(updates.at(-1), { id: 'context-usage-extra', text: undefined });
});

test('formats large context windows with M and trims trailing zeros', async () => {
  const { pi, ctx, hooks, updates } = createHarness();
  contextExtra(pi);
  for (const [window, label] of [
    [1_000_000, '1M'],
    [1_500_000, '1.5M'],
    [1_048_576, '1.05M'],
    [200_000, '200k'],
  ]) {
    ctx.getContextUsage = () => ({ tokens: 1000, contextWindow: window });
    await hooks.get('turn_end')({}, ctx);
    assert.match(updates.at(-1).suffix, new RegExp(`/ ${label}$`));
  }
});

async function loadPlanMode() {
  const jiti = createJiti(import.meta.url);
  return jiti.import('../packages/pi-plan-custom/index.ts', { default: true });
}

async function reminderHarness(patterns = 'grace/*', interval = '10') {
  const { registerPlanMode } = await createJiti(import.meta.url).import('../packages/pi-plan-custom/index.ts');
  const h = createHarness(TOOLS);
  registerPlanMode(h.pi, patterns, interval);
  h.ctx.model = { provider: 'grace', id: 'nvidia/Qwen3.8-Flash-Next-FP4-Local' };
  const run = (name, event = {}) => h.hooks.get(name)(event, h.ctx);
  const toggle = () => h.commands.get('plan')('', h.ctx);
  function reminder() {
    const messages = [{ role: 'system', content: 'base' }, { role: 'user', content: 'go' }];
    const output = run('context_with_system', { messages })?.messages ?? messages;
    assert.equal(messages.length, 2);
    const reminders = output.filter(m => m.sections?.plan_reminder);
    assert.ok(reminders.length <= 1);
    if (reminders.length) assert.equal(output.at(-1), reminders[0]);
    return reminders[0]?.sections.plan_reminder;
  }
  return { ...h, run, toggle, reminder };
}

test('reminders follow repeated toggles, not earlier approvals, without session entries', async () => {
  const h = await reminderHarness();
  assert.equal(h.reminder(), undefined);
  for (const mode of ['PLAN', 'EXECUTION', 'PLAN', 'EXECUTION', 'PLAN']) {
    await h.toggle();
    h.run('before_agent_start', { systemPromptOptions: { sections: {} } });
    assert.match(h.reminder(), new RegExp(`CURRENT MODE: ${mode}`));
    assert.equal(h.reminder(), undefined);
  }
  assert.equal(h.appended.length, 5);
  assert.equal(h.run('tool_call', { toolName: 'bash', input: { command: 'python3 -c "print(42)"' } }), undefined);
});

test('provider-aware rules support nested IDs, exclusions, re-inclusion and live switches', async () => {
  const h = await reminderHarness(['GRACE/*', '!grace/*qwen*', 'grace/nvidia/Qwen3.8-*', '*/special']);
  await h.toggle();
  assert.match(h.reminder(), /MODE: PLAN/);
  for (const [provider, id, expected] of [
    ['grace', 'Qwen3.7', false], ['other', 'nvidia/Qwen3.8-Flash', false],
    ['other', 'special', true], ['grace', 'other', true], ['grace_direct', 'other', false],
  ]) {
    h.ctx.model = { provider, id };
    assert.equal(Boolean(h.reminder()), expected);
  }
});

test('periodic reminders count assistant turns, reset on prompts and stop on exit', async () => {
  const h = await reminderHarness('grace/*, !grace/*opus*', '2');
  await h.toggle();
  assert.match(h.reminder(), /MODE: PLAN/);
  h.run('turn_end');
  assert.equal(h.reminder(), undefined);
  h.run('before_agent_start', { systemPromptOptions: { sections: {} } });
  assert.match(h.reminder(), /MODE: PLAN/);
  h.run('turn_end');
  assert.equal(h.reminder(), undefined);
  h.run('turn_end');
  assert.match(h.reminder(), /MODE: PLAN/);
  await h.toggle();
  assert.match(h.reminder(), /MODE: EXECUTION/);
  h.run('turn_end');
  h.run('turn_end');
  assert.equal(h.reminder(), undefined);
});

test('event-only reminders restore branch state and refresh after compaction', async () => {
  const h = await reminderHarness('*/*qwen*', 0);
  h.setBranch([planEnter(true)]);
  h.run('session_start', { reason: 'resume' });
  assert.match(h.reminder(), /MODE: PLAN/);
  for (let i = 0; i < 20; i++) h.run('turn_end');
  assert.equal(h.reminder(), undefined);
  h.run('session_compact');
  assert.match(h.reminder(), /MODE: PLAN/);
  h.setBranch([]);
  h.run('session_tree');
  assert.equal(h.reminder(), undefined);
});

test('both plan commands filter tools and restore the previous list', async () => {
  const planMode = await loadPlanMode();
  const { pi, ctx, commands } = createHarness(TOOLS);
  planMode(pi);
  for (const [command, expected] of [
    ['plan', ['read', 'bash', 'custom']],
    ['plan-strict', ['read', 'bash']],
  ]) {
    await commands.get(command)('', ctx);
    assert.deepEqual(pi.getActiveTools(), expected);
    await commands.get(command)('', ctx);
    assert.deepEqual(pi.getActiveTools(), TOOLS);
  }
});

test('entering plan snapshots the unfiltered tools into the session', async () => {
  const planMode = await loadPlanMode();
  const { pi, ctx, commands, appended } = createHarness(TOOLS);
  planMode(pi);
  await commands.get('plan')('', ctx);
  assert.deepEqual(appended, [{ type: 'custom', customType: 'plan-tools', data: { mode: 'plan', tools: TOOLS } }]);
});

test('/tree jump from a plan branch to an off branch restores write and edit', async () => {
  const planMode = await loadPlanMode();
  const planBranch = [planSnapshot(TOOLS), planEnter()];
  const offBranch = [planSnapshot(TOOLS), planEnter(), planExit()];

  const h = createHarness(TOOLS);
  planMode(h.pi);
  h.setBranch(planBranch);
  await h.hooks.get('session_start')({}, h.ctx);

  // Land on the plan branch: write/edit are gone.
  h.setBranch(planBranch);
  await h.hooks.get('session_tree')({}, h.ctx);
  assert.deepEqual(h.pi.getActiveTools(), ['read', 'bash', 'custom']);

  // Land on the off branch: full access comes back, not the filtered list.
  h.setBranch(offBranch);
  await h.hooks.get('session_tree')({}, h.ctx);
  assert.deepEqual(h.pi.getActiveTools(), TOOLS);
});

test('/tree jump from an off branch into a plan branch filters tools', async () => {
  const planMode = await loadPlanMode();
  const planBranch = [planEnter()];

  const h = createHarness(TOOLS);
  planMode(h.pi);
  h.setBranch([]);
  await h.hooks.get('session_start')({}, h.ctx);
  assert.deepEqual(h.pi.getActiveTools(), TOOLS);

  h.setBranch(planBranch);
  await h.hooks.get('session_tree')({}, h.ctx);
  assert.deepEqual(h.pi.getActiveTools(), ['read', 'bash', 'custom']);
  assert.equal(h.updates.at(-1).text, 'plan');

  h.setBranch([]);
  await h.hooks.get('session_tree')({}, h.ctx);
  assert.deepEqual(h.pi.getActiveTools(), TOOLS);
  assert.equal(h.updates.at(-1).text, undefined);
});

test('mode messages on a sibling branch do not leak into the active branch', async () => {
  const planMode = await loadPlanMode();
  const h = createHarness(TOOLS);
  h.pi.getEntries = () => [planEnter()];
  planMode(h.pi);
  h.setBranch([]);
  await h.hooks.get('session_start')({}, h.ctx);

  assert.deepEqual(h.pi.getActiveTools(), TOOLS);
  assert.equal(h.updates.at(-1).text, undefined);
});

test('restore falls back to the remembered list, never the filtered one', async () => {
  const planMode = await loadPlanMode();
  const h = createHarness(TOOLS);
  planMode(h.pi);
  h.setBranch([planEnter()]);
  await h.hooks.get('session_start')({}, h.ctx);
  assert.deepEqual(h.pi.getActiveTools(), ['read', 'bash', 'custom']);

  // Landing on an off branch whose entries carry no snapshot at all.
  h.setBranch([planEnter(), planExit()]);
  await h.hooks.get('session_tree')({}, h.ctx);
  assert.deepEqual(h.pi.getActiveTools(), TOOLS);
});

test('repeated jumps onto the same snapshot-less plan branch append one entry', async () => {
  const planMode = await loadPlanMode();
  const planBranch = [{ id: 'p1', ...planEnter() }];
  const h = createHarness(TOOLS);
  planMode(h.pi);
  h.setBranch([]);
  await h.hooks.get('session_start')({}, h.ctx);

  h.setBranch(planBranch);
  for (let i = 0; i < 3; i++) await h.hooks.get('session_tree')({}, h.ctx);
  assert.equal(h.appended.length, 1);
  assert.deepEqual(h.pi.getActiveTools(), ['read', 'bash', 'custom']);
});

test('a jumped-to branch does not get a duplicate mode message', async () => {
  const planMode = await loadPlanMode();
  const h = createHarness(TOOLS);
  planMode(h.pi);
  h.setBranch([]);
  await h.hooks.get('session_start')({}, h.ctx);

  h.setBranch([planEnter()]);
  await h.hooks.get('session_tree')({}, h.ctx);
  const event = { systemPromptOptions: { sections: {} } };
  assert.equal(await h.hooks.get('before_agent_start')(event, h.ctx), undefined);
  assert.match(event.systemPromptOptions.sections.plan_mode, /never execute/);
  h.setBranch([planEnter(), planExit()]);
  await h.hooks.get('session_tree')({}, h.ctx);
  assert.equal(await h.hooks.get('before_agent_start')(event, h.ctx), undefined);
  assert.deepEqual(event.systemPromptOptions.sections, {});
});
