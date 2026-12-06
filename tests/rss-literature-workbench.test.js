"use strict";

const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const test = require("node:test");

const bundlePath = process.env.SCH_LITERATURE_TEST_BUNDLE;
const code = readFileSync(bundlePath || join(__dirname, "../src/rss-feed-board.ts"), "utf8");
const indent = bundlePath ? "  " : "    ";
const bookStart = code.indexOf(indent + "renderLiteratureWorkbench(host) {");
const feedStart = code.indexOf(indent + "rssFilterRules() {");
const loadStart = code.lastIndexOf(indent + "async load() {", feedStart);
function section(start, nextMethod) {
  assert(start >= 0);
  const end = code.indexOf(indent + nextMethod, start + 1);
  assert(end > start);
  return code.slice(start, end);
}
const prototype = runInNewContext("(class {" + [
  section(loadStart, "async save()"),
  section(feedStart, "feedTitle("),
  section(bookStart, "renderLiteratureSaveTarget("),
  section(code.indexOf(indent + "async refreshFeed(", feedStart), "async fetchRss("),
].join("\n") + "}).prototype", {
  window: { require: () => ({ randomUUID }), requestAnimationFrame: fn => fn() },
  schNormalizeDoi: value => {
    const text = String(value || "").replace(/^https?:\/\/doi\.org\//, "");
    return /^10\.\d{4,9}\/\S+$/.test(text) ? text : "";
  },
  Dc: () => "",
  Xe: value => value.replace(/<[^>]+>/g, ""),
  Ne: { Notice: class {} },
  schLiteratureRoot: () => "Literature",
  Rc: 60,
  console,
});

function board(data = {}) {
  const state = { batches: [] };
  return Object.assign(Object.create(prototype), {
    data: { articles: [], feeds: [], ...data },
    plugin: { loadData: async () => ({ rssBoard: data }) },
    manualDownloadQueue: [],
    hubTab: "feed",
    save: async function () { this.saved = JSON.parse(JSON.stringify(this.data)); },
    rerender() {},
    trimArticles() {},
    pipelinePublicDownloadUrl(value) { return /^https:\/\/\S+$/.test(value || "") ? value : ""; },
    customLiteratureFolder(target) { return target.startsWith("folder:") ? { relative: target.slice(7) } : null; },
    pipelineBatchFolder(item) {
      return { relative: item.downloadFolder, absolute: "/vault/" + item.downloadFolder, root: "/vault" };
    },
    reconcilePipelineBatches: () => state,
    syncPipelineBatchQueue(items) { this.manualDownloadQueue = items; },
    runPipelineDownloadBatch: async function (id) { this.started = id; },
  });
}

test("a reopened board restores search history, download mode, filter rules and removals", async () => {
  const settings = {
    literatureSearchHistory: [{ query: "CeO2", engine: "meta" }],
    preferredSearchEngine: "scholar",
    rssDownloadMode: "clip_only",
    rssFetchFilterRules: { enabled: true, includeKeywords: "CeO2" },
    dismissedArticleIds: ["doi:10.1234/removed"],
  };
  const view = board(settings);
  await view.load();
  for (const key of Object.keys(settings)) assert.deepEqual(view.data[key], settings[key]);
});

test("RSS refresh keeps matching articles, honors a removal, and does not block the remaining feed", async () => {
  const feed = { id: "feed-a", siteUrl: "https://publisher.example/" };
  const view = board({
    feeds: [feed],
    rssFetchFilterRules: { enabled: true, includeKeywords: "CeO2, charge", includeMode: "all", excludeKeywords: "correction", maxAgeDays: 7 },
  });
  const article = { id: "old", feedId: feed.id, title: "CeO2 charge", link: feed.siteUrl, doi: "10.1234/removed" };
  view.data.articles.push(article);
  await view.deleteRssArticle(article);
  const fresh = { published: Date.now(), title: "CeO2 charge" };
  view.fetchRss = async () => ({
    siteUrl: feed.siteUrl,
    items: [
      { ...fresh, id: "rotated", link: "https://publisher.example/old", doi: "10.1234/removed" },
      { ...fresh, id: "yes", link: feed.siteUrl },
      { ...fresh, id: "one-term", title: "CeO2 only" },
      { ...fresh, id: "excluded", title: "CeO2 charge correction" },
      { ...fresh, id: "undated", published: 0 },
    ],
  });
  await view.refreshFeed(feed);
  assert.deepEqual(view.data.articles.map(a => a.id), ["yes"]);
  assert(view.saved.dismissedArticleIds.includes("doi:10.1234/removed"));
  assert(!view.saved.dismissedArticleIds.includes("url:" + feed.siteUrl));
});

test("RSS and search add papers to the same custom folder and deduplicate pending downloads", async () => {
  const view = board({ downloadTarget: "folder:Research/文献" });
  const doi = { doi: "10.1234/ABC", title: "DOI paper" };
  const link = { link: "https://publisher.example/article", title: "Link-only paper" };
  const first = await view.queueLiteraturePapers([doi, link, {}], { name: "订阅流" });
  assert.deepEqual({ ...first }, { added: 2, duplicates: 0, skipped: 1, manual: 1 });
  assert(view.started);
  assert(view.manualDownloadQueue.every(item => item.downloadFolder === "Research/文献"));
  assert.equal(view.manualDownloadQueue[1].url, link.link);
  const again = await view.queueLiteraturePapers([{ ...doi, doi: "10.1234/abc" }, link], { source: "search", auto: false });
  assert.deepEqual({ ...again }, { added: 0, duplicates: 2, skipped: 0, manual: 0 });
  assert.equal(view.reconcilePipelineBatches().batches.length, 1);
});

test("legacy Pipeline tab opens the unified workbench focused on its queue", () => {
  const view = board();
  view.hubTab = "pipeline";
  view.literatureSearchHistoryList = () => [];
  const calls = [];
  const element = () => ({ createDiv: element, createEl: element, scrollIntoView: () => calls.push("focus") });
  for (const method of ["renderDirectOpenBar", "renderDirectViewer", "renderSearchResults", "renderPipelineTab", "renderSearchHistoryWorkbench"]) {
    view[method] = () => calls.push(method);
  }
  view.renderLiteratureWorkbench(element());
  assert.equal(view.hubTab, "search");
  assert.deepEqual(calls, ["renderDirectOpenBar", "renderDirectViewer", "renderSearchResults", "renderPipelineTab", "renderSearchHistoryWorkbench", "focus"]);
});

test("the subscription toolbar queues only the visible checked papers", async () => {
  class Element {
    constructor(options = {}) {
      this.label = options.text || options.attr?.["aria-label"];
      this.children = [];
    }
    createEl(_tag, options) {
      const child = new Element(options);
      this.children.push(child);
      return child;
    }
    createDiv(options) { return this.createEl("div", options); }
    addClass() {}
    empty() { this.children = []; }
    find(predicate) {
      if (predicate(this)) return this;
      for (const child of this.children) {
        const result = child.find(predicate);
        if (result) return result;
      }
    }
  }
  const view = board({
    downloadTarget: "folder:Research/文献",
    articles: [
      { id: "same", feedId: "a", doi: "10.1234/a", title: "Paper A", read: true },
      { id: "same", feedId: "b", doi: "10.1234/b", title: "Paper B", read: true },
    ],
  });
  const host = new Element();
  view.filter = "all";
  view.streamRenderCount = 60;
  view.selectedFeedId = null;
  view.renderLiteratureSaveTarget = () => {};
  view.feedTitle = id => id;
  view.renderCard = (parent, article) => view.renderRssArticleSelection(parent, article);
  view.rerender = () => view.renderStream(host);
  view.rerender();
  assert(host.find(el => el.label === "将所选加入下载队列").disabled);
  const checkbox = host.find(el => el.label === "选择 Paper A");
  checkbox.checked = true;
  checkbox.onchange();
  await host.find(el => el.label === "加入下载队列 (1)").onclick();
  assert.equal(view.manualDownloadQueue.length, 1);
  assert.equal(view.manualDownloadQueue[0].doi, "10.1234/a");
});
