"use strict";
/**
 * idea-relations 验收测试（dependency-free，node 直跑）。
 *
 * 覆盖首版验收链路（EXP-014 走查）：
 *   1. YAML 往返：多行 YAML 对象列表丢字段（记录既有缺陷），单行 JSON
 *      对象列表完整往返（证明选定的存储约定成立）。
 *   2. 从实验端看到 IDEA-002 / IDEA-003 两条候选及出处。
 *   3. 将 IDEA-003 → EXP-014 确认为 applies_to，写入发起笔记（含 uid/类型/
 *      理由/出处四要素）；从想法端反查到实验。
 *   4. 清空索引重建，确认关系仍在（Markdown 为准）。
 *   5. 目标改名后关系仍能解析（uid 为准）；删除目标后断链被标出。
 *   6. 重复确认同一关系只保存一次；写入期间文件被改则拒绝写入。
 *   7. 忽略写入 related_dismissed 后不再重复出现为候选。
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const assert = require("assert");

const so = require("../tools/schema-objects");
const rel = require("../tools/idea-relations");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "idea-relations-"));

function write(vaultRel, text) {
  const abs = path.join(tmp, vaultRel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text, "utf8");
  return abs;
}
const EXP_UID = "01a17d7e-4ed0-7550-943f-3780ba3a73a4";
const IDEA2_UID = "01a1e767-d8ef-7450-9760-d32f83e495bf";
const IDEA3_UID = "01a220d1-237f-75b7-9100-03ff57b62afa";

/* ── 1. YAML 往返 ── */
{
  const multi = [
    "---",
    "uid: \"" + IDEA3_UID + "\"",
    "display_id: \"IDEA-003\"",
    "type: idea",
    "related:",
    "  - target_uid: \"" + EXP_UID + "\"",
    "    relation: \"applies_to\"",
    "    note: \"为配比筛选提供判别框架\"",
    "---",
    "",
  ].join("\n");
  const { object } = so.parseObject(multi);
  // 记录既有缺陷：多行 YAML 对象列表只剩 target_uid 一行，relation/note 丢。
  assert.strictEqual(object.related.length, 1);
  assert.strictEqual(typeof object.related[0], "string", "多行 YAML 对象列表被读成标量（既有缺陷，禁止该写法）");

  const oneLine = [
    "---",
    "uid: \"" + IDEA3_UID + "\"",
    "display_id: \"IDEA-003\"",
    "type: idea",
    ...rel.emitRelatedLines("related", [{
      target_uid: EXP_UID, relation: "applies_to",
      note: "为配比筛选提供判别框架", evidence: "关联对象：EXP-014",
      confirmed_by: "user", confirmed_at: "2026-11-28T10:00:00.000Z",
    }]),
    "---",
    "",
  ].join("\n");
  const round = so.parseObject(oneLine);
  assert.strictEqual(round.object.related.length, 1);
  assert.strictEqual(round.object.related[0].relation, "applies_to");
  assert.strictEqual(round.object.related[0].note, "为配比筛选提供判别框架");
  // 序列化再读一次：双边往返稳定
  const again = so.parseObject(so.serializeObject(round.object, round.body));
  assert.deepStrictEqual(again.object.related[0].note, "为配比筛选提供判别框架");
}

/* ── 2..7. EXP-014 走查 ── */
const expPath = write("Research/Experiments/EXP-014.md", [
  "---",
  "uid: \"" + EXP_UID + "\"",
  "display_id: \"EXP-014\"",
  "schema_version: 1",
  "type: experiment",
  "created_at: \"2026-10-27T13:13:12.145Z\"",
  "updated_at: \"2026-10-27T13:42:48.386Z\"",
  "title: \"Au@CeO2 的 Pr/Cu 前驱体添加与 540/365 nm 配比筛选\"",
  "project_uid: \"01a11fca-e9e6-7ca4-baa7-ba664814cc7c\"",
  "status: \"designed\"",
  "---",
  "",
  "实验主体内容。",
  "",
].join("\n"));

const idea2Path = write("Research/Ideas/IDEA-002.md", [
  "---",
  "uid: \"" + IDEA2_UID + "\"",
  "display_id: \"IDEA-002\"",
  "schema_version: 1",
  "type: idea",
  "created_at: \"2026-11-17T02:48:25.072Z\"",
  "updated_at: \"2026-11-17T02:48:25.072Z\"",
  "title: \"TA 光谱四种信号的物理原理与判别框架\"",
  "status: \"exploring\"",
  "---",
  "",
  "目的：为 EXP-014 §6.3 的 540/365 nm 双色配比筛选提供光谱学判别基础。",
  "",
].join("\n"));

const idea3Path = write("Research/Ideas/IDEA-003.md", [
  "---",
  "uid: \"" + IDEA3_UID + "\"",
  "display_id: \"IDEA-003\"",
  "schema_version: 1",
  "type: idea",
  "created_at: \"2026-11-28T06:21:46.751Z\"",
  "updated_at: \"2026-11-28T06:21:46.751Z\"",
  "title: \"Burstein–Moss 效应判别框架\"",
  "status: \"exploring\"",
  "---",
  "",
  "为 EXP-013 与 EXP-014 中的掺杂 CeO2 吸收边分析提供物理判别框架。",
  "",
  "关联对象",
  "- EXP-014",
  "",
].join("\n"));

// 旧目录：无 uid 的旧想法，必须在索引里出现（legacy 标记）
// relatedExp 用真实 vault 里的形态：一个字符串里逗号分隔多个目标。
write("Experiments/_ideas/IDEA-004.md", [
  "---",
  "type: idea",
  "display_id: \"IDEA-004\"",
  "title: \"Au/TiO2 光催化瞬态吸收分析\"",
  "relatedExp: [\"[EXP-013 梯度掺杂方案, EXP-014 配比筛选]\"]",
  "---",
  "",
  "旧格式想法正文。",
  "",
].join("\n"));

let index = rel.buildIdeaIndex(tmp);

// 2. 从实验端看到两条候选（IDEA-002 与 IDEA-003 均提及 EXP-014），附出处
const expNeighbors = rel.neighbors(index, EXP_UID);
assert.ok(expNeighbors, "实验节点应存在");
const candIn = expNeighbors.candidates.filter((c) => c.direction === "in");
assert.strictEqual(candIn.length, 2, "EXP-014 应有两条入向候选：" + JSON.stringify(candIn));
assert.ok(candIn.every((c) => c.evidence.length > 0), "候选必须带出处原文");
assert.ok(candIn.some((c) => c.relation === "supports"), "措辞推断应给出 supports 建议");
// 旧想法以 legacy 身份出现，普通反链参与浏览
const legacy = index.nodes.find((n) => n.displayId === "IDEA-004");
assert.ok(legacy && legacy.legacy, "IDEA-004 必须以 legacy 身份入索引");
assert.ok(expNeighbors.untyped.some((u) => u.displayId === "IDEA-004" && u.status === "ok"), "旧 relatedExp 应形成普通反链");
// 一个字符串里逗号分隔的多个旧目标应逐条取出（真实 vault 的 IDEA-004 形态）
const idea4Key = legacy.key;
const idea4Untyped = rel.neighbors(index, idea4Key).untyped;
assert.strictEqual(idea4Untyped.length, 2, "逗号分隔的旧目标应逐条拆出：" + JSON.stringify(idea4Untyped));
assert.ok(idea4Untyped.some((u) => u.displayId === "EXP-014"), "旧列表中的 EXP-014 不应被漏掉");

// 3. 确认 IDEA-003 → EXP-014 为 applies_to（四要素齐全；带 mtime 守卫）
const mtimeBefore = fs.statSync(idea3Path).mtimeMs;
rel.writeRelationToFile(idea3Path, {
  target_uid: EXP_UID, relation: "applies_to",
  note: "为 EXP-014 的掺杂 CeO2 吸收边分析提供 BM/BGR/缺陷态判别框架",
  evidence: "为 EXP-013 与 EXP-014 中的掺杂 CeO2 吸收边分析提供物理判别框架。",
}, { expectedMtimeMs: mtimeBefore });

index = rel.buildIdeaIndex(tmp); // 4. 全量重建后关系仍在（Markdown 为准）
const idea3Nb = rel.neighbors(index, IDEA3_UID);
assert.strictEqual(idea3Nb.confirmedOut.length, 1);
assert.strictEqual(idea3Nb.confirmedOut[0].relation, "applies_to");
const expNb2 = rel.neighbors(index, EXP_UID);
assert.ok(expNb2.confirmedIn.some((c) => c.displayId === "IDEA-003" && c.relation === "applies_to"),
  "反向关系必须由索引生成");
// 已确认的对子不再作为候选出现
assert.ok(!expNb2.candidates.some((c) => c.displayId === "IDEA-003" && c.direction === "in"));

// 6a. 重复确认同一关系只保存一次
rel.writeRelationToFile(idea3Path, {
  target_uid: EXP_UID, relation: "applies_to",
  note: "重复确认", evidence: "重复确认",
});
const afterDup = so.parseObject(fs.readFileSync(idea3Path, "utf8")).object.related;
assert.strictEqual(afterDup.length, 1, "重复确认不得产生第二条记录");
assert.strictEqual(afterDup[0].note, "为 EXP-014 的掺杂 CeO2 吸收边分析提供 BM/BGR/缺陷态判别框架", "原有理由不被覆盖");

// 6b. 缺理由/出处的关系被拒绝
assert.throws(() => rel.writeRelationToFile(idea3Path, {
  target_uid: EXP_UID, relation: "supports", note: "", evidence: "x",
}), /note/);

// 6c. 确认期间文件被修改 → 拒绝写入
const staleMtime = fs.statSync(idea3Path).mtimeMs;
fs.writeFileSync(idea3Path, fs.readFileSync(idea3Path, "utf8") + "\n外部修改。\n", "utf8");
// Consecutive writes can fall within the guard's 1 ms tolerance on Windows.
const editedAt = new Date(staleMtime + 2000);
fs.utimesSync(idea3Path, editedAt, editedAt);
assert.throws(() => rel.writeRelationToFile(idea3Path, {
  target_uid: EXP_UID, relation: "supports", note: "n", evidence: "e",
}, { expectedMtimeMs: staleMtime }), /被修改/);

// 7. 忽略后不再出现为候选
index = rel.buildIdeaIndex(tmp);
rel.writeRelationToFile(idea2Path, { dismiss: true, target_uid: EXP_UID, relation: "supports" });
index = rel.buildIdeaIndex(tmp);
const idea2Nb = rel.neighbors(index, IDEA2_UID);
assert.ok(!idea2Nb.candidates.some((c) => c.relation === "supports" && c.status === "ready"),
  "忽略的同类型候选不再出现");

// 5a. 目标改名（display_id 变化）关系仍能解析：uid 为准
fs.writeFileSync(expPath, fs.readFileSync(expPath, "utf8").replace('display_id: "EXP-014"', 'display_id: "EXP-014-R"'), "utf8");
index = rel.buildIdeaIndex(tmp);
const idea3Nb2 = rel.neighbors(index, IDEA3_UID);
assert.strictEqual(idea3Nb2.confirmedOut.length, 1, "改名后关系仍解析（uid 为准）");
assert.strictEqual(idea3Nb2.confirmedOut[0].displayId, "EXP-014-R");

// 5b. 删除目标 → 断链被标出，原始关系保留
fs.rmSync(expPath);
index = rel.buildIdeaIndex(tmp);
const idea3Nb3 = rel.neighbors(index, IDEA3_UID);
assert.strictEqual(idea3Nb3.broken.length, 1, "删除目标后必须标出断链");
assert.ok(index.warnings.some((w) => w.includes("断链")));
const kept = so.parseObject(fs.readFileSync(idea3Path, "utf8")).object.related;
assert.strictEqual(kept.length, 1, "断链不删原始关系，保留供修正");

fs.rmSync(tmp, { recursive: true, force: true });
console.log("idea-relations: all acceptance checks passed");
