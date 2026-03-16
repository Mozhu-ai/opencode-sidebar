import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';

declare const acquireVsCodeApi: any;
const vscode = acquireVsCodeApi();

// Wait for DOM to load
document.addEventListener('DOMContentLoaded', () => {
    // Try to get font size from VSCode, but subtract a bit to make it smaller for the sidebar, default to 12 if not found
    let baseFontSize = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--vscode-terminal-fontSize') || getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-font-size') || '14');
    let targetFontSize = Math.max(8, baseFontSize - 6); // Make it 6px smaller than editor, but not smaller than 8

    // Initialize xterm.js
    const term = new Terminal({
        cursorBlink: true,
        fontFamily: "'Google Sans Code', " + (getComputedStyle(document.documentElement).getPropertyValue('--vscode-terminal-fontFamily') || getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-font-family') || "'Consolas', 'Courier New', monospace"),
        fontSize: targetFontSize,
        fontWeight: getComputedStyle(document.documentElement).getPropertyValue('--vscode-terminal-fontWeight') as any || 'normal',
        letterSpacing: 0,
        lineHeight: 1.0,
        customGlyphs: true,
        theme: {
            background: getComputedStyle(document.documentElement).getPropertyValue('--vscode-terminal-background') || getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-background') || '#1e1e1e',
            foreground: getComputedStyle(document.documentElement).getPropertyValue('--vscode-terminal-foreground') || getComputedStyle(document.documentElement).getPropertyValue('--vscode-editor-foreground') || '#cccccc',
            cursor: getComputedStyle(document.documentElement).getPropertyValue('--vscode-terminalCursor-foreground') || getComputedStyle(document.documentElement).getPropertyValue('--vscode-editorCursor-foreground') || '#cccccc',
        },
        allowProposedApi: true
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    // Mount to DOM
    const container = document.getElementById('terminal-container');
    if (container) {
        term.open(container);
        
        // Use WebGL renderer for better performance and pixel-perfect rendering
        try {
            const webglAddon = new WebglAddon();
            term.loadAddon(webglAddon);
        } catch (e) {
            console.warn('WebGL addon could not be loaded, falling back to canvas', e);
        }

        // Initial fit and focus
        setTimeout(() => {
            fitAddon.fit();
            term.focus();
            
            // Notify backend that terminal is ready, with initial dimensions
            vscode.postMessage({
                type: 'terminal.ready',
                cols: term.cols || 80,
                rows: term.rows || 30
            });
        }, 50);

        // Use ResizeObserver for more accurate resizing
        const resizeObserver = new ResizeObserver(() => {
            requestAnimationFrame(() => {
                fitAddon.fit();
                vscode.postMessage({
                    type: 'terminal.resize',
                    cols: term.cols,
                    rows: term.rows
                });
            });
        });
        resizeObserver.observe(container);

        // Handle user input in terminal
        term.onData(data => {
            vscode.postMessage({
                type: 'terminal.input',
                data: data
            });
        });

        // Handle messages from VS Code extension (node-pty output)
        window.addEventListener('message', event => {
            const message = event.data;
            if (message.type === 'terminal.output') {
                term.write(message.data);
            }
        });
    }
});
