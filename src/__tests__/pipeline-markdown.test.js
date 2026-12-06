const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { applyPipelineMarkdownPatches } = require("../../tools/embed-native-weaver.js");
const host = fs.readFileSync(path.join(__dirname, "../../tools/native-weaver-host.js"), "utf8");
const helper = host.slice(host.indexOf("  async function findPipelineMarkdown("), host.indexOf("  function manualDownloadItems("));
const findMarkdown = vm.runInNewContext(helper + "\nfindPipelineMarkdown", { require, URL });

test("Pipeline Markdown recovery matches the current run and skips summaries, abstracts and unrelated captures", async () => {
    const base = path.resolve("fake-vault");
    const work = path.join(base, "Pipelines", "Run A");
    const article = "---\ntype: literature_fulltext\n---\n# Paper\n\n## Results\n" + "正文提供可核验的实验条件和结果。".repeat(15);
    const abstracts = "---\ntype: literature_fulltext\n---\n# Paper\n\n## 摘要\n" + "a long abstract without any original sections ".repeat(35);
    const files = [
        { path: "Pipelines/Run A/literature/capture.md", meta: { doi: "https://doi.org/10.1234/selected", type: "literature_fulltext" }, body: article },
        { path: "literature/custom/fulltext.md", meta: { source: "https://publisher.example/article/2#results", type: "literature_fulltext" }, body: article },
        { path: "literature/summary.md", meta: { doi: "10.1234/selected", type: "literature_summary" }, body: article },
        { path: "literature/abstract.md", meta: { doi: "10.1234/selected", type: "literature_fulltext" }, body: abstracts },
        { path: "literature/old.md", meta: { doi: "10.1234/previous", type: "literature_fulltext" }, body: article },
        { path: "literature/wrong-doi.md", meta: { doi: "10.1234/wrong", source: "https://publisher.example/article/1", type: "literature_fulltext" }, body: article },
    ];
    const app = {
        vault: { adapter: { getBasePath: () => base }, getMarkdownFiles: () => files, cachedRead: async file => file.body },
        metadataCache: { getFileCache: file => ({ frontmatter: file.meta }) },
    };
    const matches = await findMarkdown(app, work, [
        { doi: "10.1234/selected", url: "https://publisher.example/article/1" },
        { doi: "10.1234/second", landing_page_url: "https://publisher.example/article/2" },
    ]);
    assert.deepEqual(Array.from(matches), ["literature/capture.md", path.join(base, "literature/custom/fulltext.md").replace(/\\/g, "/")]);
    assert.equal((await findMarkdown(app, path.join(base, ".."), [{ doi: "10.1234/selected" }])).length, 0);
});

test("both native Pipeline paths pass recovered Markdown to the existing nature-reader input", () => {
    const page = fs.readFileSync(path.join(__dirname, "../../vendor/native-weaver/scholarium-weaver-native.js"), "utf8");
    const patched = applyPipelineMarkdownPatches(page);
    const resumeStart = patched.indexOf("  function resumePlan(");
    const resumeEnd = patched.indexOf("  function restartStateForStep(");
    const restartPlan = vm.runInNewContext(patched.slice(resumeStart, resumeEnd) + "\nrestartPlan", {
        PIPELINE_STEPS: [], stepById: id => ({ id, needs: ["downloadedPaths"] }), stepIndex: () => 5,
        hasValue: (state, key) => state[key]?.length > 0,
    });
    const record = { outcome: "stop", resumeStepIndex: 5, state: { downloadedPaths: [], fulltextPaths: ["paper.md"] } };
    assert.equal(restartPlan(record, "nature-reader").runnable, true);
    assert.equal(restartPlan({ ...record, state: {} }, "nature-reader").runnable, false);
    assert.match(patched, /ctx\.findPipelineMarkdown\(historyRun\.workspace/);
    assert.match(patched, /ctx\.findPipelineMarkdown\(run\.workspace, combined\)/);
    assert.match(patched, /markdown_paths: fulltextPaths/);
    assert.match(patched, /markdown_paths: \[\.\.\.new Set\(\[\.\.\.input\.markdownPaths, \.\.\.matches\]\)\]/);
    assert.match(patched, /if \(!readableCards\.length\)/);
});
