// Manual offline integration test: use installed Pi against a loopback-only fake provider.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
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
  const extensions = ["plan-custom", "model-instructions", "context-management", "session-analytics"].flatMap(
    (n) => ["-e", resolve(import.meta.dirname, `../packages/pi-${n}`)],
  );
  async function run(...flags) {
    requests.length = 0;
    const execution = promisify(execFile)(
      "pi",
      [
        "--offline",
        "--session",
        join(dir, `${flags.length}.jsonl`),
        "-ne",
        "-nc",
        ...extensions,
        "--model",
        "mock/test",
        ...flags,
        "-p",
        "test",
      ],
      { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: dir }, timeout: 20000 },
    );
    execution.child.stdin.end();
    const { stdout, stderr } = await execution;
    assert.match(stdout, /done/);
    assert.doesNotMatch(stderr, /error/i);
    const path = join(dir, `${flags.length}.jsonl`);
    const lines = (await readFile(path, "utf8")).split("\n");
    const responses = parse(lines, path).samples.filter((s) => s.counts.responses);
    assert.equal(responses.length, requests.length);
    assert.equal(responses.filter((s) => s.counts.snapshots).length, 1);
    for (const s of responses) {
      assert.equal(s.selected, "mock/test");
      assert.equal(s.context, "autonomous");
      assert.equal(s.meter, "true");
      assert.match(s.profile, /^test@/);
    }
    assert.doesNotMatch(JSON.stringify(requests), /analytics-harness|analytics-outcome/);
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
      return ["context_manage", { action: "archive", ids: [id ?? "missing"] }];
    },
    () => ["context_manage", { action: "restore", ids: [id ?? "missing"] }],
  ];
  await run();
  assert.equal(requests.length, 5);
  assert(id, JSON.stringify(requests[2].messages.at(-1)));
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /ctx ~/);
  assert(!JSON.stringify(requests[3].messages).includes(marker));
  assert(JSON.stringify(requests[4].messages).includes(marker));
  console.log("Pi CLI: planning, feedback, instructions, meter, archive and restore passed");
} finally {
  server.close();
  await rm(dir, { recursive: true, force: true });
}
