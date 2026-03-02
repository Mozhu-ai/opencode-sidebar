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
    private _ready = false;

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
        this._snapshots.clear();
        this._ready = false;

        try {
            await this._walk(cwd);
        } catch (e) {
            console.error('FileSnapshotManager: error taking snapshot', e);
        }

        this._ready = true;
        console.log(`FileSnapshotManager: snapshot complete, ${this._snapshots.size} files cached`);
    }

    /**
     * Get the original content of a file from the snapshot.
     * Returns undefined if the file was not in the snapshot (e.g. new file).
     */
    getSnapshot(filePath: string): string | undefined {
        // Normalise the path to handle different separators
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
     * Clear all cached snapshots.
     */
    clear(): void {
        this._snapshots.clear();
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

    private async _walk(dir: string): Promise<void> {
        let entries;
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
            return; // permission denied, etc.
        }

        const tasks: Promise<void>[] = [];

        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);

            if (entry.isDirectory()) {
                if (!IGNORED_DIRS.has(entry.name)) {
                    tasks.push(this._walk(fullPath));
                }
            } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (BINARY_EXTENSIONS.has(ext)) {
                    continue;
                }
                tasks.push(this._readAndCache(fullPath));
            }
        }

        await Promise.all(tasks);
    }

    private async _readAndCache(filePath: string): Promise<void> {
        try {
            const stat = await fs.stat(filePath);
            if (stat.size > MAX_FILE_SIZE) {
                return;
            }
            const content = await fs.readFile(filePath, 'utf-8');
            this._snapshots.set(path.resolve(filePath), content);
        } catch {
            // File may have been deleted between readdir and stat/read
        }
    }
}
