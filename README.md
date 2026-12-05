# Obsidian Scholarium

Scholarium is a local-first research workspace for Obsidian. It combines literature management, AI-assisted research workflows, notes, experiment records, and the Research Weaver panel.

## 3.0.8 — smaller download and Apple Silicon Bridge

Scholarium uses SMILES and reaction SMILES to edit chemistry cards. Existing cards can still display saved previews and retain their stored structure data when only the title changes. The plugin no longer bundles Ketcher.

On an Apple Silicon Mac running native desktop Obsidian, open Research Weaver and connect the local runtime. The plugin downloads the matching runtime from the 3.0.8 release and validates its SHA-256 before installing it. See the [Apple Silicon guide](docs/apple-silicon-test-install.md) for offline installation.

## 3.0.7 — Weaver and workbook workflows

The Research Weaver adds conversation question cards, CLI selection and diagnostics, and scoped repository editing with a compatible local Agent. Spreadsheet items can be opened in the plotting workbench, split by sheet, or exported as normalized CSV. Literature search, the batch download queue, and download history are accessible from the same workbench.

## 3.0.6 — marketplace style correction

Version 3.0.6 moves the literature summary progress-bar width into a CSS class to address the blocking `obsidianmd/no-static-styles-assignment` finding in the 3.0.5 marketplace scan. Production builds now check that actual rule against all TypeScript sources, including a deliberately failing negative control. All 3.0.5 features remain included. See [the 3.0.6 verification record](docs/audits/release-3.0.6-2026-11-26.md). A successful GitHub release does not establish that marketplace review has completed.

## 3.0.5 — literature matrix and Weaver sidebar

The 3.0.5 update adds the Research Weaver sidebar to source-built installations. Open it with the messages icon in Obsidian's ribbon or the command **织研者：在侧边栏打开**. Opening the sidebar does not start an Agent task.

The literature matrix supports manual summary notes, concurrent AI summaries with inline stage progress, local saved-fulltext detection, category-colored tags with manual tag entry, and summary cells that fill their table row. Successful tasks disappear from the row; failure details are collapsed and dismissible. No task panels are shown above or below the matrix.

Download `main.js`, `manifest.json`, and `styles.css` together from [GitHub Releases](https://github.com/Tenor-John/obsidian-scholarium/releases). Keep your existing `data.json` when upgrading. The plugin requires desktop Obsidian 1.10.0 or newer. See [the matrix guide](docs/literature-matrix.md) and [the 3.0.5 verification record](docs/audits/release-3.0.5-2026-11-25.md).

## Historical 3.0.1 source-built release candidate

This working branch is a **release candidate, not a published product release**. It reconstructs the installed 3.0.1 functionality in reviewable source and statically bundles the graphical Ketcher editor. It has not been accepted by the Obsidian Community Plugin Directory.

- Plugin version: `3.0.1`
- Minimum Obsidian version: `1.10.0`
- Primary evaluation target: Windows x64 desktop Obsidian
- The candidate supports the standard three-file Obsidian/BRAT installation: `main.js`, `manifest.json`, and `styles.css`
- No runtime script-element loader or separate Ketcher assets are required
- Automated source, bundle, and regression checks do not replace real-Obsidian clean-install/upgrade/rollback acceptance
- Graphical structure creation, editing, and Markdown persistence still require real-Obsidian acceptance
- A second clean Windows machine and Linux x64 real-machine acceptance remain pending

The current byte identity and verification boundaries are recorded in [the candidate audit](docs/audits/release-candidate-3.0.1-2026-11-05.md). The older preview records remain historical evidence and do not authorize this candidate.

## Install the candidate for acceptance

Copy exactly `main.js`, `manifest.json`, and `styles.css` from the same reviewed build into:

```text
<vault>/.obsidian/plugins/obsidian-scholarium/
```

Restart Obsidian and enable **Scholarium** under Community plugins. Use a disposable acceptance Vault, not a research Vault containing irreplaceable data. Do not delete or replace an existing `data.json`; it contains local settings and may contain credentials. Upgrade and rollback procedures remain acceptance tests, not validated release claims.

## Public-release boundaries

The candidate package contains only the three runtime files required by Obsidian. It intentionally excludes:

- personal research vaults, literature, PDFs, notes, and experiment records;
- `data.json`, API keys, tokens, cookies, and Bridge configuration;
- local logs, backups, runtime history, and browser profiles;
- machine-specific absolute paths and internal working-tree locations.

Optional features may contact external services only when configured or used. Credentials must remain in environment variables or ignored local files and must never be committed.

## Source and development

The plugin uses SMILES and reaction SMILES for editing chemical structure cards. Existing cards retain their saved structure data when only the title changes.

Use the release pipeline below rather than repacking an installed artifact:

```powershell
npm ci
npm test
npm run build:release
```

`build:release` type-checks the source, bundles the plugin, embeds the reviewed runtime assets, checks for dynamic script/code-generation constructs, and validates JavaScript syntax. Candidate hashes are meaningful only for the three files produced together by this command; see the candidate audit for the actual reproducibility result.

Before contributing, review `.gitignore` and ensure no local configuration, Vault content, downloaded literature, browser storage, tokens, or institutional cookies are staged.

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
