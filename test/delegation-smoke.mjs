// Offline Pi + real pi-subagents, with loopback-only simulated providers and disposable agents.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
const packages = process.env.PI_POLICY_PACKAGES || join(homedir(), ".pi/agent/npm/node_modules/@adix7");
const plugin = join(packages, "pi-subagents");
const profiles = join(packages, "pi-tool-profiles");
const dir = mkdtempSync(join(tmpdir(), "pi-delegate-"));
const requests = [];
const leafModels = [];
let params;
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const data = JSON.parse(body);
  requests.push(data.model);
  if (!data.tools?.some((t) => t.function?.name === "subagent")) leafModels.push(data.model);
  const nested =
    params.agent === "coordinator" &&
    data.model === "terra" &&
    requests.filter((m) => m === "terra").length === 1;
  const launch = requests.length === 1 || nested;
  const wait = params.async && data.messages.at(-1)?.tool_call_id === "launch";
  const call = launch || wait;
  const delta = call
    ? {
        tool_calls: [
          {
            index: 0,
            id: wait ? "wait" : "launch",
            type: "function",
            function: {
              name: wait ? "subagent_wait" : "subagent",
              arguments: JSON.stringify(
                wait
                  ? { all: true, timeoutMs: 15000 }
                  : nested
                    ? { agent: "checker", task: "answer briefly", model: "mock/sol", async: false }
                    : params,
              ),
            },
          },
        ],
      }
    : { content: "finished" };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const [part, stop] of [
    [{ role: "assistant", ...delta }, null],
    [{}, call ? "tool_calls" : "stop"],
  ]) {
    res.write(
      `data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: data.model, choices: [{ index: 0, delta: part, finish_reason: stop }] })}\n\n`,
    );
  }
  res.end("data: [DONE]\n\n");
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
try {
  const save = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value));
  const provider = (...ids) => ({
    api: "openai-completions",
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "mock",
    models: ids.map((id) => ({ id, name: id, contextWindow: 64000, maxTokens: 4096 })),
  });
  save("models.json", { providers: { mock: provider("sol", "terra", "astra"), other: provider("foreign") } });
  save("tool-profiles.json", {
    delegation: {
      policy: {
        sameProvider: true,
        onViolation: "inherit",
        providers: {
          mock: {
            fallbackTier: "sol",
            tiers: ["terra", "sol", "astra"].map((name) => ({ name, models: [name] })),
          },
        },
      },
    },
  });
  mkdirSync(join(dir, "agents"));
  writeFileSync(
    join(dir, "agents/checker.md"),
    "---\nname: checker\ndescription: offline check\ntools: read\n---\nAnswer briefly.",
  );
  writeFileSync(
    join(dir, "agents/coordinator.md"),
    "---\nname: coordinator\ndescription: nested fixture\ntools: subagent, read\nallowedAgents: checker\n---\nDelegate to checker.",
  );
  const args = [
    "--offline",
    "-ne",
    "-nc",
    "-e",
    resolve(import.meta.dirname, "../packages/pi-context-management"),
    "-e",
    profiles,
    "-e",
    plugin,
    "--model",
    "mock/sol",
    "-p",
    "test",
  ];
  const task = { agent: "checker", task: "reply finished" };
  for (const [i, [input, expected, clamps]] of [
    [{ ...task, model: "mock/astra" }, ["sol"], 1],
    [{ ...task, model: "mock/terra" }, ["terra"], 0],
    [{ ...task, model: "other/foreign" }, ["sol"], 1],
    [
      {
        tasks: [
          { ...task, model: "mock/astra" },
          { ...task, model: "mock/terra" },
        ],
      },
      ["sol", "terra"],
      1,
    ],
    [{ ...task, model: "mock/astra", async: true }, ["sol"], 1],
    [{ ...task, agent: "coordinator", model: "mock/terra" }, ["terra"], 0],
    [{ ...task, agent: "coordinator", model: "mock/terra", async: true }, ["terra"], 0],
  ].entries()) {
    requests.length = 0;
    leafModels.length = 0;
    params = { async: false, ...input };
    const sessionDir = join(dir, `sessions-${i}`);
    const proc = promisify(execFile)("pi", [...args, "--session-dir", sessionDir], {
      cwd: dir,
      env: { HOME: dir, PI_CODING_AGENT_DIR: dir, PATH: process.env.PATH },
      timeout: 25000,
    });
    proc.child.stdin.end();
    const { stderr } = await proc;
    const file = readdirSync(sessionDir).find((f) => f.endsWith(".jsonl"));
    const rows = readFileSync(join(sessionDir, file), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const result = rows.find((r) => r.message?.role === "toolResult")?.message;
    assert.deepEqual(
      leafModels.sort(),
      expected,
      `${requests} ${stderr} ${result?.content?.[0]?.text?.slice(0, 450)}`,
    );
    assert.equal(rows.filter((r) => r.customType === "delegation-clamp").length, clamps);
    console.log(`Case ${i + 1}: ${requests.join(" → ")}`);
  }
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true });
}
