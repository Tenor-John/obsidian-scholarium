import { App, FileSystemAdapter } from 'obsidian';
import type ChemELNPlugin from './main';
import { schRuntimeLaunchSpec } from './runtime-manager';
import builder from '../agent-canvas-demo/skills/evidence-index/scripts/build_evidence_index.py';

export async function rebuildEvidenceIndex(app: App, plugin: ChemELNPlugin): Promise<number> {
    const adapter = app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) throw new Error('重建索引需要桌面端本地 Vault');
    const path = require('node:path') as typeof import('node:path');
    const fs = require('node:fs') as typeof import('node:fs');
    const { execFile } = require('node:child_process') as typeof import('node:child_process');
    const spec = schRuntimeLaunchSpec(plugin, undefined);
    const bridge = path.join(spec.core, 'agent-canvas-demo', 'bridge');
    const config = fs.existsSync(spec.configPath) ? JSON.parse(fs.readFileSync(spec.configPath, 'utf8')) : {};
    const runtime = process.env.AGENT_BRIDGE_RUNTIME_DIR || config.fullTaskRuntimeDir || path.join(bridge, 'runtime');
    const cwd = path.dirname(bridge);
    const history = path.resolve(cwd, runtime, 'run-history', 'pipelines');
    const python = path.join(spec.pythonDir, process.platform === 'win32' ? 'python.exe' : 'bin/python3');

    return new Promise((resolve, reject) => {
        const child = execFile(python, [
            '-B', '-', adapter.getBasePath(), '--history-dir', history, '--current-vault-only',
        ], { cwd, encoding: 'utf8', windowsHide: true, timeout: 120_000 }, (error, stdout, stderr) => {
            if (error) {
                reject(new Error(error.killed ? '重建索引超时' : (stderr.trim() || error.message)));
                return;
            }
            try {
                const result = JSON.parse(stdout) as { skipped_runs?: unknown[] };
                resolve(result.skipped_runs?.length ?? 0);
            } catch (err) {
                reject(err);
            }
        });
        child.stdin?.on('error', reject);
        child.stdin?.end(builder, 'utf8');
    });
}
