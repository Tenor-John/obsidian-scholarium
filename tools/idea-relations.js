"use strict";
/**
 * idea-relations.js — 想法网络的关系统一读写与索引（schema v1 扩展，首版）。
 *
 * 与 schema-objects.js 同样刻意 dependency-free，Bridge 侧与测试侧共用同一
 * 份约定；Obsidian 插件侧（src/idea-relations.ts）只做薄封装。核心纪律：
 *
 *   1. 已确认关系以 Markdown 为准。每条关系写在发起笔记的 frontmatter
 *      `related:` 里，YAML 块列表 + 单行 JSON 对象项（`- {"target_uid": ...}`）。
 *      这是 Bridge 解析器（parseObject）与 Obsidian parseYaml 双方都能完整
 *      往返的唯一写法——多行 YAML 对象列表会把 relation/note 读丢。
 *   2. 持久引用一律用 uid（UUIDv7）；display_id（EXP-014）只是显示层。
 *      目标改名、换号、移动都不影响关系解析；目标删除则显式标为断链。
 *   3. 反向关系由索引生成，绝不双写。重复确认同一 (target_uid, relation)
 *      只保存一次。
 *   4. 候选与确认状态分开。候选（正文编号、wikilink、共同关联）只存在于
 *      索引层；「忽略」写入 related_dismissed 防止重复骚扰。
 */
const fs = require("fs");
const path = require("path");
const {
  parseObject, serializeObject, readVaultObjects, IDEA_RELATIONS,
} = require("./schema-objects");

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

/* 关系类型封闭词表从 schema-objects 取同一导出（单一事实源）。relates 是
   未细分时的兜底（例如旧 relatedExp 列表转正），但新确认的关系应尽量
   使用具体类型。 */
const RELATIONS = IDEA_RELATIONS;
const RELATION_LABELS = {
  applies_to: "应用于",
  supports: "支撑",
  contradicts: "反驳",
  depends_on: "依赖",
  derives_from: "衍生自",
  refines: "细化",
  relates: "关联",
};

/* 实体编号（显示层）。覆盖 schema 全部前缀，兼容 EXP-007-B 这类分支号。 */
const DISPLAY_ID_RE = /\b(PRJ|Q|HYP|PAPER|EVD|EXP|IDEA|DEC|LES)-(\d{3,})(?:-([A-Z]))?\b/g;
const WIKILINK_RE = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g;

/* ------------------------------------------------------------------ */
/* 关系记录：规范化、去重、序列化                                        */
/* ------------------------------------------------------------------ */

function isRelation(value) {
  return typeof value === "string" && RELATIONS.includes(value);
}

/** 把一条 related 项规范成统一形状；非法输入返回 null。 */
function normalizeRelation(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const targetUid = String(raw.target_uid || "").trim();
  if (!UUID_V7.test(targetUid)) return null;
  const relation = isRelation(String(raw.relation || "")) ? String(raw.relation) : "relates";
  return {
    target_uid: targetUid,
    relation,
    note: String(raw.note || "").trim(),
    evidence: String(raw.evidence || "").trim(),
    confirmed_by: raw.confirmed_by === "user" ? "user" : "user", // 关系只能由人确认
    confirmed_at: ISO.test(String(raw.confirmed_at || "")) ? String(raw.confirmed_at) : "",
  };
}

function parseRelations(object) {
  const confirmed = [];
  for (const raw of Array.isArray(object.related) ? object.related : []) {
    const rel = normalizeRelation(raw);
    if (rel) confirmed.push(rel);
  }
  const dismissed = [];
  for (const raw of Array.isArray(object.related_dismissed) ? object.related_dismissed : []) {
    if (!raw || typeof raw !== "object") continue;
    const targetUid = String(raw.target_uid || "").trim();
    if (!UUID_V7.test(targetUid)) continue;
    dismissed.push({
      target_uid: targetUid,
      relation: isRelation(String(raw.relation || "")) ? String(raw.relation) : "",
      dismissed_at: ISO.test(String(raw.dismissed_at || "")) ? String(raw.dismissed_at) : "",
    });
  }
  return { confirmed, dismissed };
}

/**
 * 写入一条已确认关系（幂等）。同一 (target_uid, relation) 重复确认只保存
 * 一次；同一 target 的更具体类型优先于 relates。返回新的 related 数组。
 */
function upsertRelation(related, rel) {
  const next = Array.isArray(related) ? related.slice() : [];
  const idx = next.findIndex((r) => r.target_uid === rel.target_uid && r.relation === rel.relation);
  if (idx >= 0) {
    const merged = { ...next[idx] };
    if (rel.note && !merged.note) merged.note = rel.note;
    if (rel.evidence && !merged.evidence) merged.evidence = rel.evidence;
    if (rel.confirmed_at) merged.confirmed_at = rel.confirmed_at;
    next[idx] = merged;
    return next;
  }
  const sameTarget = next.findIndex((r) => r.target_uid === rel.target_uid);
  if (sameTarget >= 0 && next[sameTarget].relation === "relates" && rel.relation !== "relates") {
    // 兜底类型升级：同一目标先存了笼统的 relates，后来确认了具体类型。
    next[sameTarget] = rel;
    return next;
  }
  next.push(rel);
  return next;
}

function dismissRelation(dismissed, entry) {
  const next = Array.isArray(dismissed) ? dismissed.slice() : [];
  if (!next.some((d) => d.target_uid === entry.target_uid && d.relation === entry.relation)) {
    next.push(entry);
  }
  return next;
}

/**
 * 把关系数组写成 YAML 块列表 + 单行 JSON 对象项。这是唯一的双向兼容写法：
 * Bridge 的 parseObject 走 `- {` 分支用 JSON.parse 还原对象；Obsidian 的
 * parseYaml 把 flow mapping 当作合法 YAML 同样读回对象。多行 YAML 对象
 * （- target_uid: ... \n relation: ...）会被 Bridge 丢字段，禁止使用。
 */
function emitRelatedLines(key, relations) {
  if (!relations.length) return [key + ": []"];
  return [key + ":", ...relations.map((r) => "  - " + JSON.stringify(r))];
}

/* ------------------------------------------------------------------ */
/* 写入：带"未被修改"守卫的单文件关系写入                                */
/* ------------------------------------------------------------------ */

/**
 * 向发起笔记写入一条已确认关系（或一条忽略记录）。写入前校验文件 mtime：
 * 调用方通常刚渲染过笔记内容，如果磁盘上的文件在期间被改过（Obsidian 里
 * 用户手动编辑、或另一条保存路径写入），宁可报错也不覆盖。
 */
function writeRelationToFile(absPath, rel, options = {}) {
  const stat = fs.statSync(absPath);
  if (options.expectedMtimeMs !== undefined
    && Math.abs(stat.mtimeMs - options.expectedMtimeMs) > 1) {
    throw new Error("笔记在确认期间被修改，未写入关系：" + absPath);
  }
  const text = fs.readFileSync(absPath, "utf8");
  const { object, body } = parseObject(text);
  if (!object.type) throw new Error("目标文件没有 frontmatter：" + absPath);
  const now = options.now || new Date().toISOString();
  if (rel.dismiss) {
    object.related_dismissed = dismissRelation(parseRelations(object).dismissed, {
      target_uid: rel.target_uid,
      relation: rel.relation || "",
      dismissed_at: now,
    });
  } else {
    const full = normalizeRelation({ ...rel, confirmed_at: now });
    if (!full) throw new Error("关系缺少合法 target_uid");
    if (!full.note) throw new Error("确认理由（note）必填——没有为什么的关系不入库");
    if (!full.evidence) throw new Error("出处（evidence）必填——确认时必须留下依据原文");
    object.related = upsertRelation(parseRelations(object).confirmed, full);
  }
  object.updated_at = now;
  fs.writeFileSync(absPath, serializeObject(object, body), "utf8");
  return { object, mtimeMs: fs.statSync(absPath).mtimeMs };
}

/* ------------------------------------------------------------------ */
/* 旧想法目录：可读，但身份可补                                           */
/* ------------------------------------------------------------------ */

/** 从文件名或 frontmatter 提取显示编号（IDEA-004 这类旧记录）。
    分支后缀（EXP-007-B、EXP-014-R）与 DISPLAY_ID_RE 同样接受。 */
function displayIdOf(object, basename) {
  const fromFm = String(object.display_id || object.id || "");
  if (/^(PRJ|Q|HYP|PAPER|EVD|EXP|IDEA|DEC|LES)-\d+(?:-[A-Z])?$/i.test(fromFm)) return fromFm.toUpperCase();
  const m = /\b(IDEA|EXP|HYP|Q|PAPER|DEC|PRJ|EVD|LES)-\d{3,}(?:-[A-Z])?\b/i.exec(basename);
  return m ? m[0].toUpperCase() : basename;
}

/* ------------------------------------------------------------------ */
/* 索引：双目录扫描 + 显式关系 + 候选 + 断链                             */
/* ------------------------------------------------------------------ */

/**
 * 构建想法网络索引。扫描范围 = Bridge 的 Research/ 对象树 + 想法库旧目录
 * （默认 Experiments/_ideas，与 src/idea-library.ts 的 legacyFolderPath 一致）。
 * 两边共享同一入口，旧想法不会再被漏掉。旧笔记缺合法 uid 时以路径为键、
 * legacy 标记出现；第一次确认关系时再补稳定身份。
 */
function buildIdeaIndex(vault, options = {}) {
  const legacyDir = options.legacyIdeasDir
    || path.join(options.experimentsFolder || "Experiments", "_ideas");
  const entries = readVaultObjects(vault, { extraDirs: [legacyDir] });

  const nodes = new Map(); // key(uid 或 path) -> node
  const byUid = new Map();
  const byDisplay = new Map(); // display_id -> [keys]，重复编号保留全部以标歧义
  const warnings = [];

  for (const { path: relPath, object, legacy } of entries) {
    if (object.type !== "idea" && object.type !== "research-idea" && !legacy) {
      // 非想法对象同样入索引（实验/假设/问题……它们是关系的目标端）
    }
    const uid = String(object.uid || "");
    const hasUid = UUID_V7.test(uid);
    const key = hasUid ? uid : relPath;
    const displayId = displayIdOf(object, path.basename(relPath, ".md"));
    const node = {
      key,
      uid: hasUid ? uid : null,
      displayId,
      type: object.type === "research-idea" ? "idea" : object.type,
      title: String(object.title || path.basename(relPath, ".md")),
      path: relPath,
      legacy: !hasUid || Boolean(legacy),
      body: "",
    };
    nodes.set(key, node);
    if (hasUid) byUid.set(uid, key);
    if (!byDisplay.has(displayId)) byDisplay.set(displayId, []);
    byDisplay.get(displayId).push(key);
    // 正文留给候选抽取使用
    const full = fs.readFileSync(path.join(vault, relPath), "utf8");
    node.body = parseObject(full).body;
  }
  for (const [displayId, keys] of byDisplay) {
    if (keys.length > 1) {
      warnings.push(`display_id ${displayId} 有 ${keys.length} 个目标（${keys.join(", ")}），候选关系标记为歧义`);
    }
  }

  /* 已确认关系：从 related 出。断链在此标出，原始关系保留供修正。 */
  const confirmed = [];
  const broken = [];
  for (const { path: relPath, object } of entries) {
    const sourceUid = String(object.uid || "");
    const sourceKey = UUID_V7.test(sourceUid) ? sourceUid : relPath;
    for (const rel of parseRelations(object).confirmed) {
      const targetKey = byUid.get(rel.target_uid);
      const edge = { source: sourceKey, target: targetKey || null, ...rel };
      if (!targetKey) {
        broken.push({ ...edge, sourcePath: relPath });
        warnings.push(`${displayIdOf(object, relPath)} 的关系指向不存在的 uid ${rel.target_uid}（断链，原始关系已保留）`);
      }
      confirmed.push(edge);
    }
  }
  const dismissedPairs = new Set();
  for (const { object } of entries) {
    for (const d of parseRelations(object).dismissed) {
      dismissedPairs.add(String(object.uid || "") + "|" + d.target_uid + "|" + (d.relation || ""));
    }
  }
  const confirmedPairs = new Set(confirmed.map((e) => e.source + "|" + e.target_uid + "|" + e.relation));
  const confirmedTargets = new Set(confirmed.map((e) => e.source + "|" + e.target_uid));

  /* 候选：正文编号 + wikilink。关系类型从上下文措辞推断，但只作建议。
     同一来源对同一目标只保留一条候选：多处提及中优先措辞最具体的
     （relates 最弱），避免"关联对象：EXP-014"这类列表项和正文说明
     重复占位。 */
  const candidates = [];
  const ideaNodes = [...nodes.values()].filter((n) => n.type === "idea");
  for (const node of ideaNodes) {
    const lines = node.body.split(/\r?\n/);
    const perTarget = new Map(); // displayId -> {relation, evidence, origin}
    const consider = (displayId, relation, evidence, origin) => {
      if (displayId === node.displayId) return;
      const cur = perTarget.get(displayId);
      if (!cur || (cur.relation === "relates" && relation !== "relates")) {
        perTarget.set(displayId, { relation, evidence, origin });
      }
    };
    for (const line of lines) {
      if (!line.trim()) continue;
      DISPLAY_ID_RE.lastIndex = 0;
      let m;
      while ((m = DISPLAY_ID_RE.exec(line)) !== null) {
        const displayId = m[1].toUpperCase() + "-" + m[2] + (m[3] ? "-" + m[3] : "");
        consider(displayId, guessRelation(line), line.trim().slice(0, 160), "mention");
      }
      WIKILINK_RE.lastIndex = 0;
      while ((m = WIKILINK_RE.exec(line)) !== null) {
        const idm = DISPLAY_ID_RE.exec(m[1]);
        DISPLAY_ID_RE.lastIndex = 0;
        if (idm) {
          const displayId = idm[1].toUpperCase() + "-" + idm[2] + (idm[3] ? "-" + idm[3] : "");
          consider(displayId, guessRelation(line), line.trim().slice(0, 160), "wikilink");
        }
      }
    }
    const pushCandidate = (displayId, cand) => {
      const { relation, evidence, origin } = cand;
      const targets = byDisplay.get(displayId) || [];
      if (targets.length > 1) {
        candidates.push({
          source: node.key, displayId, relation, evidence, origin,
          status: "ambiguous", targetKeys: targets,
        });
        return;
      }
      const targetKey = targets[0] || null;
      const targetUid = targetKey ? nodes.get(targetKey).uid : null;
      if (!targetUid) {
        candidates.push({ source: node.key, displayId, relation, evidence, origin, status: "unresolved" });
        return;
      }
      if (dismissedPairs.has(node.key + "|" + targetUid + "|" + relation)
        || dismissedPairs.has(node.key + "|" + targetUid + "|")) return;
      if (confirmedPairs.has(node.key + "|" + targetUid + "|" + relation)
        || confirmedTargets.has(node.key + "|" + targetUid)) return;
      candidates.push({ source: node.key, displayId, targetKey, targetUid, relation, evidence, origin, status: "ready" });
    };
    for (const [displayId, cand] of perTarget) pushCandidate(displayId, cand);
  }

  /* 普通反链：旧 relatedExp/relatedNotes（未分型字符串）让没整理的旧笔记
     也能参与浏览，但在视图里与已确认关系明确分层。旧记录常把多个目标
     写在一个字符串里（"[EXP-013 …, EXP-014 …]"），逐条取出全部编号。 */
  const untyped = [];
  for (const { path: relPath, object } of entries) {
    const sourceUid = String(object.uid || "");
    const sourceKey = UUID_V7.test(sourceUid) ? sourceUid : relPath;
    const seen = new Set();
    for (const raw of asStringList(object.relatedExp)) {
      const text = String(raw);
      DISPLAY_ID_RE.lastIndex = 0;
      let idm;
      while ((idm = DISPLAY_ID_RE.exec(text)) !== null) {
        const displayId = idm[1].toUpperCase() + "-" + idm[2] + (idm[3] ? "-" + idm[3] : "");
        if (seen.has(displayId)) continue;
        seen.add(displayId);
        const targets = byDisplay.get(displayId) || [];
        untyped.push({
          source: sourceKey, displayId, targetKey: targets[0] || null,
          ambiguous: targets.length > 1, raw: text, kind: "relatedExp",
        });
      }
    }
  }

  return {
    schema_version: "idea-relations-1",
    generated_at: new Date().toISOString(),
    nodes: [...nodes.values()].map(({ body, ...n }) => n),
    edges: { confirmed, candidates, untyped, broken },
    warnings,
    stats: {
      nodes: nodes.size,
      ideas: ideaNodes.length,
      confirmed: confirmed.length,
      candidates: candidates.length,
      untyped: untyped.length,
      broken: broken.length,
      legacy: [...nodes.values()].filter((n) => n.legacy).length,
    },
  };
}

/** 措辞推断只用于候选展示；确认时人可改类型。 */
function guessRelation(context) {
  if (/支撑|提供.{0,16}(基础|依据|框架)|判别基础|判别框架|证据链/.test(context)) return "supports";
  if (/应用于|用于|供\s*\S+\s*(使用|参考)|设计提供/.test(context)) return "applies_to";
  if (/反驳|矛盾|对立|不一致/.test(context)) return "contradicts";
  if (/衍生|来源于|来自/.test(context)) return "derives_from";
  if (/细化|展开|具体化/.test(context)) return "refines";
  if (/依赖|取决于|需要/.test(context)) return "depends_on";
  return "relates";
}

/* ------------------------------------------------------------------ */
/* 旧字段的宽容读取：普通反链层                                         */
/* ------------------------------------------------------------------ */

/**
 * 把旧列表字段读成字符串数组。旧笔记里同一个 relatedExp 可能写成块列表
 * （parseObject 已还原为数组）、flow 数组 `["EXP-014 标题"]`（parseObject
 * 读成原样字符串）或单个字符串。普通反链层的作用是"让没整理的旧笔记也
 * 能参与浏览"，宽容读取正合其意；已确认关系走 related，不受此影响。
 */
function asStringList(value) {
  if (Array.isArray(value)) return value.map(String);
  const text = String(value || "").trim();
  if (!text) return [];
  if (text.startsWith("[") && text.endsWith("]")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch (e) { /* fall through */ }
  }
  return [text];
}

/* ------------------------------------------------------------------ */
/* 局部邻居：反向关系由索引生成                                          */
/* ------------------------------------------------------------------ */

/**
 * 从任一对象（实验/问题/想法）出发展开的邻居数据。出边读自身的 related；
 * 入边（反向）由索引反查，绝不依赖目标笔记里手写的反向链接。
 */
function neighbors(index, key) {
  const byKey = new Map(index.nodes.map((n) => [n.key, n]));
  const node = byKey.get(key);
  if (!node) return null;
  const decorate = (e, direction) => {
    const otherKey = direction === "out" ? (e.target || e.targetKey) : e.source;
    const other = byKey.get(otherKey) || null;
    return {
      direction,
      relation: e.relation || "relates",
      label: RELATION_LABELS[e.relation] || "关联",
      displayId: other ? other.displayId : (e.displayId || "?"),
      title: other ? other.title : "",
      key: otherKey || null,
      note: e.note || "",
      evidence: e.evidence || "",
      // otherKey 已解析即非断链；untyped 普通反链没有显式 status，同样以此为准。
      status: e.status || (otherKey ? "ok" : "broken"),
      origin: e.origin || e.kind || "",
      ambiguous: Boolean(e.ambiguous),
    };
  };
  return {
    node,
    confirmedOut: index.edges.confirmed.filter((e) => e.source === key).map((e) => decorate(e, "out")),
    confirmedIn: index.edges.confirmed.filter((e) => e.target === key).map((e) => decorate(e, "in")),
    candidates: index.edges.candidates.filter((e) => e.source === key || e.targetKey === key)
      .map((e) => decorate(e, e.source === key ? "out" : "in")),
    untyped: index.edges.untyped.filter((e) => e.source === key || e.targetKey === key)
      .map((e) => decorate(e, e.source === key ? "out" : "in")),
    broken: index.edges.broken.filter((e) => e.source === key).map((e) => decorate(e, "out")),
  };
}

module.exports = {
  RELATIONS, RELATION_LABELS, DISPLAY_ID_RE, UUID_V7,
  normalizeRelation, parseRelations, upsertRelation, dismissRelation,
  emitRelatedLines, writeRelationToFile, buildIdeaIndex, neighbors, guessRelation,
};
