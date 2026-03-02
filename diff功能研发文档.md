# OpenCode Sidebar - Diff 预览功能研发文档

## 1. 需求背景与目标

目前 OpenCode 作为一个 CLI 进程在侧边栏的伪终端 (PTY) 中运行。当 OpenCode 修改工作区文件时，修改会直接作用于磁盘，缺乏安全感和代码审查环节。

**目标**：借鉴 Cline 的实现，实现"OpenCode 修改文件后立即在 VS Code 弹出 Diff 预览"的功能。
- **立即触发**：文件一被修改，自动弹出。
- **独立快照**：不依赖 Git，通过插件在内存中维护文件修改前的快照。
- **范围限制**：只关注 OpenCode 运行期间的文件改动。
- **一键撤销**：在 Diff 视图提供一键还原为快照内容的按钮。

---

## 2. 架构设计

功能由以下核心模块组成：

### 2.1 FileSnapshotManager (文件快照管理器)
- **职责**：在 OpenCode 启动时，遍历当前工作区，将所有代码文件的原始内容缓存到内存 (`Map<string, string>`) 中。
- **性能优化**：
  - 异步非阻塞执行，**不阻塞 PTY 启动**（快照与 PTY 启动并行，快照未完成时暂不监听文件变化）。
  - 忽略常见忽略目录：`node_modules`, `.git`, `dist`, `out`, `build`, `.vscode`。
  - 忽略二进制和大型文件（例如 > 1MB 的文件，或 `.png`, `.jpg`, `.zip` 等扩展名）。
- **生命周期**：随 PTY 进程启动而创建/更新快照，随 PTY 进程结束而销毁缓存。
- **新建文件处理**：opencode 可能创建全新文件。这些文件在快照 Map 中不存在，此时快照基准为**空字符串**（Diff 左侧显示空文件）。撤销时直接删除该文件。

### 2.2 DiffViewProvider (Diff 视图控制器)
- **职责**：
  - `showDiff(filePath)`：调用 `vscode.diff` 命令，左侧为基于内存快照的虚拟文档（只读），右侧为当前被修改的真实文件。
  - `revertFile(filePath)`：将真实文件内容还原为内存快照中的原始内容。如果文件是新建的（快照中不存在），则删除该文件。
  - `revertDeletedFile(filePath)`：还原被 opencode 删除的文件（从快照写回磁盘）。
- **虚拟文档协议**：使用 VS Code 的 `TextDocumentContentProvider` 注册 `opencode-diff` Scheme。Provider 内部持有 `FileSnapshotManager` 的引用，通过 URI path（文件绝对路径）从快照 Map 中查询原始内容并返回。

> **重要设计变更**：原方案将原始内容 base64 编码后塞入 URI query 中。这在大文件场景下存在严重的性能和长度限制问题（一个 200KB 源文件 base64 后约 267KB）。修正方案改为：URI 中只携带文件路径作为标识，Provider 内部通过路径从 `FileSnapshotManager` 查询内容。

### 2.3 FileSystemWatcher (文件系统监听器)
- **职责**：监听工作区文件的 `onDidChange`、`onDidCreate` 和 `onDidDelete` 事件。
- **逻辑**：
  - 当文件发生变化且该文件在我们的快照管理范围内时，调用 `DiffViewProvider.showDiff` 自动打开 Diff 视图。
  - 当文件被删除且在快照中存在时，记录删除操作以便后续撤销还原。
  - **防抖 (Debounce)**：由于流式写入会高频触发 change 事件，需要对同一文件的 Diff 弹出进行防抖处理（统一使用 **500ms**），防止重复打开编辑器。如果 Diff 已经打开，后续写入无需再次调用 `vscode.diff`，VS Code 的右侧（真实文件）会自动刷新。
  - **屏蔽自身操作**：当用户点击"撤销"按钮恢复文件时，插件自身的写操作也会触发 Watcher，必须通过标志位 (`Set<string> ignorePaths`) 过滤掉这些事件，避免死循环弹出 Diff。
  - **过滤排除路径**：在 Watcher 的回调函数中过滤掉 `node_modules`、`.git`、`dist` 等目录下的文件变化，避免无关事件触发 Diff。

> **关于用户手动编辑的说明**：由于我们无法区分"opencode 的修改"和"用户的手动编辑"（两者都直接写磁盘），当前方案下用户自己编辑文件也会触发 Diff 弹出。这是一个已知的折中。如果后续需要优化，可以考虑通过 PTY 输出解析（检测 opencode 的 "writing file" 日志）来判断是否为 opencode 触发的写入，但这会增加相当的复杂度，暂不实现。

---

## 3. 详细实施步骤

### 步骤 1: 注册虚拟文档提供者 (TextDocumentContentProvider)
在 `src/extension.ts` 的 `activate` 阶段：
```typescript
// snapshotManager 需要在 Provider 和 activate 之间共享
const snapshotManager = new FileSnapshotManager();

const diffContentProvider = new class implements vscode.TextDocumentContentProvider {
    provideTextDocumentContent(uri: vscode.Uri): string {
        // 通过 URI path 从快照管理器查询原始内容
        const filePath = uri.path;
        return snapshotManager.getSnapshot(filePath) ?? "";
    }
};
vscode.workspace.registerTextDocumentContentProvider("opencode-diff", diffContentProvider);
```

### 步骤 2: 实现 FileSnapshotManager
新建 `src/FileSnapshotManager.ts`：
- 实现 `takeWorkspaceSnapshot(cwd)` 方法，使用 `vscode.workspace.findFiles` 或原生 `fs/promises` 遍历并读取文件内容，存入 Map。
- 提供 `getSnapshot(filePath)`、`hasSnapshot(filePath)`、`clear()` 等基础方法。
- 提供 `isSnapshotReady()` 方法，返回快照是否已完成，供 Watcher 判断是否开始监听。

### 步骤 3: 实现 DiffViewProvider
新建 `src/DiffViewProvider.ts`：
- `showDiff` 方法构造虚拟 URI 和真实 URI：
  ```typescript
  const leftUri = vscode.Uri.from({
      scheme: "opencode-diff",
      path: absoluteFilePath,   // 仅携带路径，不携带内容
  });
  const rightUri = vscode.Uri.file(absoluteFilePath);
  await vscode.commands.executeCommand("vscode.diff", leftUri, rightUri, title);
  ```
- `revertFile` 方法读取快照，使用 `vscode.workspace.fs.writeFile` 覆盖目标文件，或者使用 `vscode.workspace.fs.delete` 删除新建文件。并在操作完成后关闭 Diff 标签页。
- 维护一个 `openDiffs: Set<string>` 记录当前已打开 Diff 的文件路径，防止重复打开。

### 步骤 4: 集成到现有的 PTY 生命周期
修改 `src/extension.ts` 中的 `OpencodeSidebarProvider`:
- 在 `_setupPty` 方法中，**并行启动**快照和 PTY 进程：快照在后台异步执行，不阻塞 PTY 启动。快照完成后再启动 FileSystemWatcher。
- 启动 `vscode.workspace.createFileSystemWatcher('**/*')`，在回调中过滤排除路径。
- 在 `webviewView.onDidDispose` 销毁 PTY 时，一并清除快照和释放 Watcher。

### 步骤 5: 注册 UI 命令 (package.json)
- 注册 `opencode-sidebar.revertFile` 命令。
- 在 `menus.editor/title` 区域添加一个"还原"按钮（图标设为 `$(discard)` 或类似），通过 `when` 表达式（如 `isInDiffEditor` 结合自定义 context key）确保该按钮仅在我们的 Diff 视图中可见。

---

## 4. 边界与异常处理

1. **大文件防卡死**：限制单文件读取大小上限（例如 1MB），超过则不存快照。该文件被修改时不弹出 Diff。
2. **PTY 重启时的快照更新**：如果在同一窗口内多次启动/关闭 OpenCode，需要确保旧的快照被清理，新的快照基于最新的磁盘状态生成。
3. **流式输出导致的高频 Diff 闪烁**：
   - OpenCode 可能分块写入文件。
   - `onDidChange` 会被疯狂触发。
   - 解决方案：为每个文件维护一个 `timeout` 定时器，只有当该文件在 **500ms** 内没有新的写入事件时，才触发 `showDiff`。如果在 Diff 已经打开的情况下继续写入，VS Code 的右侧（真实文件）会自动刷新，不需要我们反复调用 `vscode.diff`。
4. **文件删除场景**：opencode 可能删除文件。监听 `onDidDelete` 事件，记录被删除文件的路径。提供还原能力时，从快照中读取内容并写回磁盘。
5. **新建文件后的多次修改**：opencode 创建新文件后可能继续修改它。第一次 `onDidCreate` 时快照 Map 中无该文件（基准为空），后续 `onDidChange` 不更新基准。这确保了"撤销"始终回到 opencode 介入前的状态（即文件不存在）。
6. **用户手动编辑的干扰**：当前方案无法区分 opencode 的修改和用户的手动编辑，两者都会触发 Diff。这是已知的折中，后续可通过解析 PTY 输出优化。

---

## 5. 验收标准
1. 启动 OpenCode 侧边栏后，通过 OpenCode 修改某个工作区文件。
2. VS Code 应该自动打开一个并排的 Diff 编辑器，左侧显示修改前的只读代码，右侧显示修改后的代码。
3. Diff 编辑器右上角出现"还原"按钮，点击后文件恢复原状，且 Diff 标签页自动关闭。
4. 创建新文件时，同样弹出 Diff（左侧为空），点击还原会删除该新文件。
5. 删除文件时，提供还原能力，从快照恢复被删文件。
6. 同一文件被反复修改时，不会疯狂弹出多个 Diff 标签页。
7. 点击"还原"后，不会因插件自身写入而再次弹出 Diff。