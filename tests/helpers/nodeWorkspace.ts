// WorkspacePort over a plain directory, for tests. Mirrors the VS Code implementation's contract
// (full-content writes, per-file outcomes) without an editor.

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import type { CheckDefinition, FileChange, FileSnapshot, PlannedFunction } from "../../src/shared/schema";
import { runCheckProcess } from "../../src/workspace/checks";
import { contentHash } from "../../src/workspace/hash";
import { IGNORED_DIR, isSourcePath, type ApplyFileOutcome, type RestoreFileOutcome, type WorkspacePort } from "../../src/workspace/port";

export class NodeWorkspace implements WorkspacePort {
  dirty = new Set<string>();
  failWrites = new Set<string>();
  /** Called after each file is written, to simulate edits racing the apply. */
  onWrite?: (path: string) => void;
  /** Simulated unsaved editor buffers (only with editorPreviews): text per path, for files on disk or new ones. */
  readonly buffers = new Map<string, string>();
  private readonly previews = new Map<string, { path: string; original: string | undefined }[]>();

  constructor(
    readonly root: string,
    private readonly checks: CheckDefinition[] = [],
    /** Mirror the editor: proposal previews go into unsaved buffers, which snapshots of existing files prefer. */
    private readonly options: { editorPreviews?: boolean } = {},
  ) {}

  async listSourceFiles(): Promise<string[]> {
    const found: string[] = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(path.join(this.root, dir), { withFileTypes: true })) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!IGNORED_DIR.test(rel)) await walk(rel);
        } else if (isSourcePath(rel)) found.push(rel);
      }
    };
    await walk("");
    return found.sort();
  }

  async snapshot(paths: string[]): Promise<FileSnapshot[]> {
    return Promise.all(
      paths.map(async (p) => {
        try {
          const disk = await readFile(path.join(this.root, p), "utf8");
          // Like the editor: an open buffer wins for a file on disk; an unsaved new file does not exist yet.
          const content = this.buffers.get(p) ?? disk;
          return { path: p, exists: true, content, contentHash: contentHash(content) };
        } catch {
          return { path: p, exists: false, content: "", contentHash: contentHash("") };
        }
      }),
    );
  }

  async dirtyPaths(paths: string[]) {
    return paths.filter((p) => this.dirty.has(p));
  }

  async previewFunction(proposal: PlannedFunction): Promise<void> {
    if (!this.options.editorPreviews || this.previews.has(proposal.id)) return;
    const entries = (proposal.preview ?? []).map((file) => ({ path: file.path, original: this.buffers.get(file.path) }));
    for (const file of proposal.preview ?? []) this.buffers.set(file.path, file.content);
    this.previews.set(proposal.id, entries);
  }

  async acceptFunctionPreview(functionId: string): Promise<void> {
    this.previews.delete(functionId); // the buffers stay, unsaved
  }

  async discardFunctionPreview(functionId: string): Promise<void> {
    for (const entry of [...(this.previews.get(functionId) ?? [])].reverse()) {
      if (entry.original === undefined) this.buffers.delete(entry.path);
      else this.buffers.set(entry.path, entry.original);
    }
    this.previews.delete(functionId);
  }

  async apply(files: FileChange[]): Promise<ApplyFileOutcome[]> {
    const outcomes: ApplyFileOutcome[] = [];
    for (const file of files) {
      if (this.failWrites.has(file.path)) {
        outcomes.push({ path: file.path, applied: false, saved: false, error: "simulated write failure" });
        continue;
      }
      const target = path.join(this.root, file.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.newContent, { flag: file.kind === "create" ? "wx" : "w" });
      this.buffers.delete(file.path);
      outcomes.push({ path: file.path, applied: true, saved: true, appliedHash: contentHash(file.newContent) });
      this.onWrite?.(file.path);
    }
    return outcomes;
  }

  /** Paths restore() should fail on, to simulate a file the editor will not put back. */
  failRestores = new Set<string>();

  async restore(files: FileSnapshot[]): Promise<RestoreFileOutcome[]> {
    const outcomes: RestoreFileOutcome[] = [];
    for (const file of files) {
      if (this.failRestores.has(file.path)) {
        outcomes.push({ path: file.path, restored: false, error: "simulated restore failure" });
        continue;
      }
      const target = path.join(this.root, file.path);
      this.buffers.delete(file.path);
      if (file.exists) {
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, file.content);
      } else {
        await rm(target, { force: true });
      }
      outcomes.push({ path: file.path, restored: true });
    }
    return outcomes;
  }

  checkDefinitions() {
    return this.checks;
  }

  runCheck(check: CheckDefinition, signal: AbortSignal) {
    return runCheckProcess(check, this.root, signal);
  }

  async write(p: string, content: string) {
    await mkdir(path.dirname(path.join(this.root, p)), { recursive: true });
    await writeFile(path.join(this.root, p), content);
  }
}
