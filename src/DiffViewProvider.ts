import * as vscode from 'vscode';
import * as path from 'path';
import { FileSnapshotManager } from './FileSnapshotManager';

export const DIFF_VIEW_URI_SCHEME = 'opencode-diff';
type DiffUriKind = 'original' | 'deleted';
type DiffEditorMode = 'current' | 'deleted';
const ORIGINAL_DIFF_AUTHORITY = 'original';
const DELETED_DIFF_AUTHORITY = 'deleted';

export class DiffViewProvider {
    private _openDiffs: Set<string> = new Set();
    private _openDiffModes: Map<string, DiffEditorMode> = new Map();
    private _ignorePaths: Set<string> = new Set();
    private _debounceTimers: Map<string, NodeJS.Timeout> = new Map();
    private _deletedFiles: Set<string> = new Set();
    private _createdFiles: Set<string> = new Set();
    private readonly _disposables: vscode.Disposable[] = [];

    constructor(
        private readonly _snapshotManager: FileSnapshotManager,
    ) {
        this._disposables.push(
            vscode.window.tabGroups.onDidChangeTabs((event) => {
                for (const tab of event.closed) {
                    const trackedPath = DiffViewProvider.getTrackedFilePathFromTab(tab);
                    if (trackedPath) {
                        this._openDiffs.delete(trackedPath);
                        this._openDiffModes.delete(trackedPath);
                    }
                }
            }),
        );
    }

    static isManagedDiffInput(input: unknown): input is vscode.TabInputTextDiff {
        return input instanceof vscode.TabInputTextDiff
            && (
                input.original.scheme === DIFF_VIEW_URI_SCHEME
                || input.modified.scheme === DIFF_VIEW_URI_SCHEME
            );
    }

    static getTrackedFilePath(uri: vscode.Uri): string | undefined {
        if (uri.scheme !== DIFF_VIEW_URI_SCHEME || !uri.query) {
            return undefined;
        }

        return path.resolve(uri.query);
    }

    static getDiffUriKind(uri: vscode.Uri): DiffUriKind | undefined {
        if (uri.scheme !== DIFF_VIEW_URI_SCHEME) {
            return undefined;
        }

        return uri.authority === DELETED_DIFF_AUTHORITY ? 'deleted' : 'original';
    }

    /**
     * Open a diff editor for the given file path.
     * Left side: original snapshot (read-only via virtual document).
     * Right side: current file on disk (editable).
     */
    async showDiff(filePath: string): Promise<void> {
        const normalised = path.resolve(filePath);
        const fileName = path.basename(normalised);
        const hasSnapshot = this._snapshotManager.hasSnapshot(normalised);
        const isTrackedNewFile = this._createdFiles.has(normalised);

        if (!hasSnapshot && !isTrackedNewFile) {
            return;
        }

        const leftUri = DiffViewProvider.createDiffUri(normalised, 'original');
        const rightUri = vscode.Uri.file(normalised);
        const title = hasSnapshot
            ? `${fileName}: Original -> OpenCode's Changes`
            : `${fileName}: New File (OpenCode)`;

        this._deletedFiles.delete(normalised);
        await this._openDiff(normalised, leftUri, rightUri, title, 'current');
    }

    /**
     * Open a diff editor showing that a tracked file was deleted.
     */
    async showDeletedDiff(filePath: string): Promise<void> {
        const normalised = path.resolve(filePath);
        if (!this._snapshotManager.hasSnapshot(normalised)) {
            return;
        }

        const fileName = path.basename(normalised);
        const leftUri = DiffViewProvider.createDiffUri(normalised, 'original');
        const rightUri = DiffViewProvider.createDiffUri(normalised, 'deleted');
        const title = `${fileName}: Original -> Deleted`;

        await this._openDiff(normalised, leftUri, rightUri, title, 'deleted');
    }

    /**
     * Revert a file to its original snapshot content.
     * - If the file existed before opencode: restore original content.
     * - If the file is new (no snapshot): delete it.
     */
    async revertFile(filePath: string): Promise<void> {
        const normalised = path.resolve(filePath);
        this._ignorePaths.add(normalised);

        try {
            const originalContent = this._snapshotManager.getSnapshot(normalised);

            if (originalContent !== undefined) {
                const uri = vscode.Uri.file(normalised);
                const encoder = new TextEncoder();
                await vscode.workspace.fs.writeFile(uri, encoder.encode(originalContent));
            } else {
                const uri = vscode.Uri.file(normalised);
                try {
                    await vscode.workspace.fs.delete(uri);
                } catch {
                    // File may already be deleted.
                }
            }

            this._createdFiles.delete(normalised);
            this._deletedFiles.delete(normalised);
            await this._closeDiffTab(normalised);
        } finally {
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
            await this._closeDiffTab(normalised);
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
     * Record that a new file was created in this session before diffing it.
     */
    handleFileCreate(filePath: string): void {
        const normalised = path.resolve(filePath);
        this._createdFiles.add(normalised);
        this.handleFileChange(normalised);
    }

    /**
     * Handle a file change event with debouncing.
     * Returns immediately; the actual showDiff is deferred.
     */
    handleFileChange(filePath: string): void {
        const normalised = path.resolve(filePath);
        this._deletedFiles.delete(normalised);

        const existing = this._debounceTimers.get(normalised);
        if (existing) {
            clearTimeout(existing);
        }

        const timer = setTimeout(() => {
            this._debounceTimers.delete(normalised);

            if (!this._snapshotManager.hasSnapshot(normalised) && !this._createdFiles.has(normalised)) {
                return;
            }

            void this.showDiff(normalised);
        }, 500);

        this._debounceTimers.set(normalised, timer);
    }

    /**
     * Handle a file deletion event.
     * Existing files open a deleted diff; transient new files simply clear state.
     */
    handleFileDelete(filePath: string): void {
        const normalised = path.resolve(filePath);
        this._deletedFiles.add(normalised);

        const existing = this._debounceTimers.get(normalised);
        if (existing) {
            clearTimeout(existing);
        }

        const timer = setTimeout(() => {
            this._debounceTimers.delete(normalised);

            if (!this._snapshotManager.hasSnapshot(normalised)) {
                this._createdFiles.delete(normalised);
                this._deletedFiles.delete(normalised);
                void this._closeDiffTab(normalised);
                return;
            }

            void this.showDeletedDiff(normalised);
        }, 100);

        this._debounceTimers.set(normalised, timer);
    }

    /**
     * Reset per-session state while keeping event subscriptions alive.
     */
    reset(): void {
        for (const timer of this._debounceTimers.values()) {
            clearTimeout(timer);
        }
        this._debounceTimers.clear();
        this._openDiffs.clear();
        this._openDiffModes.clear();
        this._ignorePaths.clear();
        this._deletedFiles.clear();
        this._createdFiles.clear();
    }

    /**
     * Dispose all state and listeners.
     */
    dispose(): void {
        this.reset();

        while (this._disposables.length > 0) {
            this._disposables.pop()?.dispose();
        }
    }

    // ---- private ----

    /**
     * Close the diff editor tab for a given file path.
     */
    private async _closeDiffTab(filePath: string): Promise<void> {
        this._openDiffs.delete(filePath);
        this._openDiffModes.delete(filePath);
        const tabsToClose: vscode.Tab[] = [];

        for (const group of vscode.window.tabGroups.all) {
            for (const tab of group.tabs) {
                const trackedPath = DiffViewProvider.getTrackedFilePathFromTab(tab);
                if (trackedPath === filePath) {
                    tabsToClose.push(tab);
                }
            }
        }

        if (tabsToClose.length > 0) {
            await vscode.window.tabGroups.close(tabsToClose, true);
        }
    }

    private async _openDiff(
        filePath: string,
        leftUri: vscode.Uri,
        rightUri: vscode.Uri,
        title: string,
        mode: DiffEditorMode,
    ): Promise<void> {
        if (this._openDiffs.has(filePath)) {
            if (this._openDiffModes.get(filePath) === mode) {
                return;
            }

            await this._closeDiffTab(filePath);
        }

        this._openDiffs.add(filePath);
        this._openDiffModes.set(filePath, mode);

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
            this._openDiffs.delete(filePath);
            this._openDiffModes.delete(filePath);
        }
    }

    private static createDiffUri(filePath: string, kind: DiffUriKind): vscode.Uri {
        const normalised = path.resolve(filePath);

        return vscode.Uri.from({
            scheme: DIFF_VIEW_URI_SCHEME,
            authority: kind === 'deleted' ? DELETED_DIFF_AUTHORITY : ORIGINAL_DIFF_AUTHORITY,
            path: `/${path.basename(normalised)}`,
            query: normalised,
        });
    }

    private static getTrackedFilePathFromTab(tab: vscode.Tab): string | undefined {
        if (!DiffViewProvider.isManagedDiffInput(tab.input)) {
            return undefined;
        }

        return DiffViewProvider.getTrackedFilePath(tab.input.original)
            ?? DiffViewProvider.getTrackedFilePath(tab.input.modified);
    }
}