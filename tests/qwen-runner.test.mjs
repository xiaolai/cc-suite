import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";

import { cleanupDir, makeTempDir } from "./helpers.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER = path.join(PLUGIN_ROOT, "scripts", "qwen-runner.mjs");
const PREFLIGHT = path.join(PLUGIN_ROOT, "scripts", "qwen-preflight.sh");

const FAKE_QWEN = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.FAKE_QWEN_ARGS_FILE) {
  fs.writeFileSync(process.env.FAKE_QWEN_ARGS_FILE, JSON.stringify(args));
}
if (args.includes("--version")) {
  process.stdout.write((process.env.FAKE_QWEN_VERSION || "0.21.0") + "\\n");
  process.exit(0);
}
const mode = process.env.FAKE_QWEN_MODE || "normal";
function findTarget(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const candidate = require("node:path").join(root, entry.name);
    if (entry.isDirectory()) {
      const nested = findTarget(candidate);
      if (nested) return nested;
    } else if (entry.isFile()) {
      return candidate;
    }
  }
  return null;
}
const target = findTarget(process.cwd());
const resumed = args.includes("--resume");
const session = "fake-qwen-session";
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const excludes = args[args.indexOf("--exclude-tools") + 1]?.split(",") || [];
const tools = excludes.includes("read_file") ? [] : ["read_file"];
if (mode === "unexpected-init-tool") tools.push("agent");
if (process.env.FAKE_QWEN_CWD_FILE) {
  fs.writeFileSync(process.env.FAKE_QWEN_CWD_FILE, process.cwd());
}
if (process.env.FAKE_QWEN_PID_FILE) {
  fs.writeFileSync(process.env.FAKE_QWEN_PID_FILE, String(process.pid));
}
emit({
  type: "system",
  subtype: "init",
  session_id: session,
  permission_mode: "plan",
  tools,
  mcp_servers: [],
});
if (mode === "timeout-resume" && !resumed) {
  process.stdout.write('{"type":"assistant"');
  setInterval(() => {}, 1000);
} else if (mode === "signal-hang") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
} else {
  if (mode === "malformed") {
    process.stdout.write("{bad json\\n");
    process.exit(0);
  }
  if (mode === "resume" && !resumed) {
    emit({ type: "assistant", session_id: session, message: { content: [{ type: "text", text: "partial" }] } });
    process.exit(0);
  }
  if (mode === "forbidden") {
    emit({ type: "assistant", session_id: session, message: { content: [{ type: "tool_use", id: "t1", name: "agent", input: { prompt: "delegate" } }] } });
    process.exit(0);
  }
  if (mode === "wrong-target") {
    emit({ type: "assistant", session_id: session, message: { content: [{ type: "tool_use", id: "t1", name: "read_file", input: { file_path: target + ".other" } }] } });
    process.exit(0);
  }
  if (mode === "read" || mode === "mutate") {
    emit({ type: "assistant", session_id: session, message: { content: [{ type: "tool_use", id: "t1", name: "read_file", input: { file_path: target } }] } });
    emit({ type: "tool_result", session_id: session, tool_use_id: "t1" });
  }
  if (mode === "mutate") {
    fs.chmodSync(target, 0o600);
    fs.appendFileSync(target, "changed\\n");
  }
  emit({ type: "assistant", session_id: session, message: { content: [{ type: "text", text: resumed ? "resumed review" : "review" }] } });
  if (mode === "terminal-error") {
    emit({ type: "result", subtype: "error", session_id: session, is_error: true, result: "provider failed" });
    process.exit(0);
  }
  if (mode === "empty") {
    emit({ type: "result", subtype: "success", session_id: session, is_error: false, result: "" });
    process.exit(0);
  }
  emit({ type: "result", subtype: "success", session_id: session, is_error: false, result: resumed ? "resumed review" : "review" });
  if (mode === "exit-mismatch") process.exitCode = 1;
}
`;

function setup() {
  const dir = makeTempDir("qwen-runner-");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const qwen = path.join(bin, "qwen");
  fs.writeFileSync(qwen, FAKE_QWEN, { mode: 0o755 });
  const target = path.join(dir, "draft.md");
  const argsFile = path.join(dir, "qwen-args.json");
  fs.writeFileSync(target, "unchanged\n");
  return { dir, bin, target, argsFile };
}

function runFake(mode, extraArgs = [], options = {}) {
  const fixture = setup();
  const args = [
    RUNNER,
    "--max-resumes", String(options.maxResumes ?? 0),
    "--attempt-timeout-ms", String(options.attemptTimeoutMs ?? 5000),
    "--idle-timeout-ms", String(options.idleTimeoutMs ?? 5000),
    "--timeout-ms", String(options.timeoutMs ?? 10000),
    ...extraArgs,
    "--",
    "Review the supplied material.",
  ];
  const result = spawnSync(process.execPath, args, {
    cwd: fixture.dir,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    env: {
      ...process.env,
      PATH: `${fixture.bin}${path.delimiter}${process.env.PATH}`,
      CLAUDE_PLUGIN_DATA: path.join(fixture.dir, "plugin-data"),
      FAKE_QWEN_MODE: mode,
      FAKE_QWEN_ARGS_FILE: fixture.argsFile,
    },
  });
  let output = null;
  if (result.stdout.trim()) output = JSON.parse(result.stdout.trim());
  return { ...fixture, result, output };
}

test("qwen runner accepts only a terminal success plus exit 0", () => {
  const run = runFake("normal");
  try {
    assert.equal(run.result.status, 0, JSON.stringify(run.output));
    assert.equal(run.output.status, "completed");
    assert.equal(run.output.rawOutput, "review");
    assert.equal(run.output.threadId, "fake-qwen-session");
    assert.equal(run.output.attempts.length, 1);
  } finally {
    cleanupDir(run.dir);
  }
});

test("qwen runner enforces sandbox and built-in budgets at the CLI boundary", () => {
  const run = runFake("read", ["--target", "draft.md"]);
  try {
    assert.equal(run.result.status, 0);
    const args = JSON.parse(fs.readFileSync(run.argsFile, "utf8"));
    assert.ok(args.includes("--safe-mode"));
    assert.ok(args.includes("--sandbox"));
    assert.deepEqual(args.slice(args.indexOf("--approval-mode"), args.indexOf("--approval-mode") + 2), [
      "--approval-mode",
      "plan",
    ]);
    assert.equal(args.includes("--core-tools"), false);
    const excluded = args[args.indexOf("--exclude-tools") + 1].split(",");
    assert.ok(excluded.includes("agent"));
    assert.ok(excluded.includes("get_goal"));
    assert.ok(excluded.includes("update_goal"));
    assert.ok(excluded.includes("run_shell_command"));
    assert.ok(excluded.includes("zoom_image"));
    assert.ok(excluded.includes("computer_use__click"));
    assert.equal(excluded.includes("read_file"), false);
    // qwen-code 0.24.x advertises these two in the Plan-mode init event; if
    // they are not excluded the exact-empty boundary check rejects the run
    // outright (PR #8), so the review lane fails closed on that version.
    assert.ok(excluded.includes("report_findings"));
    assert.ok(excluded.includes("tool_call"));
    assert.equal(args[args.indexOf("--max-tool-calls") + 1], "4");
    assert.equal(args[args.indexOf("--max-session-turns") + 1], "30");
    assert.match(args[args.indexOf("--max-wall-time") + 1], /^\d+s$/);
  } finally {
    cleanupDir(run.dir);
  }
});

test("prompt-only review gives Qwen a zero tool-call budget", () => {
  const run = runFake("normal");
  try {
    assert.equal(run.result.status, 0);
    const args = JSON.parse(fs.readFileSync(run.argsFile, "utf8"));
    assert.equal(args[args.indexOf("--max-tool-calls") + 1], "0");
    assert.equal(args.includes("--core-tools"), false);
    const excluded = args[args.indexOf("--exclude-tools") + 1].split(",");
    assert.ok(excluded.includes("read_file"));
  } finally {
    cleanupDir(run.dir);
  }
});

test("qwen runner resumes the same session after a missing result", () => {
  const run = runFake("resume", [], { maxResumes: 2 });
  try {
    assert.equal(run.result.status, 0);
    assert.equal(run.output.status, "completed");
    assert.equal(run.output.rawOutput, "resumed review");
    assert.equal(run.output.attempts.length, 2);
    assert.equal(run.output.attempts[0].errorCode, "missing_result");
    assert.equal(run.output.attempts[1].sessionId, "fake-qwen-session");
  } finally {
    cleanupDir(run.dir);
  }
});

test("a timeout with a truncated JSON line resumes instead of failing parsing", () => {
  const run = runFake("timeout-resume", [], {
    maxResumes: 1,
    attemptTimeoutMs: 2000,
    idleTimeoutMs: 500,
    timeoutMs: 5000,
  });
  try {
    assert.equal(run.result.status, 0, JSON.stringify(run.output));
    assert.equal(run.output.status, "completed");
    assert.equal(run.output.attempts.length, 2);
    assert.equal(run.output.attempts[0].outcome, "incomplete");
    assert.equal(run.output.attempts[0].errorCode, "attempt_timeout");
    assert.equal(run.output.attempts[1].outcome, "completed");
  } finally {
    cleanupDir(run.dir);
  }
});

test("qwen runner allows read_file only for the exact declared target", () => {
  const fixture = setup();
  const result = spawnSync(process.execPath, [
    RUNNER,
    "--target", "draft.md",
    "--max-resumes", "0",
    "--attempt-timeout-ms", "5000",
    "--idle-timeout-ms", "5000",
    "--timeout-ms", "10000",
    "--",
    "Read and review draft.md.",
  ], {
    cwd: fixture.dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fixture.bin}${path.delimiter}${process.env.PATH}`,
      CLAUDE_PLUGIN_DATA: path.join(fixture.dir, "plugin-data"),
      FAKE_QWEN_MODE: "read",
    },
  });
  try {
    const output = JSON.parse(result.stdout.trim());
    assert.equal(result.status, 0);
    assert.equal(output.status, "completed");
    assert.equal(output.targetsVerified, true);
    assert.deepEqual(output.attempts[0].toolCalls, [{ name: "read_file", path: "draft.md" }]);
  } finally {
    cleanupDir(fixture.dir);
  }
});

for (const [mode, errorCode] of [
  ["malformed", "invalid_json"],
  ["forbidden", "forbidden_tool"],
  ["unexpected-init-tool", "tool_boundary_mismatch"],
  ["wrong-target", "forbidden_tool_path"],
  ["terminal-error", "qwen_terminal_error"],
  ["exit-mismatch", "exit_mismatch"],
]) {
  test(`qwen runner fails closed for ${mode}`, () => {
    const extra = mode === "wrong-target" ? ["--target", "draft.md"] : [];
    const run = runFake(mode, extra);
    try {
      assert.notEqual(run.result.status, 0);
      assert.equal(run.output.status, "failed");
      assert.equal(run.output.errorCode, errorCode);
      assert.equal(run.output.attempts.length, 1);
    } finally {
      cleanupDir(run.dir);
    }
  });
}

test("an empty terminal result is incomplete, not successful", () => {
  const run = runFake("empty");
  try {
    assert.notEqual(run.result.status, 0);
    assert.equal(run.output.status, "stalled");
    assert.equal(run.output.errorCode, "empty_result");
  } finally {
    cleanupDir(run.dir);
  }
});

test("unknown runner arguments fail instead of being ignored", () => {
  const run = runFake("normal", ["--definitely-unknown"]);
  try {
    assert.notEqual(run.result.status, 0);
    assert.equal(run.output.status, "failed");
    assert.equal(run.output.errorCode, "invalid_arguments");
    assert.match(run.output.error, /Unknown argument/);
    assert.equal(fs.existsSync(run.argsFile), false);
  } finally {
    cleanupDir(run.dir);
  }
});

test("SIGTERM removes the private review stage and stops the runner", async () => {
  const fixture = setup();
  const cwdFile = path.join(fixture.dir, "qwen-cwd.txt");
  const pidFile = path.join(fixture.dir, "qwen-pid.txt");
  const pluginData = path.join(fixture.dir, "plugin-data");
  const child = spawn(process.execPath, [
    RUNNER,
    "--target", "draft.md",
    "--max-resumes", "0",
    "--attempt-timeout-ms", "30000",
    "--idle-timeout-ms", "30000",
    "--timeout-ms", "30000",
    "--",
    "Read and review draft.md.",
  ], {
    cwd: fixture.dir,
    stdio: "ignore",
    env: {
      ...process.env,
      PATH: `${fixture.bin}${path.delimiter}${process.env.PATH}`,
      CLAUDE_PLUGIN_DATA: pluginData,
      FAKE_QWEN_MODE: "signal-hang",
      FAKE_QWEN_CWD_FILE: cwdFile,
      FAKE_QWEN_PID_FILE: pidFile,
    },
  });

  try {
    // The fake qwen writes cwdFile then pidFile as separate non-atomic
    // writes, so wait until BOTH have content — polling only for cwdFile's
    // existence can win the gap and read a missing or empty pidFile.
    const stageReady = () => {
      try {
        return (
          fs.readFileSync(cwdFile, "utf8") !== "" &&
          fs.readFileSync(pidFile, "utf8") !== ""
        );
      } catch {
        return false;
      }
    };
    for (let attempt = 0; attempt < 100 && !stageReady(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(stageReady(), true);
    const stageRoot = fs.readFileSync(cwdFile, "utf8");
    const qwenPid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.equal(fs.existsSync(stageRoot), true);

    child.kill("SIGTERM");
    const exitCode = await new Promise((resolve) => child.once("close", resolve));
    assert.equal(exitCode, 143);
    assert.equal(fs.existsSync(stageRoot), false);
    assert.throws(() => process.kill(qwenPid, 0), { code: "ESRCH" });
    const state = readBackgroundState(pluginData);
    const job = state.jobs.find((candidate) => candidate.kind === "qwen-review");
    assert.equal(job.status, "failed");
    assert.equal(job.errorCode, "interrupted");
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    cleanupDir(fixture.dir);
  }
});

for (const value of ["", " ", "0x10", "1e2"]) {
  test(`strict integer parsing rejects ${JSON.stringify(value)}`, () => {
    const run = runFake("normal", ["--max-resumes", value]);
    try {
      assert.notEqual(run.result.status, 0);
      assert.equal(run.output.errorCode, "invalid_arguments");
    } finally {
      cleanupDir(run.dir);
    }
  });
}

test("hash mismatch fails even when Qwen emits a success result", () => {
  const run = runFake("mutate", ["--target", "draft.md"]);
  try {
    assert.notEqual(run.result.status, 0);
    assert.equal(run.output.status, "failed");
    assert.equal(run.output.errorCode, "hash_mismatch");
  } finally {
    cleanupDir(run.dir);
  }
});

test("raw stream capture is explicit and private", () => {
  const run = runFake("normal", ["--debug-capture"]);
  try {
    assert.equal(run.result.status, 0);
    const capture = run.output.attempts[0].debugCapture;
    assert.ok(capture.stdout.endsWith(".stdout.jsonl"));
    assert.ok(fs.existsSync(capture.stdout));
    assert.equal(fs.statSync(capture.stdout).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(capture.stdout, "utf8"), /"type":"result"/);
  } finally {
    cleanupDir(run.dir);
  }
});

test("missing qwen binary produces an actionable failed job", () => {
  const dir = makeTempDir("qwen-runner-");
  try {
    const result = spawnSync(process.execPath, [
      RUNNER,
      "--max-resumes", "0",
      "--attempt-timeout-ms", "1000",
      "--idle-timeout-ms", "1000",
      "--timeout-ms", "2000",
      "--",
      "Review this prompt.",
    ], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: "/usr/bin:/bin",
        CLAUDE_PLUGIN_DATA: path.join(dir, "plugin-data"),
      },
    });
    const output = JSON.parse(result.stdout.trim());
    assert.notEqual(result.status, 0);
    assert.equal(output.errorCode, "qwen_not_found");
    assert.match(output.error, /qwen not found on PATH/);
  } finally {
    cleanupDir(dir);
  }
});

test("invalid targets still return the runner JSON contract", () => {
  const dir = makeTempDir("qwen-runner-");
  try {
    const result = spawnSync(process.execPath, [
      RUNNER,
      "--target", "../outside.md",
      "--",
      "Review the target.",
    ], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        CLAUDE_PLUGIN_DATA: path.join(dir, "plugin-data"),
      },
    });
    const output = JSON.parse(result.stdout.trim());
    assert.notEqual(result.status, 0);
    assert.equal(output.status, "failed");
    assert.equal(output.errorCode, "target_missing");
    assert.equal(output.jobId, null);
  } finally {
    cleanupDir(dir);
  }
});

function readBackgroundState(pluginData) {
  const stateRoot = path.join(pluginData, "state");
  if (!fs.existsSync(stateRoot)) return null;
  const workspaceDirs = fs.readdirSync(stateRoot);
  if (workspaceDirs.length !== 1) return null;
  const stateFile = path.join(stateRoot, workspaceDirs[0], "state.json");
  return fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : null;
}

test("a fast background review reaches terminal state without being clobbered", async () => {
  const fixture = setup();
  const pluginData = path.join(fixture.dir, "plugin-data");
  try {
    const parent = spawnSync(process.execPath, [
      RUNNER,
      "--background",
      "--max-resumes", "0",
      "--attempt-timeout-ms", "5000",
      "--idle-timeout-ms", "5000",
      "--timeout-ms", "10000",
      "--",
      "Review this prompt.",
    ], {
      cwd: fixture.dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fixture.bin}${path.delimiter}${process.env.PATH}`,
        CLAUDE_PLUGIN_DATA: pluginData,
        FAKE_QWEN_MODE: "normal",
      },
    });
    assert.equal(parent.status, 0);
    const queued = JSON.parse(parent.stdout.trim());
    assert.equal(queued.status, "queued");

    // Wait out the runner's own deadline, not an arbitrary poll count. The
    // detached worker has --timeout-ms 10000 to reach a terminal state, so a
    // budget below that asserted machine speed rather than the behaviour under
    // test: a 2.5s budget (100 × 25ms) failed on a loaded machine while the job
    // was still legitimately `running`. The 25ms interval keeps the fast path fast.
    const budgetMs = 20000;
    const deadline = Date.now() + budgetMs;
    const started = Date.now();
    let job = null;
    while (Date.now() < deadline) {
      const state = readBackgroundState(pluginData);
      job = state?.jobs?.find((candidate) => candidate.id === queued.jobId) ?? null;
      if (job && !["queued", "running"].includes(job.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(
      job?.status,
      "completed",
      `background job ${queued.jobId} was "${job?.status ?? "absent"}" after ${Date.now() - started}ms (budget ${budgetMs}ms)`
    );
    assert.ok(job.completedAt);
  } finally {
    cleanupDir(fixture.dir);
  }
});

function runPreflight({
  platform = "Linux",
  provider = "",
  available = ["docker"],
  daemonReady = true,
  version = "0.21.0",
} = {}) {
  const fixture = setup();
  try {
    const tools = [
      "bash", "env", "tr", "head", "sed",
      "mktemp", "sleep", "cat", "rm",
    ];

    for (const tool of tools) {
      const found = spawnSync("/bin/bash", [
        "-c", 'command -v "$1"', "_", tool,
      ], { encoding: "utf8" });
      assert.equal(found.status, 0, `missing test dependency: ${tool}`);
      const source = found.stdout.trim();
      assert.ok(path.isAbsolute(source));
      fs.symlinkSync(source, path.join(fixture.bin, tool));
    }

    fs.symlinkSync(process.execPath, path.join(fixture.bin, "node"));

    fs.writeFileSync(
      path.join(fixture.bin, "uname"),
      `#!/bin/bash\nprintf '%s\\n' '${platform}'\n`,
      { mode: 0o755 },
    );

    for (const name of available) {
      assert.ok(["docker", "podman", "sandbox-exec"].includes(name));
      fs.writeFileSync(
        path.join(fixture.bin, name),
        `#!/bin/bash\n[[ "$1" == info ]] || exit 2\nexit ${daemonReady ? 0 : 1}\n`,
        { mode: 0o755 },
      );
    }

    const result = spawnSync("/bin/bash", [PREFLIGHT], {
      cwd: fixture.dir,
      encoding: "utf8",
      timeout: 15000,
      env: {
        PATH: fixture.bin,
        HOME: fixture.dir,
        TMPDIR: fixture.dir,
        QWEN_SANDBOX: provider,
        FAKE_QWEN_VERSION: version,
      },
    });

    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim());
  } finally {
    cleanupDir(fixture.dir);
  }
}

test("qwen preflight reports a local fake 0.21.0 binary as ready", () => {
  const output = runPreflight();
  assert.equal(output.status, "ok");
  assert.equal(output.qwen_version, "0.21.0");
  assert.equal(output.sandbox_provider, "docker");
  assert.equal(output.capabilities.tool_boundary, true);
  assert.equal(output.capabilities.exact_target_policy, true);
});

test("qwen preflight rejects an unsupported semantic version", () => {
  const output = runPreflight({ version: "0.20.9" });
  assert.equal(output.status, "error");
  assert.equal(output.error_code, "qwen_version_unsupported");
});

test("qwen preflight selects Podman on Linux without Docker", () => {
  const output = runPreflight({ available: ["podman"] });
  assert.equal(output.status, "ok");
  assert.equal(output.sandbox_provider, "podman");
});

test("qwen preflight selects sandbox-exec on macOS", () => {
  const output = runPreflight({
    platform: "Darwin",
    available: ["sandbox-exec"],
  });
  assert.equal(output.status, "ok");
  assert.equal(output.sandbox_provider, "sandbox-exec");
});

test("qwen preflight rejects an unavailable sandbox provider", () => {
  const output = runPreflight({ available: [] });
  assert.equal(output.status, "error");
  assert.equal(output.error_code, "qwen_sandbox_unavailable");
});

test("qwen preflight rejects an unresponsive Docker daemon", () => {
  const output = runPreflight({ daemonReady: false });
  assert.equal(output.status, "error");
  assert.equal(output.error_code, "qwen_sandbox_unavailable");
});

test("qwen preflight rejects an unresponsive Podman daemon", () => {
  const output = runPreflight({
    available: ["podman"],
    daemonReady: false,
  });
  assert.equal(output.status, "error");
  assert.equal(output.error_code, "qwen_sandbox_unavailable");
});

test("qwen preflight respects an explicitly configured provider", () => {
  const output = runPreflight({
    provider: "podman",
    available: ["docker", "podman"],
  });
  assert.equal(output.status, "ok");
  assert.equal(output.sandbox_provider, "podman");
});

test("qwen preflight rejects a missing explicitly configured provider", () => {
  const output = runPreflight({
    provider: "podman",
    available: ["docker"],
  });
  assert.equal(output.status, "error");
  assert.equal(output.error_code, "qwen_sandbox_unavailable");
});
