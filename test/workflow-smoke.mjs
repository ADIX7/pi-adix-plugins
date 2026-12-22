// Manual offline integration test: use installed Pi against a loopback-only fake provider.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "../packages/pi-session-analytics/history.ts";
import { promisify } from "node:util";

const dir = await mkdtemp(join(tmpdir(), "adix-smoke-"));
const requests = [];
let calls = [];
const server = createServer(async (req, res) => {
  let data = "";
  for await (const chunk of req) data += chunk;
  const body = JSON.parse(data);
  requests.push(body);
  const call = calls.shift()?.(body);
  const delta = call
    ? {
        tool_calls: [
          {
            index: 0,
            id: `call_${requests.length}`,
            type: "function",
            function: { name: call[0], arguments: JSON.stringify(call[1]) },
          },
        ],
      }
    : { content: "done" };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const [content, finish_reason] of [
    [{ role: "assistant", ...delta }, null],
    [{}, call ? "tool_calls" : "stop"],
  ]) {
    res.write(
      `data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", model: "test", created: 1, choices: [{ index: 0, delta: content, finish_reason }] })}\n\n`,
    );
  }
  const usage = {
    prompt_tokens: 2000,
    completion_tokens: 10,
    total_tokens: 2010,
    prompt_tokens_details: { cached_tokens: requests.length === 5 ? 800 : 1900 },
  };
  res.write(`data: ${JSON.stringify({ id: "chatcmpl-test", model: "test", choices: [], usage })}\n\n`);
  res.end("data: [DONE]\n\n");
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
try {
  const save = (name, obj) => writeFile(join(dir, name), JSON.stringify(obj));
  await save("models.json", {
    providers: {
      mock: {
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        apiKey: "test-only",
        models: [{ id: "test", name: "test", contextWindow: 32000, maxTokens: 4096 }],
      },
    },
  });
  await save("context-management.json", { default: { mode: "autonomous" } });
  await save("model-instructions.json", {
    defaultProfile: "test",
    profiles: { test: { instructions: ["profile-marker"] } },
  });
  const extensions = [
    "plan-custom",
    "model-instructions",
    "context-management",
    "session-analytics",
    "tool-profiles",
  ].flatMap((n) => ["-e", resolve(import.meta.dirname, `../packages/pi-${n}`)]);
  let instructionProfile = "test";
  let profile = "standard",
    runId = 0,
    resume = false;
  async function run(...flags) {
    requests.length = 0;
    if (!resume) runId++;
    const sessionDir = join(dir, `sessions-${runId}`);
    const execution = promisify(execFile)(
      "pi",
      [
        "--offline",
        "--session-dir",
        sessionDir,
        ...(resume ? ["--continue"] : []),
        "-ne",
        ...(instructionProfile === "test" ? ["-nc"] : []),
        ...extensions,
        "--tools",
        "read,bash,edit,write,grep,find,ls,context_manage,profile_search,subagent,subagent_agents,subagent_wait,subagent_stop,subagent_reply,subagent_workflow",
        "--model",
        "mock/test",
        ...flags,
        "-p",
        "test",
      ],
      {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir, PI_TOOL_PROFILE: profile },
        timeout: 20000,
      },
    );
    execution.child.stdin.end();
    const { stdout, stderr } = await execution;
    assert.match(stdout, /done/);
    assert.doesNotMatch(stderr, /error/i);
    const files = (await readdir(sessionDir)).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const path = join(sessionDir, files[0]);
    const lines = (await readFile(path, "utf8")).split("\n");
    const samples = parse(lines, path).samples;
    if (calls.length === 0 && requests.some((r) => JSON.stringify(r.messages).includes("fixture-child"))) {
      assert.equal(samples.filter((s) => s.counts.children).length, 1);
      assert.doesNotMatch(JSON.stringify(requests), /context-delegation/);
    }
    const all = samples.filter((s) => s.counts.responses);
    if (resume) assert(all.length > requests.length);
    const responses = resume ? all.slice(-requests.length) : all;
    assert.equal(responses.length, requests.length);
    assert.equal(responses.filter((s) => s.counts.snapshots).length, 1);
    for (const s of responses) {
      assert.equal(s.selected, "mock/test");
      assert.equal(s.context, "autonomous");
      assert.equal(s.meter, "true");
      assert.equal(s.profile.split("@")[0], instructionProfile);
    }
    assert.doesNotMatch(JSON.stringify(requests), /analytics-harness|analytics-outcome|context-run-summary/);
    assert(!lines.some((line) => line.includes('"customType":"context-run-summary"')));
    assert.equal(responses[0].counts.initialTools, requests[0].tools.length);
    return responses;
  }
  calls = [() => ["edit", {}]];
  await run("--plan");
  const tools = requests[0].tools.map((t) => t.function.name);
  assert(tools.includes("bash") && !tools.includes("edit") && !tools.includes("write"));
  for (const r of requests) {
    assert.match(JSON.stringify(r.messages), /profile-marker/);
    assert.match(JSON.stringify(r.messages), /PLAN MODE ACTIVE/);
  }
  assert.match(JSON.stringify(requests[1].messages), /Record the requested change/);
  let id;
  const marker = "abc".repeat(160);
  await writeFile(join(dir, "test.txt"), marker);
  calls = [
    () => ["read", { path: "test.txt" }],
    () => ["context_manage", { action: "inspect" }],
    (r) => {
      id = JSON.stringify(r.messages.at(-1)).match(/([a-f0-9]{8}) \| read \|/)?.[1];
      return ["context_manage", { action: "inspect", preview: "archive", ids: [id ?? "missing"] }];
    },
    () => ["context_manage", { action: "archive", ids: [id ?? "missing"] }],
    () => ["context_manage", { action: "restore", ids: [id ?? "missing"] }],
  ];
  const memory = await run();
  assert.equal(requests.length, 6);
  assert(id, JSON.stringify(requests[2].messages.at(-1)));
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /ctx ~.*out 10\]/);
  assert.match(JSON.stringify(requests[2].messages.at(-1)), /out 20\]/);
  assert.match(JSON.stringify(requests[3].messages.at(-1)), /Preview only.*affected suffix/);
  assert(JSON.stringify(requests[3].messages).includes(marker));
  assert(!JSON.stringify(requests[4].messages).includes(marker));
  assert(JSON.stringify(requests[5].messages).includes(marker));
  assert.equal(memory[4].counts.cachePairs, 1);
  assert.equal(memory[4].counts.cacheReadDelta, -1100);
  assert.equal(memory[5].counts.cacheReadDelta, 1100);
  assert.doesNotMatch(JSON.stringify(requests), /context-cache-estimate/);
  const names = (i) => requests[i].tools.map((t) => t.function.name);
  const size = () => JSON.stringify(requests[0].tools).length;
  const standard = size();
  assert(names(0).includes("ls") && !names(0).includes("profile_search"));
  profile = "lean";
  calls = [() => ["profile_search", { query: "ls" }], () => ["ls", { path: "." }]];
  const lean = await run();
  assert.equal(lean[0].loadout, "lean");
  assert(names(0).includes("profile_search") && !names(0).includes("ls"));
  assert(names(1).includes("ls"));
  assert.notEqual(lean[0].schema, lean[1].schema);
  assert.match(JSON.stringify(requests[2].messages.at(-1)), /test\.txt/);
  assert(size() < standard);
  console.log(`Initial tool schema characters: standard ${standard}, lean ${size()}`);
  resume = true;
  const resumed = await run();
  assert.equal(resumed[0].schema, lean[0].schema);
  assert(!names(0).includes("ls"));
  resume = false;
  profile = "shell-first";
  const shell = await run();
  assert.equal(shell[0].loadout, "shell-first");
  for (const name of ["read", "bash", "edit", "write", "profile_search", "context_manage"])
    assert(names(0).includes(name));
  await run("--plan");
  assert(!names(0).includes("write") && !names(0).includes("edit"));
  const strict = await run("--plan-strict");
  assert.equal(strict[0].loadout, "standard");
  assert(!names(0).includes("profile_search") && names(0).includes("ls"));
  // Paired prompt trial: fixed tools and project rules, only the optional section changes.
  profile = "standard";
  const profiles = {
    balanced: {
      instructions: [
        "Prefer simple solutions consistent with the project. Verify the requested behavior, not just compilation.",
      ],
    },
    outcome: { instructions: ["Follow project conventions. Verify the requested behavior."] },
  };
  await writeFile(join(dir, "AGENTS.md"), "Use jj noninteractively. Manage links only with Alma.");
  const snapshots = [];
  const prompts = [];
  for (instructionProfile of ["balanced", "outcome"]) {
    await save("model-instructions.json", { defaultProfile: instructionProfile, profiles });
    calls = [
      () => ["edit", { path: "test.txt", edits: [{ oldText: "not present", newText: "changed" }] }],
      () => ["read", { path: "missing.txt" }],
    ];
    const [reply] = await run();
    snapshots.push(reply);
    const prompt = JSON.stringify(requests[0].messages);
    assert.match(prompt, /Use jj noninteractively. Manage links only with Alma/);
    const instruction = profiles[instructionProfile].instructions[0];
    assert(prompt.includes(instruction));
    prompts.push(prompt.replace(instruction, "<trial>"));
    assert.match(JSON.stringify(requests[1].messages.at(-1)), /Could not find/);
    assert.match(JSON.stringify(requests[2].messages.at(-1)), /ENOENT|not found/i);
    assert.equal(await readFile(join(dir, "test.txt"), "utf8"), marker);
  }
  const [balanced, outcome] = snapshots;
  assert.equal(prompts[0], prompts[1], "Only optional model guidance may differ");
  assert.equal(balanced.schema, outcome.schema);
  assert(balanced.counts["section:project_context"] > 0);
  assert.equal(balanced.counts.descriptionChars, outcome.counts.descriptionChars);
  const delta = balanced.counts.initialPrompt - outcome.counts.initialPrompt;
  assert(delta > 0);
  assert.equal(
    delta,
    balanced.counts["section:model_instructions"] - outcome.counts["section:model_instructions"],
  );
  console.log(`Balanced → outcome: ${delta} fewer prompt characters, identical tool schema`);
  // Fake launch and management tools: exercise real Pi loadouts without starting any children.
  const fake = join(dir, "fake-children.ts");
  await writeFile(
    fake,
    `export default function(pi) {
    for (const name of ['subagent','subagent_agents','subagent_wait','subagent_stop','subagent_reply','subagent_workflow']) {
      pi.registerTool({name,label:name,description:'upstream '+name,parameters:{type:'object',properties:{}},
        async execute() {return {content:[{type:'text',text:'fixture-child '+name}],details:name==='subagent'?{runId:'test',results:[{agent:'scout',index:0,exitCode:0,usage:{turns:2,output:45}}]}:{}}}
      });
    }
  }`,
  );
  extensions.push("-e", fake);
  const [baseline] = await run();
  await save("tool-profiles.json", { delegation: { guidance: "aware" } });
  const [aware] = await run();
  assert.equal(aware.counts.initialTools, baseline.counts.initialTools);
  const added = aware.counts.descriptionChars - baseline.counts.descriptionChars;
  assert(added > 0 && added < 90);
  await save("tool-profiles.json", { delegation: { visibility: "progressive", guidance: "aware" } });
  calls = [() => ["subagent", {}], () => ["subagent_wait", {}]];
  await run();
  assert(names(0).includes("subagent_agents") && !names(0).includes("subagent_wait"));
  assert.match(
    requests[0].tools.find((t) => t.function.name === "subagent").function.description,
    /^Useful .*upstream subagent$/,
  );
  for (const name of ["subagent_wait", "subagent_stop", "subagent_reply"]) assert(names(1).includes(name));
  assert.match(JSON.stringify(requests[2].messages.at(-1)), /fixture-child subagent_wait/);
  console.log(`Delegation guidance adds ${added} characters; management reveal and wait passed`);
  console.log("Pi CLI: planning, feedback, instructions, meter, archive, restore and discovery passed");
} finally {
  server.close();
  await rm(dir, { recursive: true, force: true });
}
