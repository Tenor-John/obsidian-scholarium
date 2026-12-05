"use strict";

const assert = require("node:assert/strict");
const { spawn, execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const bootstrap = require("./runtime-bootstrap.js");

async function main() {
  const [manifestFile, mode] = process.argv.slice(2);
  const hostNode = mode === "--host-node";
  assert(manifestFile, "Usage: node tools/verify-macos-runtime.js MANIFEST [--host-node]");
  if (!hostNode) assert.equal(process.platform + "-" + process.arch, "darwin-arm64");
  const source = path.resolve(manifestFile);
  const manifestBytes = fs.readFileSync(source);
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.platform, "darwin-arm64");
  const pin = createHash("sha256").update(manifestBytes).digest("hex");
  const manager = fs.readFileSync(path.join(__dirname, "../src/runtime-manager.ts"), "utf8");
  assert(manager.includes('manifestSha256: "' + pin + '"'), "Runtime manifest does not match the plugin pin");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scholarium-mac-test-"));
  let launcher;
  try {
    const incoming = path.join(root, "incoming");
    fs.mkdirSync(incoming);
    fs.copyFileSync(source, path.join(incoming, path.basename(source)));
    for (const pack of manifest.packs) {
      fs.copyFileSync(path.join(path.dirname(source), pack.file), path.join(incoming, pack.file));
    }
    await bootstrap.installFromIncoming(root, { manifestPath: path.join(incoming, path.basename(source)) });
    assert.equal(bootstrap.status(root).activeVersion, manifest.version);
    const core = path.join(root, "versions", manifest.version, "core");
    const node = path.join(core, "runtime/node/bin/node");
    const python = path.join(core, "runtime/python/bin/python3");
    for (const binary of [node, python]) {
      const magic = fs.readFileSync(binary).subarray(0, 8);
      assert.equal(magic.readUInt32LE(0), 0xfeedfacf, binary);
      assert.equal(magic.readUInt32LE(4), 0x0100000c, binary);
    }
    if (!hostNode) {
      assert.equal(execFileSync(node, ["-p", "process.platform+'-'+process.arch"], { encoding: "utf8" }).trim(), "darwin-arm64");
      assert.equal(execFileSync(python, ["-c", "import platform, ssl, sqlite3; print(platform.machine())"], { encoding: "utf8" }).trim(), "arm64");
    }

    const pidfile = path.join(root, "weaver.pid.json");
    const config = path.join(root, "bridge.config.json");
    const vault = path.join(root, "Test Vault");
    fs.mkdirSync(vault);
    const env = {
      ...process.env,
      AGENT_CANVAS_PORT: "0",
      AGENT_BRIDGE_PORT: "0",
      AGENT_WEAVER_VAULT_ROOT: vault,
      AGENT_WEAVER_PIDFILE: pidfile,
      AGENT_BRIDGE_CONFIG_PATH: config,
      SCHOLARIUM_RUNTIME_ASSETS_ROOT: core,
    };
    launcher = spawn(hostNode ? process.execPath : node, [path.join(core, "agent-canvas-demo/start-local.js")],
      { env, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true });
    let logs = "";
    for (const stream of [launcher.stdout, launcher.stderr]) {
      stream.on("data", chunk => { logs = (logs + chunk).slice(-16000); });
    }
    launcher.on("error", error => { logs += error.message; });
    let base;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && launcher.exitCode === null) {
      try {
        const { canvasPort, bridgePort } = JSON.parse(fs.readFileSync(pidfile, "utf8"));
        if (canvasPort && bridgePort) {
          const url = "http://127.0.0.1:" + canvasPort + "/bridge";
          const response = await fetch(url + "/health", { signal: AbortSignal.timeout(1000) });
          if (response.ok && (await response.json()).ok) { base = url; break; }
        }
      } catch { /* Wait for the launcher to publish both ports. */ }
      await delay(200);
    }
    assert(base, "Bridge did not become ready: " + logs);
    for (const [route, field] of [
      ["/v1/agents/environment?refresh=1", "agents"],
      ["/v1/settings/credentials", "credentials"],
    ]) {
      const response = await fetch(base + route, { signal: AbortSignal.timeout(130000) });
      assert(response.ok, route + " returned HTTP " + response.status);
      const payload = await response.json();
      assert(!payload.error, route + ": " + payload.error);
      assert(Array.isArray(payload[field]), route + " lacks " + field);
    }
    console.log(hostNode
      ? "ARM64 binaries and offline install verified; packaged Bridge endpoints passed using host Node."
      : "Apple Silicon interpreters, offline install, Bridge health, Agent detection, and credential status passed.");
  } finally {
    if (launcher?.pid && launcher.exitCode === null) {
      const exited = new Promise(resolve => launcher.once("exit", resolve));
      const fallback = setTimeout(() => launcher.kill(), 5000);
      try {
        if (launcher.connected) launcher.send({ type: "shutdown" }, error => { if (error) launcher.kill(); });
        else launcher.kill();
        await exited;
      } finally {
        clearTimeout(fallback);
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

