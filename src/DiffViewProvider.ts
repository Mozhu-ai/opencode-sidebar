import * as vscode from 'vscode';
import * as path from 'path';
import { FileSnapshotManager } from './FileSnapshotManager';

export const DIFF_VIEW_URI_SCHEME = 'opencode-diff';

export class DiffViewProvider {
    private _openDiffs: Set<string> = new Set();
    private _ignorePaths: Set<string> = new Set();
    private _debounceTimers: Map<string, NodeJS.Timeout> = new Map();
    private _deletedFiles: Set<string> = new Set();

    constructor(
        private readonly _snapshotManager: FileSnapshotManager,
    ) { }

    /**
     * Open a diff editor for the given file path.
     * Left side: original snapshot (read-only via virtual document).
     * Right side: current file on disk (editable).
     */
    async showDiff(filePath: string): Promise<void> {
        const normalised = path.resolve(filePath);

        // Already open - VS Code will auto-refresh the right side
        if (this._openDiffs.has(normalised)) {
            return;
        }

        const fileName = path.basename(normalised);
        const hasSnapshot = this._snapshotManager.hasSnapshot(normalised);

        // Build the left-side URI (virtual, read-only)
        const leftUri = vscode.Uri.from({
            scheme: DIFF_VIEW_URI_SCHEME,
            path: normalised,
        });

        // Right side is the real file on disk
        const rightUri = vscode.Uri.file(normalised);

        const title = hasSnapshot
            ? `${fileName}: Original ↔ OpenCode's Changes`
            : `${fileName}: New File (OpenCode)`;

        this._openDiffs.add(normalised);

        try {
            await vscode.commands.executeCommand(
                'vscode.diff',
                leftUri,
                rightUri,
                title,
                { preserveFocus: true },
            );
        } catch (e) {
            console.error('DiffViewProvider: failed to open diff', e);
            this._openDiffs.delete(normalised);
        }
    }

    /**
     * Revert a file to its original snapshot content.
     * - If the file existed before opencode: restore original content.
     * - If the file is new (no snapshot): delete it.
     */
    async revertFile(filePath: string): Promise<void> {
        const normalised = path.resolve(filePath);

        // Mark as ignored so the Watcher won't re-trigger a diff
        this._ignorePaths.add(normalised);

        try {
            const originalContent = this._snapshotManager.getSnapshot(normalised);

            if (originalContent !== undefined) {
                // File existed before - restore original content
                const uri = vscode.Uri.file(normalised);
                const encoder = new TextEncoder();
                await vscode.workspace.fs.writeFile(uri, encoder.encode(originalContent));
            } else {
                // New file created by opencode - delete it
                const uri = vscode.Uri.file(normalised);
                try {
                    await vscode.workspace.fs.delete(uri);
                } catch {
                    // File may already be deleted
                }
            }

            // Close the diff tab
            await this._closeDiffTab(normalised);
        } finally {
            // Remove the ignore flag after a short delay
            // (to let the Watcher event pass through)
            setTimeout(() => {
                this._ignorePaths.delete(normalised);
            }, 1000);
        }
    }

    /**
     * Revert a deleted file back from snapshot.
     */
    async revertDeletedFile(filePath: string): Promise<void> {
        const normalised = path.resolve(filePath);
        const originalContent = this._snapshotManager.getSnapshot(normalised);

        if (originalContent === undefined) {
            return;
        }

        this._ignorePaths.add(normalised);

        try {
            const uri = vscode.Uri.file(normalised);
            const encoder = new TextEncoder();
            await vscode.workspace.fs.writeFile(uri, encoder.encode(originalContent));
            this._deletedFiles.delete(normalised);
        } finally {
            setTimeout(() => {
                this._ignorePaths.delete(normalised);
            }, 1000);
        }
    }

    /**
     * Check if a path should be ignored by the Watcher (because we are
     * currently writing to it ourselves as part of a revert).
     */
    isIgnored(filePath: string): boolean {
        return this._ignorePaths.has(path.resolve(filePath));
    }

    /**
     * Record that a file has been deleted by opencode.
     */
    markDeleted(filePath: string): void {
        this._deletedFiles.add(path.resolve(filePath));
    }

    /**
     * Check if a file was deleted during this session.
     */
    wasDeleted(filePath: string): boolean {
        return this._deletedFiles.has(path.resolve(filePath));
    }

    /**
     * Handle a file change event with debouncing.
     * Returns immediately; the actual showDiff is deferred.
     */
    handleFileChange(filePath: string): void {
        const normalised = path.resolve(filePath);

        // Clear any existing timer for this file
        const existing = this._debounceTimers.get(normalised);
        if (existing) {
            clearTimeout(existing);
        }

        // Set a new debounced timer
        const timer = setTimeout(() => {
            this._debounceTimers.delete(normalised);
            this.showDiff(normalised);
        }, 500);

        this._debounceTimers.set(normalised, timer);
    }

    /**
     * Clean up: clear all timers and state.
     */
    dispose(): void {
        for (const timer of this._debounceTimers.values()) {
            clearTimeout(timer);
        }
        this._debounceTimers.clear();
        this._openDiffs.clear();
        this._ignorePaths.clear();
        this._deletedFiles.clear();
    }

    // ---- private ----

    /**
     * Close the diff editor tab for a given file path.
     */
    private async _closeDiffTab(filePath: string): Promise<void> {
        this._openDiffs.delete(filePath);

        // Find and close the diff tab
        for (const group of vscode.window.tabGroups.all) {
            for (const tab of group.tabs) {
                if (tab.input instanceof vscode.TabInputTextDiff) {
                    const diffInput = tab.input as vscode.TabInputTextDiff;
                    // Check if the modified (right) side matches our file
                    if (path.resolve(diffInput.modified.fsPath) === filePath) {
                        await vscode.window.tabGroups.close(tab);
                        return;
                    }
                }
            }
        }
    }
}
