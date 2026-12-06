const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "../../tools/native-weaver-host.js"), "utf8");
const exposed = source.replace("return { render, installSidebar,", "return { readOnlyRows, verifyReadOnly, openOfficialCli, render, installSidebar,");
function loadHost(overrides = {}) {
    return vm.runInNewContext(exposed + "\nschNativeWeaverHost", {
        require, process,
        window: { setTimeout, clearTimeout },
        ...overrides,
    });
}

test("Windows Kimi npm shim uses compatible PATH Node instead of old bundled Node", () => {
    const { READONLY_WRAPPER } = loadHost();
    const old = "C:\\Runtime\\node.exe";
    const modern = "C:\\Node\\node.exe";
    const shim = "C:\\Users\\tester\\npm\\kimi.cmd";
    const entry = "C:\\Users\\tester\\npm\\node_modules\\kimi-code\\dist\\main.mjs";
    const inspected = [];
    const fakeRequire = (id) => ({
        child_process: {
            execFileSync(command, args) {
                assert.equal(command, "where.exe");
                assert.equal(args[0], "$PATH:kimi");
                return shim;
            },
            spawnSync(file) {
                inspected.push(file);
                return { status: 0, stdout: file === modern ? "function" : "undefined" };
            },
        },
        fs: {
            readFileSync: () => 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\node_modules\\kimi-code\\dist\\main.mjs" %*',
            existsSync: (file) => [shim, entry, old, modern].includes(file),
        },
        path: path.win32,
        os: { homedir: () => "C:\\Users\\tester" },
    })[id];
    let stdout;
    class Exit extends Error {}
    assert.throws(() => vm.runInNewContext(READONLY_WRAPPER, {
        require: fakeRequire,
        process: {
            platform: "win32", execPath: old, env: { PATH: "C:\\Runtime;C:\\Node" },
            argv: ["node", JSON.stringify({ cli: ["kimi"], inspect: true })],
            stdout: { write: text => { stdout = text; } },
            stderr: { write: message => assert.fail(message) },
            exit: code => { assert.equal(code, 0); throw new Exit(); },
        },
    }), Exit);
    assert.deepEqual(inspected, [old, modern]);
    assert.deepEqual(JSON.parse(stdout), { file: modern, pre: [entry] });
});

test("a missing Codex adapter can be verified without granting execution or creating a full adapter", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "scholarium-cli-test-"));
    try {
        const config = path.join(root, "bridge.config.json");
        fs.writeFileSync(config, JSON.stringify({ allowExecution: false, adapters: {} }));
        const node = path.join(root, "versions", "fake", "core", "runtime", "node", process.platform === "win32" ? "node.exe" : "bin/node");
        fs.mkdirSync(path.dirname(node), { recursive: true });
        fs.writeFileSync(node, "");
        const command = path.join(root, "codex");
        const cp = {
            spawn(_runner, argv) {
                const spec = JSON.parse(argv[2]);
                const child = new EventEmitter();
                child.stdout = new EventEmitter();
                child.stderr = new EventEmitter();
                child.stdin = new EventEmitter();
                child.stdin.end = () => queueMicrotask(() => {
                    let code = 0;
                    if (spec.cli[0] !== "codex") { child.stderr.emit("data", "CLI 没有安装"); code = 2; }
                    else if (spec.inspect) child.stdout.emit("data", JSON.stringify({ file: command, pre: [] }));
                    else if (spec.prompt === "none") child.stdout.emit("data", "codex 1.2.3");
                    else {
                        assert.equal(spec.args[spec.args.indexOf("--sandbox") + 1], "read-only");
                        child.stdout.emit("data", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "PROBE-END" } }));
                    }
                    child.emit("close", code);
                });
                return child;
            },
        };
        const host = loadHost({
            require: id => id === "child_process" ? cp : id === "os" ? { tmpdir: () => root } : require(id),
            schRuntimeRoot: () => root,
            SCH_RUNTIME_RELEASE: { version: "fake" },
        });
        const view = { plugin: { settings: {}, saveSettings: async () => {} } };
        const runtime = { profileConfigPath: () => config };
        assert.equal((await host.readOnlyRows(view, runtime)).find(row => row.id === "codex").state, "available");
        const result = await host.verifyReadOnly(view, runtime, "codex");
        assert.equal(result.ok, true);
        assert.equal(result.row.state, "enabled");
        const saved = JSON.parse(fs.readFileSync(config, "utf8"));
        assert.equal(saved.allowExecution, false);
        assert.deepEqual(Object.keys(saved.adapters), ["codex"]);
        assert.equal(saved.adapters.codex.command, command);
        assert.equal(saved.adapters.codex.sandboxed, true);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("Qoder CN accepts the official command alias while retaining both tool restrictions", () => {
    const spec = loadHost().readOnlyCatalog().qodercn.spec;
    assert.deepEqual(Array.from(spec.cli), ["qoderclicn", "qodercn"]);
    assert.deepEqual(Array.from(spec.args), ["--tools", "", "--strict-mcp-config", "-p"]);
    assert.equal(spec.prompt, "arg");
});

test("Windows login opens a separate interactive PowerShell with the resolved CLI", async () => {
    const foreground = "C:\\Users\\Test Person\\agy.exe";
    const man = { version: "test" };
    const fakeFs = { existsSync: () => true };
    const calls = [];
    const fakeCp = {
        spawn(_command, argv) {
            assert.equal(JSON.parse(argv[2]).inspect, true);
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.stdin = new EventEmitter();
            child.stdin.end = () => queueMicrotask(() => {
                child.stdout.emit("data", JSON.stringify({ file: foreground, pre: [] }));
                child.emit("close", 0);
            });
            return child;
        },
        execFile(command, args, options, complete) {
            calls.push({ command, args, options });
            complete(null);
        },
    };
    const host = loadHost({
        process: { platform: "win32", env: {} },
        require: id => id === "child_process" ? fakeCp : id === "fs" ? fakeFs : require(id),
        schRuntimeRoot: () => "C:\\Runtime",
        SCH_RUNTIME_RELEASE: man,
    });
    await host.openOfficialCli("antigravity");
    assert.equal(calls.length, 1);
    const helper = Buffer.from(calls[0].args.at(-1), "base64").toString("utf16le");
    assert.match(helper, /Start-Process .*'-NoExit'.* -WindowStyle Normal/);
    const command = helper.match(/'-EncodedCommand','([^']+)'/)[1];
    assert.equal(Buffer.from(command, "base64").toString("utf16le"), "& '" + foreground + "'");
});

test("background authorization prompts stop the owned process tree", async () => {
    const killCalls = [];
    const fakeCp = {
        spawn(command, args) {
            const proc = new EventEmitter();
            if (command === "taskkill.exe") {
                killCalls.push(Array.from(args));
                queueMicrotask(() => proc.emit("close", 0));
                return proc;
            }
            proc.pid = 12345;
            proc.stdout = new EventEmitter();
            proc.stderr = new EventEmitter();
            proc.stdin = new EventEmitter();
            proc.stdin.end = () => queueMicrotask(() => {
                proc.stderr.emit("data", "Waiting for authentication... paste the authorization code here");
                proc.emit("close", 1);
            });
            return proc;
        },
    };
    const host = loadHost({ process: { platform: "win32", env: {} }, require: id => id === "child_process" ? fakeCp : require(id) });
    const result = await host.runReadOnly("node.exe", { cli: ["agy"], args: ["models"], prompt: "none" });
    assert.equal(result.authRequired, true);
    assert.equal(result.timedOut, false);
    assert.deepEqual(killCalls, [["/PID", "12345", "/T", "/F"]]);
});
