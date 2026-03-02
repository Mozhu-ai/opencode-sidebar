import { ExtensionContext, Uri, WebviewViewProvider, WebviewView, WebviewViewResolveContext, CancellationToken, Webview, workspace, window, commands } from 'vscode';
import * as os from 'os';
import * as pty from 'node-pty';

export function activate(context: ExtensionContext) {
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
        webviewView.webview.onDidReceiveMessage(data => {
            switch (data.type) {
                case 'terminal.ready': {
                    this._setupPty(webviewView.webview, data.cols || 80, data.rows || 30);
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
        });
    }

    private _setupPty(webview: Webview, cols: number, rows: number) {
        // Kill existing pty if present
        if (this._ptyProcess) {
            this._ptyProcess.kill();
        }

        const shell = os.platform() === 'win32' ? 'powershell.exe' : 'bash';
        
        let cwd = os.homedir();
        if (workspace.workspaceFolders && workspace.workspaceFolders.length > 0) {
            cwd = workspace.workspaceFolders[0].uri.fsPath;
        }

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