import * as fs from 'fs/promises';
import * as path from 'path';

const IGNORED_DIRS = new Set([
    'node_modules', '.git', 'dist', 'out', 'build', '.vscode',
    '.vscode-test', '__pycache__', '.cache', '.next', '.nuxt',
    'coverage', '.svn', '.hg',
]);

const BINARY_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.svg', '.webp',
    '.zip', '.tar', '.gz', '.rar', '.7z',
    '.exe', '.dll', '.so', '.dylib', '.bin',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    '.mp3', '.mp4', '.avi', '.mov', '.wav', '.flac',
    '.woff', '.woff2', '.ttf', '.eot', '.otf',
    '.vsix', '.lock',
]);

const MAX_FILE_SIZE = 1 * 1024 * 1024; // 1MB

export class FileSnapshotManager {
    private _snapshots: Map<string, string> = new Map();
    private _knownFiles: Set<string> = new Set();
    private _ready = false;
    private _snapshotRunId = 0;

    /**
     * Whether the snapshot process has completed.
     */
    get isReady(): boolean {
        return this._ready;
    }

    /**
     * Walk the workspace directory and cache all eligible source files.
     */
    async takeWorkspaceSnapshot(cwd: string): Promise<void> {
        const runId = ++this._snapshotRunId;
        const nextSnapshots: Map<string, string> = new Map();
        const nextKnownFiles: Set<string> = new Set();
        this._ready = false;

        try {
            await this._walk(cwd, nextSnapshots, nextKnownFiles, runId);
        } catch (e) {
            console.error('FileSnapshotManager: error taking snapshot', e);
        }

        if (runId !== this._snapshotRunId) {
            return;
        }

        this._snapshots = nextSnapshots;
        this._knownFiles = nextKnownFiles;
        this._ready = true;
        console.log(`FileSnapshotManager: snapshot complete, ${this._snapshots.size} files cached`);
    }

    /**
     * Get the original content of a file from the snapshot.
     * Returns undefined if the file was not in the snapshot (e.g. new file).
     */
    getSnapshot(filePath: string): string | undefined {
        const normalised = path.resolve(filePath);
        return this._snapshots.get(normalised);
    }

    /**
     * Check if a file exists in the snapshot.
     */
    hasSnapshot(filePath: string): boolean {
        const normalised = path.resolve(filePath);
        return this._snapshots.has(normalised);
    }

    /**
     * Check whether a file existed when the workspace snapshot was taken,
     * even if we did not keep its full contents.
     */
    hasKnownPath(filePath: string): boolean {
        const normalised = path.resolve(filePath);
        return this._knownFiles.has(normalised);
    }

    /**
     * Clear all cached snapshots.
     */
    clear(): void {
        this._snapshotRunId++;
        this._snapshots.clear();
        this._knownFiles.clear();
        this._ready = false;
    }

    /**
     * Check whether a given file path is within a directory we should monitor
     * (i.e. not inside an ignored directory).
     */
    isPathEligible(filePath: string): boolean {
        const parts = filePath.split(path.sep);
        for (const part of parts) {
            if (IGNORED_DIRS.has(part)) {
                return false;
            }
        }
        const ext = path.extname(filePath).toLowerCase();
        if (BINARY_EXTENSIONS.has(ext)) {
            return false;
        }
        return true;
    }

    // ---- private ----

    private async _walk(
        dir: string,
        snapshots: Map<string, string>,
        knownFiles: Set<string>,
        runId: number,
    ): Promise<void> {
        if (runId !== this._snapshotRunId) {
            return;
        }

        let entries;
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }

        const tasks: Promise<void>[] = [];

        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);

            if (entry.isDirectory()) {
                if (!IGNORED_DIRS.has(entry.name)) {
                    tasks.push(this._walk(fullPath, snapshots, knownFiles, runId));
                }
            } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (BINARY_EXTENSIONS.has(ext)) {
                    continue;
                }
                tasks.push(this._readAndCache(fullPath, snapshots, knownFiles, runId));
            }
        }

        await Promise.all(tasks);
    }

    private async _readAndCache(
        filePath: string,
        snapshots: Map<string, string>,
        knownFiles: Set<string>,
        runId: number,
    ): Promise<void> {
        if (runId !== this._snapshotRunId) {
            return;
        }

        try {
            const stat = await fs.stat(filePath);
            const normalised = path.resolve(filePath);
            knownFiles.add(normalised);
            if (stat.size > MAX_FILE_SIZE) {
                return;
            }
            const content = await fs.readFile(filePath, 'utf-8');
            if (runId !== this._snapshotRunId) {
                return;
            }
            snapshots.set(normalised, content);
        } catch {
            // File may have been deleted between readdir and stat/read.
        }
    }
}