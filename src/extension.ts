import { ExtensionContext, Uri, WebviewViewProvider, WebviewView, WebviewViewResolveContext, CancellationToken, Webview, workspace, window, commands, TextDocumentContentProvider, TabInputTextDiff, FileSystemWatcher } from 'vscode';
import * as os from 'os';
import * as pty from 'node-pty';
import { FileSnapshotManager } from './FileSnapshotManager';
import { DiffViewProvider, DIFF_VIEW_URI_SCHEME } from './DiffViewProvider';

// Shared instances
const snapshotManager = new FileSnapshotManager();
let diffViewProvider: DiffViewProvider;

export function activate(context: ExtensionContext) {
    diffViewProvider = new DiffViewProvider(snapshotManager);

    // Register virtual document provider for diff left side
    const diffContentProvider = new class implements TextDocumentContentProvider {
        provideTextDocumentContent(uri: Uri): string {
            // Read from snapshot cache using absolute file path
            return snapshotManager.getSnapshot(uri.fsPath) ?? "";
        }
    };
    context.subscriptions.push(
        workspace.registerTextDocumentContentProvider(DIFF_VIEW_URI_SCHEME, diffContentProvider)
    );

    // Register revert command
    context.subscriptions.push(
        commands.registerCommand('opencode-sidebar.revertFile', async () => {
            const activeTab = window.tabGroups.activeTabGroup.activeTab;
            if (activeTab && activeTab.input instanceof TabInputTextDiff) {
                const diffInput = activeTab.input as TabInputTextDiff;
                if (diffInput.original.scheme === DIFF_VIEW_URI_SCHEME) {
                    // It's our diff view, revert the modified side
                    await diffViewProvider.revertFile(diffInput.modified.fsPath);
                }
            } else if (window.activeTextEditor) {
                // Fallback: try to revert currently active editor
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
            commands.executeCommand('opencode-sidebar-view.focus');
        })
    );
}

class OpencodeSidebarProvider implements WebviewViewProvider {
    public static readonly viewType = 'opencode-sidebar-view';
    private _view?: WebviewView;
    private _ptyProcess?: pty.IPty;
    private _watcher?: FileSystemWatcher;

    constructor(
        private readonly _extensionUri: Uri,
    ) { }

    public resolveWebviewView(
        webviewView: WebviewView,
        context: WebviewViewResolveContext,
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

        // When the webview tells us it's ready, set up the PTY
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
            if (this._ptyProcess) {
                this._ptyProcess.kill();
                this._ptyProcess = undefined;
            }
            if (this._watcher) {
                this._watcher.dispose();
                this._watcher = undefined;
            }
            diffViewProvider.dispose();
            snapshotManager.clear();
        });
    }

    private async _setupPty(webview: Webview, cols: number, rows: number) {
        // Kill existing pty if present
        if (this._ptyProcess) {
            this._ptyProcess.kill();
        }
        if (this._watcher) {
            this._watcher.dispose();
            this._watcher = undefined;
        }
        diffViewProvider.dispose();
        snapshotManager.clear();

        const shell = os.platform() === 'win32' ? 'powershell.exe' : 'bash';
        
        let cwd = os.homedir();
        if (workspace.workspaceFolders && workspace.workspaceFolders.length > 0) {
            cwd = workspace.workspaceFolders[0].uri.fsPath;
        }

        // 1. Start snapshot asynchronously
        snapshotManager.takeWorkspaceSnapshot(cwd);

        // 2. Setup watcher
        this._watcher = workspace.createFileSystemWatcher('**/*');
        
        this._watcher.onDidChange(uri => {
            if (!snapshotManager.isReady) return;
            if (diffViewProvider.isIgnored(uri.fsPath)) return;
            if (!snapshotManager.isPathEligible(uri.fsPath)) return;

            // Show diff
            diffViewProvider.handleFileChange(uri.fsPath);
        });

        this._watcher.onDidCreate(uri => {
            if (!snapshotManager.isReady) return;
            if (diffViewProvider.isIgnored(uri.fsPath)) return;
            if (!snapshotManager.isPathEligible(uri.fsPath)) return;

            diffViewProvider.handleFileChange(uri.fsPath);
        });

        this._watcher.onDidDelete(uri => {
            if (!snapshotManager.isReady) return;
            if (diffViewProvider.isIgnored(uri.fsPath)) return;
            
            // If the deleted file existed in our snapshot, mark it
            if (snapshotManager.hasSnapshot(uri.fsPath)) {
                diffViewProvider.markDeleted(uri.fsPath);
            }
        });

        try {
            // Initialize node-pty
            this._ptyProcess = pty.spawn(shell, [], {
                name: 'opencode',
                cols: cols,
                rows: rows,
                cwd: cwd,
                env: process.env as Record<string, string>
            });

            // Start opencode directly
            const startCommand = os.platform() === 'win32' ? 'opencode\r\n' : 'opencode\n';
            
            // Wait briefly for shell to start before sending command
            setTimeout(() => {
                if (this._ptyProcess) {
                     this._ptyProcess.write(startCommand);
                }
            }, 500);

            // Pipe pty output to webview
            this._ptyProcess.onData((data) => {
                webview.postMessage({ type: 'terminal.output', data });
            });
        } catch (e) {
            webview.postMessage({ type: 'terminal.output', data: `\r\nError starting terminal: ${e}\r\n` });
        }
    }

    private _getHtmlForWebview(webview: Webview) {
        const scriptUri = webview.asWebviewUri(Uri.joinPath(this._extensionUri, 'dist', 'webview.js'));
        const xtermCssUri = webview.asWebviewUri(Uri.joinPath(this._extensionUri, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'));
        
        // Font URIs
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