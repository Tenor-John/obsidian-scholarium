// @ts-nocheck -- Legacy JavaScript port pending incremental type migration.
/* global schRuntimeBootstrap, SCHOLARIUM_LOGO_DATA_URL -- Bundled runtime status and embedded logo used by plotting. */
/* Deterministic Material Library normalization and plotting.  The Bridge may
 * run only reviewed Skills; natural-language patches are reduced to a bounded
 * style schema and never become executable code. */
import * as De from "obsidian";
import { schMaterialsRoot } from "./folders";
import { schRuntimeRoot } from "./runtime-manager";
import { schMaterialBridgeJson, schMaterialRunPlotAgent } from "./material-bridge";
import { schCreatePlotToolClient } from "./plot-tool-client";
import { diffStyle as schPlotDiffStyle } from "../agent-canvas-demo/plot-tool-contract.js";
import {
  parseDelimitedDataset,
  createDefaultStudioSpec,
  renderStudioSvg,
  JOURNAL_PRESETS,
} from "./plot-studio-engine";
import { openPlotStudioV2 } from "./plot-studio-ui";
const Eo = De;
const Y = De;
function Ml() {
  return `${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
}

function schMaterialIsPlotData(item) {
  return !!item && /\.(csv|tsv|txt|dat|xlsx|xls)$/i.test(String(item.path || ""));
}
function schMaterialNeedsNormalization(item) {
  return !!item && /\.(xlsx|xls)$/i.test(String(item.path || ""));
}
function schMaterialIsTiff(item) {
  return !!item && /\.(tif|tiff)$/i.test(String(item.path || ""));
}
async function schMaterialOpenTiff(app, path) {
  try {
    if (typeof app?.openWithDefaultApp === "function") await app.openWithDefaultApp(path);
    else if (typeof app?.showInFolder === "function") app.showInFolder(path);
    else throw new Error("当前 Obsidian 版本不支持调用系统默认程序");
  } catch (error) {
    new De.Notice(`TIFF 无法在素材库内预览；请用系统默认程序打开。${error?.message ? `（${error.message}）` : ""}`);
  }
}
function schMaterialIsNumericCell(raw) {
  let text = String(raw || "").trim().replace(/,/g, "");
  if (text.endsWith("%")) text = text.slice(0, -1);
  if (!text) return false;
  const num = Number(text);
  return Number.isFinite(num);
}

function schMaterialTryDelimiterBlock(sample) {
  if (!sample.length) return null;
  const candidates = [["\t", "tab"], [",", "comma"], [";", "semicolon"]]
    .map(([value, label]) => {
      const counts = new Set(sample.map((line) => line.split(value).length));
      return counts.size === 1 && [...counts][0] >= 2 ? { value, label, columns: [...counts][0] } : null;
    })
    .filter(Boolean)
    .sort((left, right) => right.columns - left.columns);
  if (candidates.length > 1 && candidates[0].columns === candidates[1].columns) {
    throw new Error(`列分隔符存在歧义：${candidates[0].label} 与 ${candidates[1].label} 都得到 ${candidates[0].columns} 列；请另存为 CSV/TSV 后重试`);
  }
  if (candidates.length) return { delimiter: candidates[0].value, label: candidates[0].label };
  const counts = new Set(sample.map((line) => line.trim().split(/[ \t]+/).length));
  if (counts.size === 1 && [...counts][0] >= 2) {
    return { delimiter: "whitespace", label: "whitespace" };
  }
  return null;
}

function schMaterialDelimitedHeader(text, ext) {
  const suffix = String(ext || "").toLowerCase();
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  let skipped = 0;
  if (suffix === "txt" || suffix === "dat") {
    while (skipped < lines.length) {
      const value = lines[skipped].trim();
      if (value && !["#", "%", "!", "//"].some((prefix) => value.startsWith(prefix))) break;
      skipped++;
    }
  }
  let sample = lines.slice(skipped).filter((line) => line.trim()).slice(0, 20);
  if (!sample.length) return [];
  let delimiter = suffix === "tsv" ? "\t" : ",";
  if (suffix === "txt" || suffix === "dat") {
    let detected = schMaterialTryDelimiterBlock(sample);
    if (!detected) {
      // Scan forward for instrument metadata headers (e.g. Chromeleon UV-Vis / XRD) up to 120 lines
      const maxScan = Math.min(lines.length - 2, skipped + 120);
      for (let idx = skipped + 1; idx < maxScan; idx++) {
        if (!lines[idx].trim()) continue;
        const windowLines = lines.slice(idx).filter((line) => line.trim()).slice(0, 15);
        if (windowLines.length < 5) continue;
        const found = schMaterialTryDelimiterBlock(windowLines);
        if (!found) continue;
        const sep = found.delimiter;
        const allNumericRows = windowLines.slice(1).every((rowLine) => {
          const cells = sep === "whitespace" ? rowLine.trim().split(/[ \t]+/) : rowLine.split(sep);
          return cells.filter(schMaterialIsNumericCell).length >= 2;
        });
        if (allNumericRows) {
          detected = found;
          sample = windowLines;
          skipped = idx;
          break;
        }
      }
    }
    if (!detected) throw new Error("无法确定 TXT/DAT 的列分隔符；请另存为 CSV/TSV 后重试");
    delimiter = detected.delimiter;
  }
  const line = sample[0];
  if (delimiter === "whitespace") return line.trim().split(/[ \t]+/).filter(Boolean);
  const out = [];
  let value = "", quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') {
      if (quoted && line[index + 1] === '"') { value += '"'; index++; }
      else quoted = !quoted;
    } else if (char === delimiter && !quoted) { out.push(value.trim()); value = ""; }
    else value += char;
  }
  out.push(value.trim());
  return out.filter(Boolean);
}
async function schMaterialReadDelimitedText(plugin, file) {
  const binary = await plugin.app.vault.adapter.readBinary(file.path);
  const bytes = binary instanceof ArrayBuffer
    ? new Uint8Array(binary)
    : (ArrayBuffer.isView(binary)
      ? new Uint8Array(binary.buffer, binary.byteOffset, binary.byteLength)
      : new Uint8Array(binary));
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder("utf-16le").decode(bytes).replace(/^\uFEFF/, ""), encoding: "UTF-16LE" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder("utf-16be").decode(bytes).replace(/^\uFEFF/, ""), encoding: "UTF-16BE" };
  }
  const encodings = ["utf-8", "gb18030", "gbk"];
  for (const encoding of encodings) {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
      return { text, encoding: encoding === "utf-8" ? "UTF-8" : encoding.toUpperCase() };
    } catch (_) { /* try the next explicitly supported legacy encoding */ }
  }
  throw new Error("无法识别 CSV/TSV 编码；请将文件另存为 UTF-8、GB18030 或 GBK 后重试");
}
/* ===== 织研者 Agent 环境面板 =========================================== *
   One settings section that answers the only question that matters before a
   task is dispatched: will this agent actually answer, and if not, what is
   wrong with it.

   It shows, per agent: whether the binary is there, whether it RUNS (a real
   --version probe, not a PATH hit), which provider it is pointed at, and what
   credential it will use. The distinction between "installed" and "runs" is
   the whole point — openclaw sits on this machine's PATH and exits 1 because
   the Node version is too old, and the old agent picker showed it as
   available.

   On credentials, this panel reads and never writes. Claude Code, Codex and
   the rest already resolve their own keys from their own config files, and on
   a machine with CC Switch it is CC Switch that writes those files. A second
   copy stored by this plugin would live in the vault — which syncs — and
   would silently disagree with CC Switch the moment the user switched
   provider in the tray. So the panel points at the file that is actually in
   effect and sends the user to CC Switch to change it. Keys are shown masked;
   the full value is never requested from the Bridge and never rendered. */

const SCH_AGENT_STATE = {
  ready: { text: "可用", cls: "sch-agent-ok" },
  no_credential: { text: "缺少凭据", cls: "sch-agent-warn" },
  broken: { text: "装了但跑不起来", cls: "sch-agent-bad" },
  missing: { text: "未安装", cls: "sch-agent-muted" },
};

async function schAgentEnvFetch(plugin, path, options) {
  return schMaterialBridgeJson(plugin, path, options);
}

/* The Bridge is the only thing that can answer these questions, because it is
   the process that will actually spawn the agent. When it is not running the
   panel says so plainly instead of rendering an empty, falsely-calm table. */
function schRenderAgentEnvironment(containerEl, plugin) {
  new Y.Setting(containerEl).setName("\u{1F916} Agent 环境").setHeading();
  const intro = containerEl.createEl("p", {
    text: "检查本机安装了哪些科研 Agent、它们能否真的运行，以及它们当前指向哪个供应商。密钥由 Agent 自身的配置文件（或 CC Switch）管理，本插件只读不存。",
  });
  intro.setCssStyles({color: "var(--text-muted)"});
  intro.setCssStyles({fontSize: "12px"});

  const bar = containerEl.createDiv();
  bar.addClass("sch-agent-actions");
  const refresh = bar.createEl("button", { text: "重新检测" });
  refresh.addClass("mod-cta");
  const hint = bar.createSpan();
  hint.setCssStyles({fontSize: "12px"});
  hint.setCssStyles({color: "var(--text-muted)"});

  const body = containerEl.createDiv();

  const render = async (force) => {
    body.empty();
    hint.setText("正在检测…");
    let report;
    try {
      report = await schAgentEnvFetch(plugin, "/v1/agents/environment" + (force ? "?refresh=1" : ""));
    } catch (error) {
      hint.setText("");
      const failed = body.createEl("p", {
        text: "无法连接本机 Bridge：" + String(error.message || error)
          + "。请先在织研者面板里连接 Bridge，再回到这里检测。",
      });
      failed.setCssStyles({color: "var(--text-error)"});
      failed.setCssStyles({fontSize: "12px"});
      return;
    }
    hint.setText(report.cachedAt ? "上次检测：" + new Date(report.cachedAt).toLocaleString() : "");

    for (const agent of report.agents || []) {
      const state = SCH_AGENT_STATE[agent.readiness] || SCH_AGENT_STATE.missing;
      const row = body.createDiv();
      row.addClass("sch-agent-row");

      const head = row.createDiv();
      head.addClass("sch-agent-head");
      head.createSpan({ text: agent.label || agent.key }).addClass("sch-agent-name");
      const pill = head.createSpan({ text: state.text });
      pill.addClass("sch-agent-pill");
      pill.addClass(state.cls);
      if (agent.version) {
        const v = head.createSpan({ text: agent.version });
        v.setCssStyles({fontSize: "12px"});
        v.setCssStyles({color: "var(--text-muted)"});
      }

      const meta = row.createDiv();
      meta.addClass("sch-agent-meta");
      const lines = [];
      if (agent.command) lines.push("路径：" + agent.command + (agent.source ? "（" + agent.source + "）" : ""));
      if (agent.provider) {
        lines.push("供应商：" + agent.provider.name
          + (agent.baseUrl ? "  →  " + agent.baseUrl : "")
          + (agent.model ? "  ·  " + agent.model : ""));
        if (agent.provider.note) lines.push("⚠ " + agent.provider.note);
      } else if (agent.baseUrl) {
        lines.push("接口地址：" + agent.baseUrl + (agent.model ? "  ·  " + agent.model : ""));
      }
      if (agent.credential && agent.credential.mode !== "unknown") {
        const modes = { api_key: "API 密钥", oauth_login: "登录态", none: "无" };
        lines.push("凭据：" + (modes[agent.credential.mode] || agent.credential.mode)
          + (agent.credential.masked ? "（" + agent.credential.masked + "）" : "")
          + (agent.credential.source ? "  ←  " + agent.credential.source : ""));
      }
      if (agent.configFile) lines.push("配置文件：" + agent.configFile);
      meta.setText(lines.join("\n"));
      meta.setCssStyles({whiteSpace: "pre-wrap"});

      if (agent.problem) {
        const problem = row.createDiv();
        problem.addClass("sch-agent-problem");
        problem.setText(agent.problem);
      }

      schAgentRowActions(row, plugin, agent, render);
    }

    schRenderCcSwitch(body, report.ccSwitch || {});
  };

  refresh.onclick = () => { render(true); };
  render(false);
  schRenderCredentials(containerEl, plugin);
}

/* Actions differ by failure mode, and that is deliberate.

   A 'broken' agent does NOT get an install button. openclaw is installed and
   refuses to start because the Node runtime is too old; offering "安装" there
   would send the user around a loop that cannot terminate — npm would happily
   reinstall the same package and it would fail the same way. The panel says
   what is actually wrong and offers the manual path override instead. */
function schAgentRowActions(row, plugin, agent, rerender) {
  const actions = row.createDiv();
  actions.addClass("sch-agent-actions");

  if (agent.readiness === "missing") {
    const dir = actions.createEl("input", { type: "text" });
    dir.placeholder = "安装到哪个文件夹（绝对路径）";
    const install = actions.createEl("button", { text: "安装" });
    install.onclick = async () => {
      const directory = String(dir.value || "").trim();
      if (!directory) { new Y.Notice("请先填写安装文件夹。"); return; }
      install.disabled = true;
      const log = row.createDiv();
      log.addClass("sch-agent-log");
      log.setText("正在安装…");
      try {
        await schAgentEnvFetch(plugin, "/v1/agents/install", {
          method: "POST", body: JSON.stringify({ agent: agent.key, directory }),
        });
      } catch (error) {
        log.setText("无法开始安装：" + String(error.message || error));
        install.disabled = false;
        return;
      }
      // Poll rather than hold the request open: npm install routinely runs
      // past any sensible HTTP timeout on a cold cache.
      const poll = async () => {
        let job;
        try { ({ job } = await schAgentEnvFetch(plugin, "/v1/agents/install")); }
        catch (_) { window.setTimeout(poll, 1500); return; }
        log.setText((job.log || "").slice(-3000) || "正在安装…");
        if (job.state === "running") { window.setTimeout(poll, 1500); return; }
        install.disabled = false;
        if (job.state === "done") {
          new Y.Notice(job.label + " 安装完成：" + job.version);
          rerender(true);
        } else {
          new Y.Notice("安装失败：" + (job.error || "未知错误"));
        }
      };
      window.setTimeout(poll, 1200);
    };
  }

  const manual = actions.createEl("input", { type: "text" });
  manual.placeholder = "手动指定可执行文件路径";
  if (agent.command) manual.value = agent.command;
  const apply = actions.createEl("button", { text: "校验并保存" });
  apply.onclick = async () => {
    const value = String(manual.value || "").trim();
    if (!value) { new Y.Notice("请先填写路径。"); return; }
    apply.disabled = true;
    try {
      const overrides = {};
      overrides[agent.key] = value;
      const result = await schAgentEnvFetch(plugin, "/v1/agents/configure", {
        method: "POST", body: JSON.stringify({ overrides }),
      });
      new Y.Notice("已校验并保存：" + ((result.detected || {})[agent.key] || {}).version);
      rerender(true);
    } catch (error) {
      // A path that does not answer --version is reported, never silently
      // accepted: the config is left exactly as it was.
      new Y.Notice("校验失败，配置未改变：" + String(error.message || error));
    } finally { apply.disabled = false; }
  };
}

/* ===== API 密钥（钥匙串） ==============================================
   The Bridge already owns this: a fixed registry of credentials, each written
   to bridge/.env with mode 0600, validated server-side, and read back masked.
   This panel is a second window onto that one store, not a second store —
   adding another copy in the plugin's data.json would put a plaintext key in
   the vault, and the two would disagree the moment either side changed.

   What is deliberately not done here: no value is ever pre-filled into an
   input, no value is echoed in a Notice, and the field is cleared on success.
   The only thing the Bridge will hand back is the mask, and that is all this
   renders. The apply link is part of the row rather than a doc reference
   because "去哪申请" is the question a missing credential actually raises. */

const SCH_CREDENTIAL_SOURCE = {
  env: { text: "进程环境变量", hint: "由启动 Bridge 的环境注入，优先级最高；改这里不会生效。" },
  file: { text: "bridge/.env", hint: null },
  config: { text: "旧版 config（建议迁移）", hint: "仍以明文留在 bridge.config.json 里，点「迁移」搬进 .env。" },
  missing: { text: "未配置", hint: null },
};

function schRenderCredentials(containerEl, plugin) {
  const box = containerEl.createDiv();
  const head = box.createDiv();
  head.addClass("sch-agent-head");
  head.setCssStyles({marginTop: "14px"});
  head.createSpan({ text: "API 密钥" }).addClass("sch-agent-name");
  const refresh = head.createEl("button", { text: "刷新" });

  const note = box.createEl("p", {
    text: "密钥写入 bridge/.env（权限 0600，已在 .gitignore 中），不会进入 bridge.config.json、命令行参数、索引或运行记录。"
      + "注意：若你在 Obsidian Sync 里开启了「同步插件」，该文件仍会随插件目录同步。",
  });
  note.setCssStyles({color: "var(--text-muted)"});
  note.setCssStyles({fontSize: "12px"});
  note.setCssStyles({margin: "4px 0 0"});

  const body = box.createDiv();

  const render = async () => {
    body.empty();
    const fail = (message) => {
      const failed = body.createEl("p", { text: "无法读取密钥状态：" + message });
      failed.setCssStyles({color: "var(--text-error)"});
      failed.setCssStyles({fontSize: "12px"});
    };

    let credentials;
    try {
      const payload = await schMaterialBridgeJson(plugin, "/v1/settings/credentials");
      /* An older Bridge does not have this endpoint and its 404 body carries
         no `credentials`. Reading `.credentials` off that threw, and the throw
         happened inside the settings tab's render — taking the whole Agent
         panel down with it. A reply that is not the expected shape is reported
         as unreadable, never rendered as "一个都没配". */
      credentials = Array.isArray(payload && payload.credentials) ? payload.credentials : null;
      if (!credentials) { fail("Bridge 返回了预期之外的内容；请断开并重新连接 Bridge 以加载新版本。"); return; }
    } catch (error) {
      fail(String((error && error.message) || error));
      return;
    }

    const needsMigration = credentials.some((item) => item.source === "config");
    if (needsMigration) {
      const migrateRow = body.createDiv();
      migrateRow.addClass("sch-agent-actions");
      const warn = migrateRow.createSpan({
        text: "有密钥仍以明文留在 bridge.config.json 中。",
      });
      warn.setCssStyles({fontSize: "12px"});
      warn.setCssStyles({color: "var(--text-warning)"});
      const migrate = migrateRow.createEl("button", { text: "迁移到 .env" });
      migrate.onclick = async () => {
        migrate.disabled = true;
        try {
          const result = await schMaterialBridgeJson(plugin, "/v1/settings/credentials/migrate", { method: "POST" });
          new Y.Notice("已迁移 " + (result.migrated || []).length + " 个密钥到 bridge/.env");
          render();
        } catch (error) {
          new Y.Notice("迁移失败：" + String(error.message || error));
        } finally { migrate.disabled = false; }
      };
    }

    for (const item of credentials) {
      const row = body.createDiv();
      row.addClass("sch-agent-row");

      const rowHead = row.createDiv();
      rowHead.addClass("sch-agent-head");
      rowHead.createSpan({ text: item.label }).addClass("sch-agent-name");

      const state = rowHead.createSpan({ text: item.configured ? "已配置" : "未配置" });
      state.addClass("sch-agent-pill");
      state.addClass(item.configured ? "sch-agent-ok" : "sch-agent-muted");

      const cost = rowHead.createSpan({ text: item.costLabel });
      cost.addClass("sch-agent-pill");
      cost.addClass(item.cost === "institution" || item.cost === "paid" ? "sch-agent-warn" : "sch-agent-muted");

      if (item.configured && item.masked) {
        const masked = rowHead.createSpan({ text: item.masked });
        masked.setCssStyles({fontFamily: "var(--font-monospace)"});
        masked.setCssStyles({fontSize: "12px"});
        masked.setCssStyles({color: "var(--text-muted)"});
      }

      const meta = row.createDiv();
      meta.addClass("sch-agent-meta");
      meta.setCssStyles({whiteSpace: "pre-wrap"});
      const source = SCH_CREDENTIAL_SOURCE[item.source] || SCH_CREDENTIAL_SOURCE.missing;
      const lines = ["用途：" + item.purpose];
      if (item.configured) lines.push("来源：" + source.text + (source.hint ? "  ——  " + source.hint : ""));
      // What the user loses by leaving it unset. Without this the honest
      // answer to "要不要填" is invisible, and every row looks mandatory.
      else if (item.fallback) lines.push("不配置会怎样：" + item.fallback);
      meta.setText(lines.join("\n"));

      const actions = row.createDiv();
      actions.addClass("sch-agent-actions");

      const input = actions.createEl("input", { type: "password" });
      input.placeholder = item.configured ? "填入新值以替换" : "粘贴 " + item.envVar;
      // Never pre-filled: the Bridge only ever returns a mask, and echoing a
      // mask into an editable field invites saving the mask as the key.
      input.value = "";

      const save = actions.createEl("button", { text: "保存" });
      save.addClass("mod-cta");
      save.onclick = async () => {
        const value = String(input.value || "").trim();
        if (!value) { new Y.Notice("请先填写 " + item.envVar + "。"); return; }
        save.disabled = true;
        try {
          const result = await schMaterialBridgeJson(plugin, "/v1/settings/credentials", {
            method: "POST", body: JSON.stringify({ envVar: item.envVar, value }),
          });
          // Only the mask is echoed back, and only the mask is shown.
          new Y.Notice(item.label + " 已保存：" + result.masked);
          input.value = "";
          render();
        } catch (error) {
          // Server-side format validation lands here; the value is not saved.
          new Y.Notice(item.label + " 未保存：" + String(error.message || error));
        } finally { save.disabled = false; }
      };

      if (item.applyUrl) {
        const apply = actions.createEl("a", { text: "去申请 ↗", href: item.applyUrl });
        apply.setCssStyles({fontSize: "12px"});
        apply.setCssStyles({alignSelf: "center"});
        apply.setAttr && apply.setAttr("rel", "noopener");
      }
    }
  };

  refresh.onclick = () => { render(); };
  render();
}

function schRenderCcSwitch(container, ccSwitch) {
  const box = container.createDiv();
  box.addClass("sch-agent-row");
  const head = box.createDiv();
  head.addClass("sch-agent-head");
  head.createSpan({ text: "CC Switch" }).addClass("sch-agent-name");
  const pill = head.createSpan({ text: ccSwitch.installed ? "已安装" : "未检测到" });
  pill.addClass("sch-agent-pill");
  pill.addClass(ccSwitch.installed ? "sch-agent-ok" : "sch-agent-muted");

  const meta = box.createDiv();
  meta.addClass("sch-agent-meta");
  if (!ccSwitch.installed) {
    meta.setText("未找到 CC Switch。上方显示的供应商信息直接来自各 Agent 自己的配置文件。");
    return;
  }
  const lines = ["共 " + (ccSwitch.providers || []).length + " 个供应商配置（只读）。要切换供应商请在 CC Switch 里操作，本插件不会修改它的数据。"];
  if (ccSwitch.note) lines.push("⚠ " + ccSwitch.note);
  const byApp = {};
  for (const p of ccSwitch.providers || []) {
    byApp[p.appType] = byApp[p.appType] || [];
    byApp[p.appType].push(p.name);
  }
  for (const app of Object.keys(byApp)) {
    lines.push(app + "：" + byApp[app].join("、"));
  }
  meta.setText(lines.join("\n"));
  meta.setCssStyles({whiteSpace: "pre-wrap"});
}


const SCH_MATERIAL_DEFAULT_SKILLS = [
  "sch-data-normalize",
  "sch-data-plot",
  "sch-data-profile-audit",
  "sch-data-classifier",
  "sch-data-cleaning-plan",
  "nature-figure",
];
function schMaterialSkillAllowlist(plugin) {
  const configured = plugin?.settings?.materialAgentSkillAllowlist;
  const names = Array.isArray(configured) ? configured.map(String) : SCH_MATERIAL_DEFAULT_SKILLS;
  const allowed = new Set(names);
  const legacyDefaults = ["sch-data-plot", "sch-data-profile-audit", "sch-data-classifier", "sch-data-cleaning-plan"];
  const isLegacyDefault = legacyDefaults.every((name) => allowed.has(name))
    && [...allowed].every((name) => legacyDefaults.includes(name) || name === "nature-figure");
  if (isLegacyDefault) {
    allowed.add("nature-figure");
    allowed.add("sch-data-normalize");
  }
  return allowed;
}
async function schMaterialAllowedSkillCatalog(plugin) {
  const catalog = await schMaterialBridgeJson(plugin, "/v1/skills");
  const allowed = schMaterialSkillAllowlist(plugin);
  return (catalog.skills || []).filter((entry) => entry?.name && allowed.has(String(entry.name)));
}
async function schMaterialRunAllowedSkill(plugin, name, input) {
  if (!schMaterialSkillAllowlist(plugin).has(String(name))) {
    throw new Error(`Skill「${name}」未在设置 → 织研者 Agent → 素材库 Agent 可调用 Skills 中启用`);
  }
  return schMaterialRunSkill(plugin, name, input);
}
function schMaterialFileStem(path) {
  const name = String(path || "").split("/").pop() || "normalized";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}
async function schMaterialRegisterNormalizedDataset(library, sourceItem, readyPath) {
  const path = String(readyPath || "").replace(/\\/g, "/");
  if (!/\.csv$/i.test(path)) throw new Error("规范化未返回可绘图的 CSV 路径");
  let item = library.data.items.find((entry) => entry?.path === path);
  if (!item) {
    item = {
      id: Ml(), path, name: schMaterialFileStem(path), category: String(sourceItem?.category || ""),
      addedAt: new Date().toISOString(),
    };
    library.data.items.push(item);
    await library.save();
  }
  return item;
}
async function schMaterialWaitForVaultFile(vault, path) {
  for (let attempt = 0; attempt < 25; attempt++) {
    if (vault.getAbstractFileByPath(path) instanceof De.TFile) return true;
    await new Promise((resolve) => window.setTimeout(resolve, 200));
  }
  return false;
}
function schDescribeMaterialRuntimeFailure(error) {
  let state = "absent";
  try { state = schRuntimeBootstrap.status(schRuntimeRoot()).state; }
  catch (_) { /* absent is the safe diagnosis when status itself is unreadable */ }
  const detail = String(error?.message || error || "").trim();
  if (state === "absent") {
    return `本地运行时尚未安装完成。Scholarium 已尝试自动下载并校验；请检查网络后重试。离线时可把 manifest.json 和运行时包放入 %LOCALAPPDATA%\\Scholarium\\runtime\\incoming 后重试。${detail ? ` 技术细节：${detail}` : ""}`;
  }
  if (state === "degraded") {
    return `本地运行时文件不完整或校验失败，系统已拒绝启动它，Vault 原文件未被改动。请重试安装，或将一套校验匹配的 manifest.json 与运行时包放入 incoming 目录。${detail ? ` 技术细节：${detail}` : ""}`;
  }
  if (/ECONNREFUSED|ECONNRESET|fetch failed|ETIMEDOUT|socket hang up|启动超时|监听前退出/i.test(detail)) {
    return `本地 Bridge 未能启动或没有响应。插件已经自动重试；请关闭再启用 Scholarium 后重试，若仍失败请保留这段信息。${detail ? ` 技术细节：${detail}` : ""}`;
  }
  if (/未在.*启用|未在.*允许|not.*allow/i.test(detail)) {
    return `数据规范化 Skill 未在素材库允许列表中启用。请在 Scholarium 设置的素材库 Agent Skill 列表中启用 sch-data-normalize 后重试。${detail ? ` 技术细节：${detail}` : ""}`;
  }
  if (/未发现.*Skill|not found|404/i.test(detail)) {
    return `已启动的运行时没有注册 sch-data-normalize，插件与运行时版本可能不匹配。请重新启用插件以触发同版本运行时校验。${detail ? ` 技术细节：${detail}` : ""}`;
  }
  return `无法读取文件结构。${detail ? ` ${detail}` : "请重试。"}`;
}
async function schOpenMaterialNormalization(library, item) {
  const plugin = library?.plugin;
  if (!plugin || !item?.path) throw new Error("未找到要规范化的素材文件");
  const modal = new De.Modal(plugin.app);
  modal.onOpen = async () => {
    const root = modal.contentEl;
    const legacy = /\.xls$/i.test(item.path);
    root.empty();
    root.addClass("sch-material-normalize-modal");
    root.createEl("h2", { text: "导出为规范化 CSV" });
    root.createEl("p", {
      cls: "setting-item-description",
      text: "选择工作表和表头，导出后可打开 CSV 绘图。原工作簿保持只读。",
    });
    root.createEl("code", { cls: "sch-material-normalize-source", text: item.path.split("/").pop(), attr: { title: item.path } });
    const status = root.createDiv({ cls: "sch-material-normalize-status", text: "正在读取工作表…", attr: { role: "status" } });
    const fields = root.createDiv({ cls: "sch-material-normalize-fields" });
    const actions = root.createDiv({ cls: "sch-material-plot-actions" });
    actions.createEl("button", { text: "取消" }).onclick = () => modal.close();
    const run = actions.createEl("button", { text: "导出 CSV", cls: "mod-cta" });
    run.disabled = true;
    let sheetSelect = null;
    const labeled = (name) => {
      const label = fields.createEl("label", { cls: "sch-material-normalize-field" });
      label.createSpan({ text: name });
      return label;
    };
    const sheetField = labeled("工作表");
    const headerInput = labeled("表头行").createEl("input", {
      attr: { type: "number", min: "1", step: "1", placeholder: "自动识别" },
    });
    headerInput.setAttribute("aria-label", "表头行，可留空自动识别");
    const formulaMode = labeled("公式处理").createEl("select", { attr: { "aria-label": "公式读取模式" } });
    formulaMode.createEl("option", { text: "公式缓存值（默认）", attr: { value: "cached" } });
    if (!legacy) {
      formulaMode.createEl("option", { text: "保留公式文本", attr: { value: "formula_text" } });
      formulaMode.createEl("option", { text: "发现公式即拒绝", attr: { value: "reject" } });
    }
    const allowLabel = fields.createEl("label", { cls: "sch-material-normalize-check" });
    const allowMissing = allowLabel.createEl("input", { attr: { type: "checkbox" } });
    allowLabel.createSpan({ text: "将缺少缓存的公式留空" });
    allowLabel.hidden = legacy;
    formulaMode.onchange = () => { allowLabel.hidden = legacy || formulaMode.value !== "cached"; };
    try {
      const inspection = await schMaterialRunSkill(plugin, "sch-data-normalize", { mode: "inspect", data_path: item.path });
      const sheets = Array.isArray(inspection?.manifest?.workbook?.sheets) ? inspection.manifest.workbook.sheets : [];
      const visible = sheets.filter((sheet) => String(sheet?.state || "visible") === "visible" && String(sheet?.name || "").trim());
      if (!visible.length) throw new Error("工作簿没有可见工作表。");
      sheetSelect = sheetField.createEl("select", { attr: { "aria-label": "选择要规范化的工作表" } });
      visible.forEach((sheet) => sheetSelect.createEl("option", { text: sheet.name, attr: { value: String(sheet.index) } }));
      status.setText(`已读取 ${visible.length} 个可见工作表。`);
      run.disabled = false;
    } catch (error) {
      status.setText(schDescribeMaterialRuntimeFailure(error));
      return;
    }
    run.onclick = async () => {
      const sheet = String(sheetSelect?.value || "").trim();
      if (sheetSelect && !sheet) { status.setText("请先选择一个工作表；系统不会替你猜测。" ); return; }
      run.disabled = true;
      status.setText("正在规范化；原文件保持只读…");
      try {
        const input = { data_path: item.path, output_root: schMaterialsRoot(plugin), formula_mode: formulaMode.value };
        if (sheet) input.sheet = Number(sheet);
        const headerRow = Number(headerInput.value);
        if (headerInput.value && (!Number.isInteger(headerRow) || headerRow < 1)) throw new Error("表头行必须为正整数。");
        if (Number.isInteger(headerRow) && headerRow > 0) input.header_row = headerRow;
        if (allowMissing.checked) input.allow_missing_formula_cache = true;
        const response = await schMaterialRunSkill(plugin, "sch-data-normalize", input);
        const manifest = response?.manifest || {};
        const readyPath = String(manifest?.ready_for?.data_path || "");
        const normalized = await schMaterialRegisterNormalizedDataset(library, item, readyPath);
        status.setText(`规范化完成：${readyPath}。原文件未被修改。`);
        run.remove();
        const open = actions.createEl("button", { text: "打开 CSV 绘图", cls: "mod-cta" });
        open.onclick = async () => {
          open.disabled = true;
          const ready = await schMaterialWaitForVaultFile(plugin.app.vault, readyPath);
          if (!root.isConnected) return;
          if (!ready) {
            status.setText("CSV 已导出，Obsidian 索引还未更新。可稍后再点一次打开绘图。");
            open.disabled = false;
            return;
          }
          modal.close();
          await schOpenMaterialWorkbench(library, normalized);
        };
        library.rerender();
      } catch (error) {
        status.setText(`规范化失败：${error?.message || error}`);
        run.disabled = false;
      }
    };
  };
  modal.onClose = () => modal.contentEl.empty();
  modal.open();
}
function schRenderMaterialAgentSkillSettings(container, plugin) {
  const section = container.createDiv({ cls: "sch-material-skill-settings" });
  const heading = section.createDiv({ cls: "sch-material-skill-settings-head" });
  const title = heading.createDiv();
  title.createEl("strong", { text: "素材库 Agent 可调用 Skills" });
  title.createDiv({ cls: "setting-item-description", text: "可执行型 Skill 由受限 Runner 调用；只有 SKILL.md 的指导型 Skill 会交给本地只读 Agent 转换为受控绘图配置。每次调用都会写入素材操作日志。" });
  const actions = heading.createDiv({ cls: "sch-material-skill-settings-actions" });
  const enableAll = actions.createEl("button", { text: "全部启用" });
  const disableAll = actions.createEl("button", { text: "全部关闭" });
  const refresh = actions.createEl("button", { text: "刷新目录" });
  const status = section.createDiv({ cls: "sch-material-skill-status", text: "正在读取本机 Bridge Skill 目录…" });
  const list = section.createDiv({ cls: "sch-material-skill-list" });
  let catalog = [];
  const saveNames = async (names) => {
    plugin.settings.materialAgentSkillAllowlist = [...new Set(names.map(String))].sort();
    await plugin.saveSettings();
  };
  const paint = () => {
    list.empty();
    const allowed = schMaterialSkillAllowlist(plugin);
    status.setText(catalog.length ? `已发现 ${catalog.length} 个 Skills，已启用 ${catalog.filter((entry) => allowed.has(String(entry.name))).length} 个。` : "Bridge 未返回可用 Skills。请确认本机 Agent Bridge 已启动。");
    catalog.forEach((entry) => {
      const row = list.createEl("label", { cls: "sch-material-skill-row" });
      const checkbox = row.createEl("input", { attr: { type: "checkbox" } });
      checkbox.checked = allowed.has(String(entry.name));
      checkbox.setAttribute("aria-label", `启用素材库 Agent Skill：${String(entry.name)}`);
      row.classList.toggle("is-enabled", checkbox.checked);
      const copy = row.createSpan({ cls: "sch-material-skill-row-copy" });
      copy.createEl("strong", { text: String(entry.name) });
      copy.createSpan({ text: `${entry.executable ? "可执行工具" : "Agent 指导"} · ${String(entry.description || entry.subtitle || entry.title || "本机 Bridge Skill")}` });
      checkbox.onchange = async () => {
        const next = schMaterialSkillAllowlist(plugin);
        checkbox.checked ? next.add(String(entry.name)) : next.delete(String(entry.name));
        await saveNames([...next]);
        paint();
      };
    });
  };
  const load = async () => {
    status.setText("正在读取本机 Bridge Skill 目录…");
    try {
      const payload = await schMaterialBridgeJson(plugin, "/v1/skills");
      catalog = (payload.skills || []).filter((entry) => entry?.name).sort((a, b) => String(a.name).localeCompare(String(b.name)));
      paint();
    } catch (error) {
      catalog = [];
      list.empty();
      status.setText(`无法连接 Bridge：${error.message || error}`);
    }
  };
  enableAll.onclick = async () => { await saveNames(catalog.map((entry) => entry.name)); paint(); };
  disableAll.onclick = async () => { await saveNames([]); paint(); };
  refresh.onclick = load;
  load();
  return section;
}
async function schMaterialRunSkill(plugin, name, input) {
  const base = plugin.app.vault.adapter.getBasePath?.();
  if (!base) throw new Error("当前 Vault 不是本地桌面 Vault，无法安全读取素材数据");
  const catalog = await schMaterialBridgeJson(plugin, "/v1/skills");
  const skill = (catalog.skills || []).find((entry) => entry && entry.name === name);
  if (!skill) throw new Error(`Bridge 未发现 ${name} Skill；请重启本机 Agent Bridge 后重试`);
  return schMaterialBridgeJson(plugin, "/v1/skills/run", {
    method: "POST",
    body: JSON.stringify({ skillId: skill.id, workspace: base, input: JSON.stringify(input) }),
  });
}
function schMaterialSelectedValues(select) {
  return Array.from(select.selectedOptions || []).map((option) => option.value).filter(Boolean);
}
async function schMaterialPlotVersions(plugin, sourcePath) {
  const root = schMaterialsRoot(plugin);
  const manifests = plugin.app.vault.getFiles().filter((file) => file.path.startsWith(root + "/_analysis/") && /\/plot-manifest\.json$/i.test(file.path));
  const versions = [];
  for (const manifestFile of manifests) {
    try {
      const manifest = JSON.parse(await plugin.app.vault.adapter.read(manifestFile.path));
      if ((manifest?.skill === "sch-data-plot" || manifest?.skill === "sch-data-plot-v2") && manifest?.source?.path === sourcePath && manifest?.plot) {
        versions.push({ file: manifestFile.path, manifest });
      }
    } catch (_) { /* A partial or manually edited manifest is not an editable chart version. */ }
  }
  return versions.sort((left, right) => String(right.manifest.created_at || "").localeCompare(String(left.manifest.created_at || "")));
}
// ── Plot style patch plumbing (chat commands + LLM-translated patches) ──
// Extra visual-only chart_style keys beyond the base panel controls. Every key
// mirrors the bounded schema in skills/sch-data-plot/scripts/generate_plot.py.
const SCH_PLOT_EXTRA_STYLE_KEYS = ["show_peaks", "fig_size", "spines", "border_width", "title_size", "label_size", "tick_size", "x_label", "y_label", "y_range", "legend", "marker_size", "line_style", "tick_count", "journal_preset", "bands"];
const SCH_PLOT_HELP_HTML = '我能理解的指令举例：<code>换成柱状图/折线图/散点图</code>、<code>线宽改为3</code>、<code>虚线/实线</code>、<code>显示/隐藏网格</code>、<code>显示数据点</code>、<code>标题为…</code>、<code>深色样式</code>、<code>截取 10 到 20</code>、<code>y轴 0 到 100</code>（视图缩放）、<code>图片改成 800×600</code>、<code>加完整边框 / 去掉上边框</code>、<code>边框宽度改为2</code>、<code>x轴标签为 Time (min)</code>、<code>图例放右边 / 隐藏图例</code>、<code>标题字号 22</code>、<code>在 y=0 加基线</code>、<code>清除标注</code>。也可以用自然语言描述其他样式调整，我会让绘图 Agent 翻译成样式补丁。注意：基线校正/扣背景属于数据处理，需要用派生数据流程，不能在这里做。';
function schPlotClamp(value, lo, hi) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null;
}
// undefined = 字段缺失或非法；null = 显式重置；[lo, hi] = 设置视图区间
function schPlotRange(value) {
  if (value === null) return null;
  if (Array.isArray(value) && value.length === 2) {
    const lo = Number(value[0]), hi = Number(value[1]);
    if (Number.isFinite(lo) && Number.isFinite(hi) && lo < hi) return [lo, hi];
  }
  return undefined;
}
// 白名单校验 + 数值钳制。规则与 generate_plot.py 的 chart_style() 保持一致：
// LLM 或正则翻译出的 patch 只有通过这些字段才能生效，永不执行 AI 代码。
function schPlotSanitizeStylePatch(patch, headers = []) {
  const result = { payload: {}, style: {}, notes: [] };
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return result;
  const note = (text) => result.notes.push(text);
  if (typeof patch.title === "string" && patch.title.trim()) {
    result.payload.title = patch.title.trim().slice(0, 180);
    note(`标题 → ${result.payload.title}`);
  }
  const kindValue = String(patch.plot_kind || "").toLowerCase();
  if (["line", "scatter", "bar"].includes(kindValue)) {
    result.payload.plot_kind = kindValue;
    note(`图表类型 → ${{ line: "折线图", scatter: "散点图", bar: "柱状图" }[kindValue]}`);
  }
  if (Array.isArray(headers) && headers.length) {
    if (typeof patch.x_column === "string" && headers.includes(patch.x_column)) {
      result.payload.x_column = patch.x_column;
      note(`X 轴 → ${patch.x_column}`);
    }
    if (Array.isArray(patch.y_columns)) {
      const cols = patch.y_columns.map(String).filter((col) => headers.includes(col)).slice(0, 6);
      if (cols.length) {
        result.payload.y_columns = cols;
        note(`Y 轴 → ${cols.join("、")}`);
      }
    }
  }
  // 允许平铺或嵌套在 chart_style 下两种写法
  const s = { ...patch, ...(patch.chart_style && typeof patch.chart_style === "object" ? patch.chart_style : {}) };
  if (typeof s.show_peaks === "boolean") { result.style.show_peaks = s.show_peaks; note(s.show_peaks ? "显示各曲线最高点" : "隐藏最高点标记"); }
  const themeId = String(s.theme || "").toLowerCase();
  if (["publication", "soft", "dark"].includes(themeId)) {
    result.style.theme = themeId;
    note(`样式 → ${{ publication: "科研出版", soft: "柔和展示", dark: "深色演示" }[themeId]}`);
  }
  const markersValue = String(s.markers || "").toLowerCase();
  if (["auto", "all", "none"].includes(markersValue)) {
    result.style.markers = markersValue;
    note(`数据点 → ${{ auto: "自动", all: "显示", none: "不显示" }[markersValue]}`);
  }
  if (typeof s.show_grid === "boolean") {
    result.style.show_grid = s.show_grid;
    note(`网格 → ${s.show_grid ? "开" : "关"}`);
  }
  const lw = schPlotClamp(s.line_width, 1, 6);
  if (lw !== null) {
    result.style.line_width = Math.round(lw * 10) / 10;
    note(`线宽 → ${result.style.line_width}`);
  }
  const lineStyle = String(s.line_style || "").toLowerCase();
  if (["solid", "dashed", "dotted"].includes(lineStyle)) {
    result.style.line_style = lineStyle;
    note(`线型 → ${{ solid: "实线", dashed: "虚线", dotted: "点线" }[lineStyle]}`);
  }
  const ms = schPlotClamp(s.marker_size, 1, 10);
  if (ms !== null) {
    result.style.marker_size = Math.round(ms * 10) / 10;
    note(`数据点大小 → ${result.style.marker_size}`);
  }
  const xr = schPlotRange(s.x_range);
  if (xr !== undefined) {
    result.style.x_range = xr;
    note(xr ? `X 视图区间 → ${xr[0]}–${xr[1]}（视觉缩放）` : "X 视图区间 → 已重置");
  }
  const yr = schPlotRange(s.y_range);
  if (yr !== undefined) {
    result.style.y_range = yr;
    note(yr ? `Y 视图区间 → ${yr[0]}–${yr[1]}（视觉缩放）` : "Y 视图区间 → 已重置");
  }
  if (Array.isArray(s.annotations)) {
    const list = [];
    for (const entry of s.annotations.slice(0, 8)) {
      if (!entry || typeof entry !== "object") continue;
      const type = String(entry.type || "").toLowerCase();
      const value = Number(entry.value);
      if (!["hline", "vline"].includes(type) || !Number.isFinite(value)) continue;
      list.push({ type, value, label: String(entry.label || "").trim().slice(0, 60) });
    }
    result.style.annotations = list;
    note(list.length ? `标注线 → ${list.length} 条` : "标注线 → 全部清除");
  }
  if (s.series_colors && typeof s.series_colors === "object" && !Array.isArray(s.series_colors)) {
    const colors = {};
    for (const [col, color] of Object.entries(s.series_colors).slice(0, 12)) {
      if (/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(String(color || "").trim())) colors[String(col)] = String(color).trim().toLowerCase();
    }
    if (Object.keys(colors).length) {
      result.style.series_colors = colors;
      note(`系列颜色 → ${Object.keys(colors).join("、")}`);
    }
  }
  if (Array.isArray(s.fig_size) && s.fig_size.length === 2) {
    const w = schPlotClamp(s.fig_size[0], 400, 2400);
    const h = schPlotClamp(s.fig_size[1], 300, 1800);
    if (w !== null && h !== null) {
      result.style.fig_size = [Math.round(w), Math.round(h)];
      note(`画布尺寸 → ${Math.round(w)}×${Math.round(h)} px`);
    }
  }
  if (s.spines && typeof s.spines === "object" && !Array.isArray(s.spines)) {
    const spines = {};
    for (const side of ["top", "right", "left", "bottom"]) {
      if (typeof s.spines[side] === "boolean") spines[side] = s.spines[side];
    }
    if (Object.keys(spines).length) {
      result.style.spines = spines;
      note(`边框 → ${{ top: "上", right: "右", left: "左", bottom: "下" }[Object.keys(spines)[0]] || ""}边等 ${Object.keys(spines).length} 处调整`);
    }
  }
  const bw = schPlotClamp(s.border_width, 0.5, 4);
  if (bw !== null) {
    result.style.border_width = Math.round(bw * 10) / 10;
    note(`边框宽度 → ${result.style.border_width}`);
  }
  const titleSize = schPlotClamp(s.title_size, 10, 40);
  if (titleSize !== null) {
    result.style.title_size = Math.round(titleSize * 10) / 10;
    note(`标题字号 → ${result.style.title_size}`);
  }
  const labelSize = schPlotClamp(s.label_size, 8, 24);
  if (labelSize !== null) {
    result.style.label_size = Math.round(labelSize * 10) / 10;
    note(`标签字号 → ${result.style.label_size}`);
  }
  const tickSize = schPlotClamp(s.tick_size, 6, 20);
  if (tickSize !== null) {
    result.style.tick_size = Math.round(tickSize * 10) / 10;
    note(`刻度字号 → ${result.style.tick_size}`);
  }
  for (const [key, label] of [["x_label", "X 轴标签"], ["y_label", "Y 轴标签"]]) {
    if (typeof s[key] === "string") {
      result.style[key] = s[key].trim().slice(0, 60) || null;
      note(result.style[key] ? `${label} → ${result.style[key]}` : `${label} → 恢复默认`);
    } else if (s[key] === null) {
      Object.assign(result.style, { [key]: null });
      note(`${label} → 恢复默认`);
    }
  }
  const legend = String(s.legend || "").toLowerCase();
  if (["bottom", "right", "none"].includes(legend)) {
    result.style.legend = legend;
    note(`图例 → ${{ bottom: "底部", right: "右侧", none: "隐藏" }[legend]}`);
  }
  const tickCount = schPlotClamp(s.tick_count, 3, 10);
  if (tickCount !== null) {
    result.style.tick_count = Math.round(tickCount);
    note(`刻度数量 → ${result.style.tick_count}`);
  }
  const jp = String(s.journal_preset || "").toLowerCase();
  if (["default", "nature_1col", "nature_2col", "acs_1col", "acs_2col"].includes(jp)) {
    result.style.journal_preset = jp;
    note(`期刊栏宽 → ${{ default: "默认画布", nature_1col: "Nature 单栏 (89mm)", nature_2col: "Nature 双栏 (183mm)", acs_1col: "ACS 单栏 (84mm)", acs_2col: "ACS 双栏 (178mm)" }[jp]}`);
  }
  if (Array.isArray(s.bands)) {
    const bands = [];
    for (const entry of s.bands.slice(0, 6)) {
      if (!entry || typeof entry !== "object") continue;
      const axis = String(entry.axis || "x").toLowerCase();
      const minV = Number(entry.min), maxV = Number(entry.max);
      if ((axis !== "x" && axis !== "y") || !Number.isFinite(minV) || !Number.isFinite(maxV) || minV >= maxV) continue;
      bands.push({ axis, min: minV, max: maxV, label: String(entry.label || "").trim().slice(0, 60) });
    }
    result.style.bands = bands;
    note(bands.length ? `指定区间 → ${bands.length} 个` : "指定区间 → 全部清除");
  }
  return result;
}
// 通过 Bridge 的只读 Agent 把自然语言指令翻译成样式 patch 文本。
async function schMaterialRunPlotAgent(plugin, prompt) {
  const catalog = await schMaterialBridgeJson(plugin, "/v1/agents");
  const agents = catalog.agents || [];
  const agent = agents.find((entry) => entry && entry.id === "claude" && entry.installed) || agents.find((entry) => entry && entry.installed);
  if (!agent) throw new Error("未检测到本机可用的只读 Agent");
  // cwd 必须落在 Bridge 的 allowedRoots 内：优先使用 Bridge 自己配置的工作区根
  // （GET /v1/workspace 返回的就是它运行时认可的那个根）；拿不到则不传 cwd，
  // 让 Bridge 用默认根。切勿传 Vault 根——它通常不在 allowedRoots 里。
  let cwd = "";
  try {
    const ws = await schMaterialBridgeJson(plugin, "/v1/workspace");
    if (ws && ws.root && ws.isDirectory) cwd = String(ws.root);
  } catch (_) { /* keep cwd empty: bridge falls back to its own configured root */ }
  const taskBody = { agentId: agent.id, prompt, permission: "read", execute: true };
  if (cwd) taskBody.cwd = cwd;
  const created = await schMaterialBridgeJson(plugin, "/v1/tasks", {
    method: "POST",
    body: JSON.stringify(taskBody),
  });
  for (let attempt = 0; attempt < 240; attempt++) {
    const task = await schMaterialBridgeJson(plugin, `/v1/tasks/${created.id}`);
    const status = String(task.status || "");
    if (["completed", "failed", "cancelled"].includes(status)) {
      const events = Array.isArray(task.events) ? task.events : [];
      if (status !== "completed") {
        const failure = events.filter((event) => event.type === "error").at(-1);
        throw new Error((failure && failure.text) || `Agent 任务结束：${status}`);
      }
      const done = events.filter((event) => event.type === "result").at(-1);
      return String((done && done.text) || "");
    }
    await new Promise((resolve) => window.setTimeout(resolve, 900));
  }
  throw new Error("等待绘图 Agent 超时");
}
function schMaterialApplyPlotVersion(version, controls, hooks = {}) {
  const plot = version?.manifest?.plot;
  if (!plot) return;
  const { xSelect, yList, kind, title, theme, markers, grid, lineWidth, xMin, xMax, annList, seriesColors, extraStyle } = controls || {};
  if (!xSelect || !yList) return;
  if (plot.x_column) xSelect.value = String(plot.x_column);
  const selected = new Set(Array.isArray(plot.y_columns) ? plot.y_columns.map(String) : []);
  yList.querySelectorAll(".plt-y-item").forEach((el) => el.classList.toggle("plt-selected", selected.has(el.dataset.value)));
  if (["line", "scatter", "bar"].includes(plot.kind)) kind.value = plot.kind;
  title.value = String(plot.title || "");
  const style = plot.chart_style || {};
  if (["publication", "soft", "dark"].includes(style.theme)) theme.value = style.theme;
  if (["auto", "all", "none"].includes(style.markers)) markers.value = style.markers;
  grid.checked = style.show_grid !== false;
  const width = Number(style.line_width);
  if (Number.isFinite(width)) lineWidth.value = String(Math.min(6, Math.max(1, width)));
  // Visual-only extras: view zoom, overlay annotations, series colors.
  if (xMin && xMax) {
    const range = Array.isArray(style.x_range) ? style.x_range : null;
    xMin.value = range ? String(range[0]) : "";
    xMax.value = range ? String(range[1]) : "";
  }
  if (annList && hooks.addAnnRow) {
    annList.empty();
    (Array.isArray(style.annotations) ? style.annotations : []).forEach((note) => {
      if (note && (note.type === "hline" || note.type === "vline") && Number.isFinite(Number(note.value))) {
        hooks.addAnnRow(note.type, String(note.value), String(note.label || ""));
      }
    });
  }
  if (seriesColors) {
    Object.keys(seriesColors).forEach((key) => delete seriesColors[key]);
    const saved = style.series_colors && typeof style.series_colors === "object" ? style.series_colors : {};
    Object.keys(saved).forEach((key) => { seriesColors[key] = String(saved[key]); });
    if (hooks.renderColorRows) hooks.renderColorRows();
  }
  // Extra visual-only style keys (canvas size, spines, fonts, legend, …) are
  // restored through the same whitelist the chat patch path uses.
  if (extraStyle) {
    Object.keys(extraStyle).forEach((key) => delete extraStyle[key]);
    const extra = schPlotSanitizeStylePatch(style).style;
    SCH_PLOT_EXTRA_STYLE_KEYS.forEach((key) => {
      if (extra[key] !== undefined && extra[key] !== null) extraStyle[key] = extra[key];
    });
    if (hooks.syncStylePanel) hooks.syncStylePanel();
  }
}
async function schMaterialPlotAuditEntries(plugin, sourcePath) {
  try {
    const state = await plugin.loadData();
    const rows = Array.isArray(state?.materialPlotAudit) ? state.materialPlotAudit : [];
    return rows.filter((entry) => entry?.sourcePath === sourcePath).slice(-100).reverse();
  } catch (_) {
    return [];
  }
}
async function schMaterialAppendPlotAudit(plugin, sourcePath, entry) {
  const row = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    sourcePath,
    actor: String(entry.actor || "系统"),
    action: String(entry.action || "操作"),
    detail: String(entry.detail || ""),
    skill: entry.skill ? String(entry.skill) : "",
    status: String(entry.status || "done"),
    version: entry.version ? String(entry.version) : "",
  };
  await plugin.updateData((state) => {
    const rows = Array.isArray(state.materialPlotAudit) ? state.materialPlotAudit : [];
    rows.push(row);
    state.materialPlotAudit = rows.slice(-500);
  });
  return row;
}
async function schOpenMaterialPlotter(plugin, item, existingVersion = null, mount = null) {
  return openPlotStudioV2(plugin, item, existingVersion, mount, {
    readDelimitedText: schMaterialReadDelimitedText,
    readWorkbook: async (path, selection) => {
      const response = await schMaterialRunSkill(plugin, "sch-data-normalize", { mode: "inspect", plot_table: true, data_path: path, ...selection });
      const workbook = response?.manifest;
      if (!workbook?.table || workbook.selection?.formula_mode !== "cached") throw new Error("当前本机运行时尚未支持 XLSX 直读，请更新或重新加载运行时。");
      return workbook;
    },
    appendAudit: schMaterialAppendPlotAudit,
    isPlotData: schMaterialIsPlotData,
    sanitizeHTMLToDom: De.sanitizeHTMLToDom,
    listPlotVersions: schMaterialPlotVersions,
  });
}
async function schOpenMaterialDatasetPicker(plugin) {
  const state = await plugin.loadData();
  const datasets = (state?.materialLibrary?.items || []).filter(schMaterialIsPlotData);
  if (!datasets.length) { new Eo.Notice("素材库中尚无可绘图的数据文件。请先导入数据文件。"); return; }
  const modal = new Eo.Modal(plugin.app);
  modal.onOpen = () => {
    const root = modal.contentEl; root.empty(); root.addClass("sch-material-picker-modal");
    root.createEl("h2", { text: "选择素材库数据集" });
    root.createEl("p", { text: "选择后由织研者的安全绘图工具读取数据；原始文件保持只读。", cls: "setting-item-description" });
    const select = root.createEl("select", { cls: "sch-material-picker-select" });
    datasets.forEach((entry) => select.createEl("option", { text: `${entry.name} · ${entry.path}`, attr: { value: entry.id } }));
    const actions = root.createDiv({ cls: "sch-material-plot-actions" });
    actions.createEl("button", { text: "取消" }).onclick = () => modal.close();
    actions.createEl("button", { text: "继续绘图", cls: "mod-cta" }).onclick = () => { const picked = datasets.find((entry) => entry.id === select.value); modal.close(); picked && schOpenMaterialPlotter(plugin, picked); };
  };
  modal.onClose = () => modal.contentEl.empty(); modal.open();
}
async function schOpenMaterialWorkbench(library, item, existingVersion = null) {
  const root = library?.container;
  const host = library?.workbenchHost;
  if (!root || !host) return schOpenMaterialPlotter(library.plugin, item, existingVersion);
  root.addClass("mat-workbench-open");
  if (host._pltOutsideSkills) document.removeEventListener("click", host._pltOutsideSkills);
  host.empty();
  host.setAttribute("data-source", item.path || "");
  await schOpenMaterialPlotter(library.plugin, item, existingVersion, {
    contentEl: host,
    onClose: () => {
      root.removeClass("mat-workbench-open");
      host.removeAttribute("data-source");
      library.loadGeneratedImages().finally(() => { if (root.isConnected) library.render(root); });
    },
  });
}

async function schExportWorkbookSheetsToTxt(library, item) {
  const plugin = library?.plugin;
  if (!plugin || !item?.path) return;
  try {
    new Eo.Notice(`正在将 ${item.path.split("/").pop()} 的工作表导出为 TXT…`);
    const response = await schMaterialRunSkill(plugin, "sch-data-normalize", { mode: "export_sheets_txt", data_path: item.path });
    const exportsList = response?.manifest?.exports || [];
    if (!exportsList.length) throw new Error("运行时没有返回导出的工作表文件。");
    const answers = await Promise.all(exportsList.map((entry) => schMaterialWaitForVaultFile(plugin.app.vault, entry.path)));
    const empty = response.manifest.skipped_empty_sheets?.length || 0;
    const missing = exportsList.reduce((sum, entry) => sum + (entry.missing_formula_cache || 0), 0);
    new Eo.Notice(`已准备 ${exportsList.length} 个工作表 TXT${empty ? ` · 跳过 ${empty} 张空表` : ""}${missing ? ` · ${missing} 个公式缺少缓存值` : ""}${answers.every(Boolean) ? "" : " · 部分文件正在等待 Obsidian 索引"}`);
    if (typeof library.rerender === "function") library.rerender();
    else if (library.container) library.render(library.container);
  } catch (error) {
    new Eo.Notice(`导出工作表 TXT 失败：${error?.message || error}`);
  }
}

export function installMaterialPlotting(Vs) {
  const schOriginalMaterialRenderGallery = Vs.prototype.renderGallery;
  Vs.prototype.renderGallery = function (container) {
    schOriginalMaterialRenderGallery.call(this, container);
    const cards = Array.from(container.querySelectorAll(".mat-card"));
    this.filteredItems.forEach((item, index) => {
      if (!schMaterialIsPlotData(item)) return;
      const actions = cards[index]?.querySelector(".mat-card-actions");
      if (!actions || actions.querySelector(".sch-material-plot-action")) return;
      if (/\.(xlsx|xls)$/i.test(String(item.path || ""))) {
        const splitBtn = document.createElement("button");
        splitBtn.textContent = "⇄";
        splitBtn.className = "mat-action-btn sch-material-normalize-action";
        splitBtn.title = "拆分导出各工作表为 <文件名>_<Sheet名>.txt";
        splitBtn.onclick = (event) => { event.stopPropagation(); schExportWorkbookSheetsToTxt(this, item); };
        actions.appendChild(splitBtn);
      }
      const button = document.createElement("button");
      button.textContent = "📈";
      button.className = "mat-action-btn sch-material-plot-action";
      button.title = "织研者数据绘图";
      button.onclick = (event) => { event.stopPropagation(); schOpenMaterialWorkbench(this, item); };
      actions.appendChild(button);
    });
  };
}

export {
  schMaterialIsPlotData,
  schMaterialNeedsNormalization,
  schMaterialIsTiff,
  schMaterialOpenTiff,
  schMaterialPlotVersions,
  schDescribeMaterialRuntimeFailure,
  schOpenMaterialNormalization,
  schExportWorkbookSheetsToTxt,
  schOpenMaterialPlotter,
  schOpenMaterialDatasetPicker,
  schOpenMaterialWorkbench,
  schMaterialRunSkill,
  schRenderMaterialAgentSkillSettings,
  schRenderAgentEnvironment,
  schPlotSanitizeStylePatch,
};
