import assert from 'node:assert/strict';
import { test } from 'node:test';
import createExtension, { latestContinuity, segmentFor } from '../packages/pi-session-continuity/index.ts';

// Each harness is one extension instance, and every instance installs an exit hook
// until its session is replaced; the per-process listener cap is a leak warning meant
// for long-lived code.
process.setMaxListeners(0);

function createHarness({ mode = 'tui', entries = [] } = {}) {
  const hooks = new Map();
  const commands = new Map();
  const appended = [];
  const updates = [];
  const notifications = [];
  // pi invalidates the runtime of an instance whose session was replaced: from then on
  // every transcript write and every event emit through it throws.
  const broken = { append: false, emit: false };
  return {
    appended,
    updates,
    notifications,
    commands,
    broken,
    stale() {
      broken.append = true;
      broken.emit = true;
    },
    pi: {
      on: (name, handler) => hooks.set(name, handler),
      registerCommand: (name, { handler }) => commands.set(name, handler),
      appendEntry: (customType, data) => {
        if (broken.append) throw new Error('stale runtime cannot write the transcript');
        appended.push({ type: 'custom', customType, data });
      },
      events: {
        emit: (name, data) => {
          if (broken.emit) throw new Error('stale runtime cannot emit');
          if (name === 'powerbar:update') updates.push(data);
        },
      },
    },
    ctx: {
      mode,
      sessionManager: {
        getEntries: () => entries,
        getSessionFile: () => '/home/adam/.pi/agent/sessions/--repo--/session.jsonl',
      },
      ui: { notify: (message) => notifications.push(message) },
    },
    hooks,
  };
}

/** Instantiate one extension and hand back the exit hook it installed. */
function launch(harness) {
  const before = new Set(process.listeners('exit'));
  createExtension(harness.pi);
  return process.listeners('exit').filter((listener) => !before.has(listener));
}

const record = (status, tbc, at) => ({
  type: 'custom',
  customType: 'adix-session-continuity',
  timestamp: at,
  data: { status, tbc, at },
});

test('a session starts as not done and announces the segment', async () => {
  const { pi, ctx, hooks, appended, updates } = createHarness();
  createExtension(pi);
  await hooks.get('session_start')({ reason: 'startup' }, ctx);

  assert.equal(appended.length, 1);
  assert.equal(appended[0].data.status, 'in_progress');
  assert.equal(appended[0].data.tbc, false);
  assert.equal(appended[0].data.reason, 'startup');
  assert.equal(updates.at(-1).text, '⚠ open');
});

test('headless runs are not tracked', async () => {
  const { pi, ctx, hooks, appended } = createHarness({ mode: 'print' });
  createExtension(pi);
  await hooks.get('session_start')({ reason: 'startup' }, ctx);
  await hooks.get('session_shutdown')({ reason: 'quit' }, ctx);

  assert.deepEqual(appended, []);
});

test('a clean quit closes the session, a reload does not', async () => {
  const reload = createHarness();
  createExtension(reload.pi);
  await reload.hooks.get('session_start')({ reason: 'startup' }, reload.ctx);
  await reload.hooks.get('session_shutdown')({ reason: 'reload' }, reload.ctx);
  assert.equal(reload.appended.at(-1).data.status, 'in_progress');

  const quit = createHarness();
  createExtension(quit.pi);
  await quit.hooks.get('session_start')({ reason: 'startup' }, quit.ctx);
  await quit.hooks.get('session_shutdown')({ reason: 'quit' }, quit.ctx);
  await quit.hooks.get('session_shutdown')({ reason: 'quit' }, quit.ctx);
  assert.equal(quit.appended.at(-1).data.status, 'done');
  assert.equal(quit.appended.filter((e) => e.data.status === 'done').length, 1, 'one closing write only');
});

test('an instance whose session was replaced goes silent and drops its exit hook', async () => {
  for (const reason of ['reload', 'new', 'resume', 'fork']) {
    const h = createHarness();
    const exitHooks = launch(h);
    assert.equal(exitHooks.length, 1, 'one exit hook per instance');
    const exitHook = exitHooks[0];

    await h.hooks.get('session_start')({ reason: 'startup' }, h.ctx);
    const before = h.appended.length;

    await h.hooks.get('session_shutdown')({ reason }, h.ctx);
    h.stale();

    assert.doesNotThrow(() => exitHook.call(process), `${reason}: no stale-ctx throw at exit`);
    assert.equal(h.appended.length, before, `${reason}: a detached instance writes nothing`);
    assert.equal(
      process.listeners('exit').includes(exitHook),
      false,
      `${reason}: its exit hook is uninstalled`,
    );
  }
});

test('a clean quit also leaves no exit hook behind', async () => {
  const h = createHarness();
  const [exitHook] = launch(h);
  await h.hooks.get('session_start')({ reason: 'startup' }, h.ctx);
  await h.hooks.get('session_shutdown')({ reason: 'quit' }, h.ctx);

  assert.equal(process.listeners('exit').includes(exitHook), false);
  h.stale();
  assert.doesNotThrow(() => exitHook.call(process));
});

test('a powerbar failure cannot lose the closing write', async () => {
  const h = createHarness();
  launch(h);
  await h.hooks.get('session_start')({ reason: 'startup' }, h.ctx);
  h.broken.emit = true;

  await assert.doesNotReject(() => h.hooks.get('session_shutdown')({ reason: 'quit' }, h.ctx));
  assert.equal(h.appended.at(-1).data.status, 'done');
});

test('a write the transcript refused is not recorded as done', async () => {
  const h = createHarness();
  launch(h);
  await h.hooks.get('session_start')({ reason: 'startup' }, h.ctx);

  h.broken.append = true;
  await h.commands.get('done')('', h.ctx);
  assert.equal(h.appended.at(-1).data.status, 'in_progress', 'the failed write is not recorded');

  h.broken.append = false;
  await h.commands.get('done')('', h.ctx);
  assert.equal(h.appended.at(-1).data.status, 'done', 'the retry is not swallowed by the dedup key');
});

test('resuming spends the to-be-continued marker, closing keeps it', async () => {
  const { pi, ctx, hooks, appended, commands: registered } = createHarness();
  createExtension(pi);
  await hooks.get('session_start')({ reason: 'resume' }, ctx);
  await registered.get('tbc-on')('', ctx);
  await hooks.get('session_shutdown')({ reason: 'quit' }, ctx);

  assert.equal(appended.at(-2).data.tbc, true);
  assert.equal(appended.at(-2).data.status, 'in_progress');
  assert.equal(appended.at(-1).data.tbc, true, 'TBC survives a clean exit');
  assert.equal(appended.at(-1).data.status, 'done');

  const reopened = createHarness({ entries: [appended.at(-1)] });
  createExtension(reopened.pi);
  await reopened.hooks.get('session_start')({ reason: 'resume' }, reopened.ctx);
  assert.equal(reopened.appended.at(-1).data.tbc, false);
  assert.equal(reopened.appended.at(-1).data.status, 'in_progress');
});

test('a reload rebuilds state without rewriting it', async () => {
  const entries = [record('in_progress', true, '2026-12-08T08:00:00.000Z')];
  const { pi, ctx, hooks, appended, updates } = createHarness({ entries });
  createExtension(pi);
  await hooks.get('session_start')({ reason: 'reload' }, ctx);

  assert.deepEqual(appended, []);
  assert.equal(updates.at(-1).text, '⏳ TBC');
});

test('a session started before the extension is adopted on /reload', async () => {
  const { pi, ctx, hooks, appended } = createHarness({ entries: [] });
  createExtension(pi);
  await hooks.get('session_start')({ reason: 'reload' }, ctx);

  assert.equal(appended.length, 1);
  assert.equal(appended[0].data.reason, 'reload');
  assert.equal(appended[0].data.status, 'in_progress');
});

test('a command adopts an untracked session instead of dropping the marker', async () => {
  const { pi, ctx, appended, commands: registered } = createHarness();
  createExtension(pi);
  await registered.get('tbc')('', ctx);

  assert.ok(appended.some((e) => e.data.reason === 'command' && e.data.tbc === true));
});

test('asking for the state the session already has writes nothing new', async () => {
  const { pi, ctx, hooks, appended, commands: registered } = createHarness();
  createExtension(pi);
  await hooks.get('session_start')({ reason: 'startup' }, ctx);
  const before = appended.length;

  await registered.get('wip')('', ctx);
  await registered.get('wip')('', ctx);
  assert.equal(appended.length, before, 'no duplicate in_progress records');

  await registered.get('tbc-on')('', ctx);
  assert.equal(appended.length, before + 1, 'a real change does append');
});

test('/tbc toggles, /done and /wip override by hand', async () => {
  const { pi, ctx, hooks, appended, commands: registered } = createHarness();
  createExtension(pi);
  await hooks.get('session_start')({ reason: 'startup' }, ctx);
  const run = (name) => registered.get(name)('', ctx);

  await run('tbc');
  assert.equal(appended.at(-1).data.tbc, true);
  await run('tbc');
  assert.equal(appended.at(-1).data.tbc, false);
  await run('tbc-on');
  await run('done');
  assert.equal(appended.at(-1).data.status, 'done');
  assert.equal(appended.at(-1).data.tbc, true);
  await hooks.get('session_shutdown')({ reason: 'quit' }, ctx);
  assert.equal(appended.filter((e) => e.data.status === 'done').length, 1, '/done already closed it');

  await run('wip');
  assert.equal(appended.at(-1).data.status, 'in_progress');
});

test('the newest record wins wherever it sits, unknown state counts as open', () => {
  const closed = record('done', false, '2026-12-08T10:00:00.000Z');
  const opened = record('in_progress', false, '2026-12-08T09:00:00.000Z');
  assert.deepEqual(latestContinuity([closed, opened]), { status: 'done', tbc: false });
  assert.deepEqual(latestContinuity([opened, closed]), { status: 'done', tbc: false });
  assert.deepEqual(latestContinuity([]), { status: 'in_progress', tbc: false });
  assert.deepEqual(
    latestContinuity([{ type: 'custom', customType: 'plan-tools', data: { tools: [] } }, closed]),
    { status: 'done', tbc: false },
  );
  assert.deepEqual(segmentFor({ status: 'done', tbc: true }).text, '⏳ TBC');
});
