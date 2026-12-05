# Scholarium 3.0.8 在 Apple Silicon Mac 上的安装

适用于 Apple Silicon Mac 上以原生 ARM64 模式运行的桌面版 Obsidian。从社区插件安装或升级到 3.0.8 后，在织研者面板点“连接运行时”，插件会下载、校验并安装运行时。以下是离线安装步骤。

1. 退出 Obsidian。将发布页上的 `main.js`、`manifest.json` 和 `styles.css` 放进测试 Vault 的 `.obsidian/plugins/scholarium/`。已有 `data.json` 时保留它。
2. 在 Finder 中按 **Command+Shift+G**，前往 `~/Library/Application Support/`。创建 `Scholarium/runtime/incoming/`。把发布页上名称含 darwin-arm64 的运行时 JSON 和 tar.gz 原样放进去。
3. 打开 Obsidian 并启用 Scholarium。在织研者面板点 **连接运行时**。插件会校验清单和运行时包，然后解包，首次连接需等待安装完成。
4. 打开 Scholarium 设置。在 **Agent 环境** 点 **重新检测**，然后在 **API 密钥** 点 **刷新**。已安装的 Agent 应显示对应的检测结果。退出并重开 Obsidian 后再连接一次，确认可以复用已安装的运行时。

运行时包含 ARM64 Node.js、Python 和本机 Bridge。需要实际运行 Agent 时，请在 Mac 上另外安装并登录所用的 Agent CLI。此包沿用 SMILES 文本编辑与已有化学卡片预览。

## 从源码重建

需要 Node.js 22 和 Python 3.11 或更新的版本。运行 `npm ci --prefix agent-canvas-demo` 后，下载下列上游文件。构建脚本会校验两份输入的固定 SHA-256。

- [Node.js 22.22.0 darwin-arm64](https://nodejs.org/dist/v22.22.0/node-v22.22.0-darwin-arm64.tar.gz)
- [Python 3.12.16 aarch64-apple-darwin](https://github.com/astral-sh/python-build-standalone/releases/expanded_assets/20261201)

```sh
python3 tools/build-macos-runtime.py --node-archive /path/to/node.tar.gz --python-archive /path/to/python.tar.gz --out /path/to/output
```

运行时内容发生变化时，使用新运行时版本，更新 `src/runtime-manager.ts` 中对应清单的文件名和 SHA-256，再运行 `npm run build:release`。公开发行前还需在 Apple Silicon Mac 上完成 Obsidian 真机验收。自动化冒烟验证可从源码运行：

```sh
node tools/verify-macos-runtime.js /path/to/scholarium-runtime-manifest-3.0.8-mac.1-darwin-arm64.json
```

