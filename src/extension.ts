import { ExtensionContext, Uri, WebviewViewProvider, WebviewView, WebviewViewResolveContext, CancellationToken, Webview, workspace, window, commands, TextDocumentContentProvider, TabInputTextDiff } from 'vscode';
import * as os from 'os';
import * as path from 'path';
import * as pty from 'node-pty';
import * as fsPromises from 'fs/promises';
import { execFile } from 'child_process';
import { FileSnapshotManager } from './FileSnapshotManager';
import { DiffViewProvider, DIFF_VIEW_URI_SCHEME } from './DiffViewProvider';

const OPENCODE_DIFF_CONTEXT_KEY = 'opencodeSidebar.isOurDiffEditor';
const OPENCODE_SESSION_SCAN_LIMIT = 10;
const OPENCODE_CLI_POLL_INTERVAL_MS = 1500;
const OPENCODE_CLI_TIMEOUT_MS = 15000;
const OPENCODE_CLI_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

interface OpenCodeSessionSummary {
    id: string;
    updated: number;
    created: number;
    directory: string;
}

interface OpenCodePatchPart {
    type?: string;
    id?: string;
    files?: string[];
}

interface OpenCodeExportMessage {
    info?: {
        time?: {
            created?: number;
        };
    };
    parts?: OpenCodePatchPart[];
}

interface OpenCodeExportSession {
    messages?: OpenCodeExportMessage[];
}

// Shared instances
const snapshotManager = new FileSnapshotManager();
let diffViewProvider: DiffViewProvider;

export function activate(context: ExtensionContext) {
    diffViewProvider = new DiffViewProvider(snapshotManager);
    context.subscriptions.push({
        dispose: () => diffViewProvider.dispose(),
    });

    const diffContentProvider = new class implements TextDocumentContentProvider {
        provideTextDocumentContent(uri: Uri): string {
            if (DiffViewProvider.getDiffUriKind(uri) === 'deleted') {
                return '';
            }

            const filePath = DiffViewProvider.getTrackedFilePath(uri);
            if (!filePath) {
                return '';
            }

            return snapshotManager.getSnapshot(filePath) ?? '';
        }
    };
    context.subscriptions.push(
        workspace.registerTextDocumentContentProvider(DIFF_VIEW_URI_SCHEME, diffContentProvider)
    );

    const updateDiffContext = () => {
        const activeTab = window.tabGroups.activeTabGroup.activeTab;
        const isOurDiff = !!(activeTab && DiffViewProvider.isManagedDiffInput(activeTab.input));
        void commands.executeCommand('setContext', OPENCODE_DIFF_CONTEXT_KEY, isOurDiff);
    };

    context.subscriptions.push(
        window.tabGroups.onDidChangeTabs(updateDiffContext),
        window.tabGroups.onDidChangeTabGroups(updateDiffContext),
    );
    updateDiffContext();

    context.subscriptions.push(
        commands.registerCommand('opencode-sidebar.revertFile', async () => {
            const activeTab = window.tabGroups.activeTabGroup.activeTab;
            if (activeTab && DiffViewProvider.isManagedDiffInput(activeTab.input)) {
                const diffInput = activeTab.input as TabInputTextDiff;
                const filePath = getDiffTrackedFilePath(diffInput);
                if (!filePath) {
                    return;
                }

                if (DiffViewProvider.getDiffUriKind(diffInput.modified) === 'deleted') {
                    await diffViewProvider.revertDeletedFile(filePath);
                } else {
                    await diffViewProvider.revertFile(filePath);
                }
                return;
            }

            if (window.activeTextEditor) {
                await diffViewProvider.revertFile(window.activeTextEditor.document.uri.fsPath);
            }
        })
    );

    const provider = new OpencodeSidebarProvider(context.extensionUri);

    context.subscriptions.push(
        window.registerWebviewViewProvider(
            OpencodeSidebarProvider.viewType,
            provider,
            {
                webviewOptions: {
                    retainContextWhenHidden: true,
                }
            }
        )
    );

    context.subscriptions.push(
        commands.registerCommand('opencode-sidebar.start', () => {
            void commands.executeCommand('opencode-sidebar-view.focus');
        })
    );
}

function getDiffTrackedFilePath(diffInput: TabInputTextDiff): string | undefined {
    return DiffViewProvider.getTrackedFilePath(diffInput.modified)
        ?? DiffViewProvider.getTrackedFilePath(diffInput.original)
        ?? (diffInput.modified.scheme === 'file' ? diffInput.modified.fsPath : undefined);
}

class OpenCodePatchTracker {
    private _active = false;
    private _pollTimer?: NodeJS.Timeout;
    private _currentSessionId?: string;
    private _lastSessionUpdated = 0;
    private readonly _processedPatchIds = new Set<string>();

    constructor(
        private readonly _cwd: string,
        private readonly _startedAt: number,
        private readonly _onPatchedFiles: (files: Set<string>) => void,
    ) { }

    start(): void {
        if (this._active) {
            return;
        }

        this._active = true;
        void this._poll();
    }

    dispose(): void {
        this._active = false;
        if (this._pollTimer) {
            clearTimeout(this._pollTimer);
            this._pollTimer = undefined;
        }

        this._currentSessionId = undefined;
        this._lastSessionUpdated = 0;
        this._processedPatchIds.clear();
    }

    private async _poll(): Promise<void> {
        if (!this._active) {
            return;
        }

        try {
            const session = await this._findNewestWorkspaceSession();
            if (!session) {
                return;
            }

            if (session.id !== this._currentSessionId) {
                this._currentSessionId = session.id;
                this._lastSessionUpdated = 0;
                this._processedPatchIds.clear();
            }

            if (session.updated === this._lastSessionUpdated) {
                return;
            }

            this._lastSessionUpdated = session.updated;
            const sessionExport = await this._exportSession(session.id);
            if (!sessionExport) {
                return;
            }

            const patchedFiles = this._collectPatchedFiles(sessionExport);
            if (patchedFiles.size > 0) {
                this._onPatchedFiles(patchedFiles);
            }
        } catch (error) {
            console.error('OpenCodePatchTracker: poll failed', error);
        } finally {
            this._scheduleNextPoll();
        }
    }

    private _scheduleNextPoll(): void {
        if (!this._active) {
            return;
        }

        this._pollTimer = setTimeout(() => {
            void this._poll();
        }, OPENCODE_CLI_POLL_INTERVAL_MS);
    }

    private async _findNewestWorkspaceSession(): Promise<OpenCodeSessionSummary | undefined> {
        const sessions = await runOpenCodeJsonCommand<OpenCodeSessionSummary[]>(
            this._cwd,
            ['session', 'list', '--format', 'json', '-n', String(OPENCODE_SESSION_SCAN_LIMIT)],
        );
        if (!sessions || sessions.length === 0) {
            return undefined;
        }

        const workspaceDir = normalizeForComparison(this._cwd);
        return sessions
            .filter((session) => typeof session.id === 'string'
                && typeof session.directory === 'string'
                && normalizeForComparison(session.directory) === workspaceDir)
            .sort((left, right) => right.updated - left.updated)[0];
    }

    private async _exportSession(sessionId: string): Promise<OpenCodeExportSession | undefined> {
        return runOpenCodeJsonCommand<OpenCodeExportSession>(this._cwd, ['export', sessionId]);
    }

    private _collectPatchedFiles(sessionExport: OpenCodeExportSession): Set<string> {
        const patchedFiles = new Set<string>();

        for (const message of sessionExport.messages ?? []) {
            const createdAt = typeof message.info?.time?.created === 'number'
                ? message.info.time.created
                : 0;
            if (createdAt < this._startedAt) {
                continue;
            }

            for (const part of message.parts ?? []) {
                if (part.type !== 'patch') {
                    continue;
                }

                const patchFiles = Array.isArray(part.files) ? part.files : [];
                const patchId = part.id ?? `${createdAt}:${patchFiles.join('|')}`;
                if (this._processedPatchIds.has(patchId)) {
                    continue;
                }
                this._processedPatchIds.add(patchId);

                for (const filePath of patchFiles) {
                    if (typeof filePath === 'string' && filePath.length > 0) {
                        patchedFiles.add(path.resolve(filePath));
                    }
                }
            }
        }

        return patchedFiles;
    }
}

class OpencodeSidebarProvider implements WebviewViewProvider {
    public static readonly viewType = 'opencode-sidebar-view';
    private _view?: WebviewView;
    private _ptyProcess?: pty.IPty;
    private _patchTracker?: OpenCodePatchTracker;
    private _setupToken = 0;

    constructor(
        private readonly _extensionUri: Uri,
    ) { }

    public resolveWebviewView(
        webviewView: WebviewView,
        _context: WebviewViewResolveContext,
        _token: CancellationToken,
    ) {
        this._view = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                this._extensionUri
            ]
        };

        webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

        webviewView.webview.onDidReceiveMessage(async data => {
            switch (data.type) {
                case 'terminal.ready': {
                    await this._setupPty(webviewView.webview, data.cols || 80, data.rows || 30);
                    break;
                }
                case 'terminal.input': {
                    if (this._ptyProcess) {
                        this._ptyProcess.write(data.data);
                    }
                    break;
                }
                case 'terminal.resize': {
                    if (this._ptyProcess) {
                        try {
                            this._ptyProcess.resize(data.cols, data.rows);
                        } catch (e) {
                            console.error('Error resizing pty:', e);
                        }
                    }
                    break;
                }
            }
        });

        webviewView.onDidDispose(() => {
            this._setupToken++;
            if (this._ptyProcess) {
                this._ptyProcess.kill();
                this._ptyProcess = undefined;
            }
            if (this._patchTracker) {
                this._patchTracker.dispose();
                this._patchTracker = undefined;
            }
            diffViewProvider.reset();
            snapshotManager.clear();
            void commands.executeCommand('setContext', OPENCODE_DIFF_CONTEXT_KEY, false);
        });
    }

    private async _setupPty(webview: Webview, cols: number, rows: number) {
        const setupToken = ++this._setupToken;

        if (this._ptyProcess) {
            this._ptyProcess.kill();
            this._ptyProcess = undefined;
        }
        if (this._patchTracker) {
            this._patchTracker.dispose();
            this._patchTracker = undefined;
        }
        diffViewProvider.reset();
        snapshotManager.clear();

        const shell = os.platform() === 'win32' ? 'powershell.exe' : 'bash';

        let cwd = os.homedir();
        if (workspace.workspaceFolders && workspace.workspaceFolders.length > 0) {
            cwd = workspace.workspaceFolders[0].uri.fsPath;
        }

        try {
            const opencodeEnv = getOpenCodeProcessEnv();
            const proxyStatusMessage = getOpenCodeProxyStatusMessage();
            this._ptyProcess = pty.spawn(shell, [], {
                name: 'opencode',
                cols: cols,
                rows: rows,
                cwd: cwd,
                env: opencodeEnv,
            });

            this._ptyProcess.onData((data) => {
                if (setupToken === this._setupToken) {
                    void webview.postMessage({ type: 'terminal.output', data });
                }
            });

            void webview.postMessage({
                type: 'terminal.output',
                data: '\r\nPreparing workspace snapshot before starting OpenCode...\r\n',
            });
            if (proxyStatusMessage) {
                void webview.postMessage({
                    type: 'terminal.output',
                    data: `${proxyStatusMessage}\r\n`,
                });
                void window.showInformationMessage(proxyStatusMessage);
            }

            await snapshotManager.takeWorkspaceSnapshot(cwd);
            if (setupToken !== this._setupToken) {
                return;
            }

            this._patchTracker = new OpenCodePatchTracker(cwd, Date.now(), (files) => {
                if (setupToken !== this._setupToken) {
                    return;
                }
                this._handleOpenCodePatchedFiles(files, cwd);
            });
            this._patchTracker.start();

            await new Promise((resolve) => setTimeout(resolve, 100));
            if (this._ptyProcess && setupToken === this._setupToken) {
                const startCommand = os.platform() === 'win32' ? 'opencode\r\n' : 'opencode\n';
                this._ptyProcess.write(startCommand);
            }
        } catch (e) {
            void webview.postMessage({ type: 'terminal.output', data: `\r\nError starting terminal: ${e}\r\n` });
        }
    }

    private _handleOpenCodePatchedFiles(files: Iterable<string>, cwd: string): void {
        for (const filePath of files) {
            void this._handleOpenCodePatchedFile(filePath, cwd);
        }
    }

    private async _handleOpenCodePatchedFile(filePath: string, cwd: string): Promise<void> {
        const normalised = path.resolve(filePath);
        if (!snapshotManager.isReady) {
            return;
        }
        if (diffViewProvider.isIgnored(normalised)) {
            return;
        }
        if (!snapshotManager.isPathEligible(normalised)) {
            return;
        }
        if (!isWithinDirectory(normalised, cwd)) {
            return;
        }

        try {
            const stat = await fsPromises.stat(normalised);
            if (!stat.isFile()) {
                return;
            }

            if (snapshotManager.hasSnapshot(normalised)) {
                diffViewProvider.handleFileChange(normalised);
            } else if (!snapshotManager.hasKnownPath(normalised)) {
                diffViewProvider.handleFileCreate(normalised);
            }
        } catch {
            diffViewProvider.handleFileDelete(normalised);
        }
    }

    private _getHtmlForWebview(webview: Webview) {
        const scriptUri = webview.asWebviewUri(Uri.joinPath(this._extensionUri, 'dist', 'webview.js'));
        const xtermCssUri = webview.asWebviewUri(Uri.joinPath(this._extensionUri, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'));

        const fontWoff2Uri = webview.asWebviewUri(Uri.joinPath(this._extensionUri, 'resources', 'fonts', 'google-sans-code-latin-400-normal.woff2'));
        const fontWoffUri = webview.asWebviewUri(Uri.joinPath(this._extensionUri, 'resources', 'fonts', 'google-sans-code-latin-400-normal.woff'));

        return `<!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>OpenCode Terminal</title>
                <link href="${xtermCssUri}" rel="stylesheet" />
                <style>
                    @font-face {
                        font-family: 'Google Sans Code';
                        src: url('${fontWoff2Uri}') format('woff2'),
                             url('${fontWoffUri}') format('woff');
                        font-weight: 400;
                        font-style: normal;
                    }
                    body, html {
                        margin: 0;
                        padding: 0;
                        width: 100%;
                        height: 100%;
                        overflow: hidden;
                        background-color: var(--vscode-sideBar-background, #1e1e1e);
                        color: var(--vscode-foreground, #cccccc);
                        font-family: var(--vscode-font-family, sans-serif);
                    }
                    #terminal-container {
                        width: 100%;
                        height: 100%;
                        box-sizing: border-box;
                    }
                    .xterm-viewport {
                        background-color: transparent !important;
                    }
                </style>
            </head>
            <body>
                <div id="terminal-container"></div>
                <script src="${scriptUri}"></script>
            </body>
            </html>`;
    }
}

function normalizeForComparison(filePath: string): string {
    const resolved = path.resolve(filePath);
    return os.platform() === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinDirectory(filePath: string, directory: string): boolean {
    const relativePath = path.relative(path.resolve(directory), path.resolve(filePath));
    return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
}

async function runOpenCodeJsonCommand<T>(cwd: string, args: string[]): Promise<T | undefined> {
    const output = await runOpenCodeCli(cwd, args);
    const jsonPayload = extractJsonPayload(output);
    if (!jsonPayload) {
        console.error(`OpenCode CLI: failed to parse JSON output for "${args.join(' ')}"`);
        return undefined;
    }

    try {
        return JSON.parse(jsonPayload) as T;
    } catch (error) {
        console.error(`OpenCode CLI: invalid JSON for "${args.join(' ')}"`, error);
        return undefined;
    }
}

function runOpenCodeCli(cwd: string, args: string[]): Promise<string> {
    const command = `opencode ${args.join(' ')}`;
    const executable = os.platform() === 'win32' ? 'cmd.exe' : 'sh';
    const executableArgs = os.platform() === 'win32'
        ? ['/d', '/s', '/c', `"${command}"`]
        : ['-lc', command];
    const env = getOpenCodeProcessEnv();

    return new Promise((resolve, reject) => {
        execFile(
            executable,
            executableArgs,
            {
                cwd,
                env,
                windowsHide: true,
                timeout: OPENCODE_CLI_TIMEOUT_MS,
                maxBuffer: OPENCODE_CLI_MAX_BUFFER_BYTES,
            },
            (error, stdout, stderr) => {
                const output = `${stdout ?? ''}${stderr ?? ''}`;
                if (error && output.trim().length === 0) {
                    reject(error);
                    return;
                }

                resolve(output);
            },
        );
    });
}

function getOpenCodeProcessEnv(): Record<string, string> {
    const configuration = workspace.getConfiguration('opencodeSidebar');
    const proxyEnabled = configuration.get<boolean>('proxy.enabled', true);
    const proxyUrl = configuration.get<string>('proxy.url', 'http://127.0.0.1:10808')?.trim() ?? '';
    const noProxy = configuration.get<string>('proxy.noProxy', 'localhost,127.0.0.1')?.trim() ?? '';

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (typeof value === 'string') {
            env[key] = value;
        }
    }

    if (!proxyEnabled || proxyUrl.length === 0) {
        return env;
    }

    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;

    if (noProxy.length > 0) {
        env.NO_PROXY = noProxy;
        env.no_proxy = noProxy;
    }

    return env;
}

function getOpenCodeProxyStatusMessage(): string | undefined {
    const configuration = workspace.getConfiguration('opencodeSidebar');
    const proxyEnabled = configuration.get<boolean>('proxy.enabled', true);
    const proxyUrl = configuration.get<string>('proxy.url', 'http://127.0.0.1:10808')?.trim() ?? '';

    if (!proxyEnabled || proxyUrl.length === 0) {
        return undefined;
    }

    return `Using proxy: ${proxyUrl}`;
}

function extractJsonPayload(rawOutput: string): string | undefined {
    const arrayStart = rawOutput.indexOf('[');
    const objectStart = rawOutput.indexOf('{');

    let startIndex = -1;
    let endToken = '';

    if (arrayStart !== -1 && (objectStart === -1 || arrayStart < objectStart)) {
        startIndex = arrayStart;
        endToken = ']';
    } else if (objectStart !== -1) {
        startIndex = objectStart;
        endToken = '}';
    }

    if (startIndex === -1) {
        return undefined;
    }

    const endIndex = rawOutput.lastIndexOf(endToken);
    if (endIndex === -1 || endIndex < startIndex) {
        return undefined;
    }

    return rawOutput.slice(startIndex, endIndex + 1);
}
