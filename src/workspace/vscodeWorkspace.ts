// WorkspacePort backed by the VS Code API: open buffers first, edits through WorkspaceEdit,
// and configured checks.

import * as vscode from "vscode";
import { CheckDefinition, type FileChange, type FileSnapshot, type PlannedFunction } from "../shared/schema";
import { runCheckProcess } from "./checks";
import { contentHash } from "./hash";
import {
  IGNORED_DIR,
  MAX_SOURCE_FILES,
  isSourcePath,
  type ApplyFileOutcome,
  type CheckRun,
  type RestoreFileOutcome,
  type WorkspacePort,
} from "./port";

const normalizeEol = (text: string) => text.replace(/\r\n/g, "\n");

/** One file a proposal preview changed: the editor document and its text before the preview. */
type PreviewEntry = { path: string; uri: vscode.Uri; original: string; created: boolean };

export class VsCodeWorkspace implements WorkspacePort {
  private readonly previews = new Map<string, PreviewEntry[]>();
  /**
   * Code of accepted proposals, kept unsaved in the editor until the plan is implemented: the normalized text
   * the extension left in each file's editor. A buffer that still matches is the extension's own change, not the user's.
   */
  private readonly kept = new Map<string, string>();
  /**
   * Unsaved new-file editors this extension closed (after a rejection, before writing, or on Reset). VS Code can
   * still list one as open for a moment after it closes, so the next preview reuses it as the extension's own.
   */
  private readonly discarded = new Set<string>();

  constructor(private readonly root: vscode.Uri) {}

  uri(path: string) {
    return vscode.Uri.joinPath(this.root, ...path.split("/"));
  }

  relative(uri: vscode.Uri): string | undefined {
    const rel = vscode.workspace.asRelativePath(uri, false);
    return rel === uri.fsPath || rel.startsWith("..") ? undefined : rel.replace(/\\/g, "/");
  }

  async listSourceFiles(): Promise<string[]> {
    const uris = await vscode.workspace.findFiles(
      new vscode.RelativePattern(this.root, "**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}"),
      new vscode.RelativePattern(this.root, "**/{node_modules,dist,out,build,coverage,.git,.vscode,.fnthom}/**"),
      MAX_SOURCE_FILES * 2,
    );
    return uris
      .map((uri) => this.relative(uri))
      .filter((p): p is string => !!p && isSourcePath(p) && !IGNORED_DIR.test(p))
      .sort()
      .slice(0, MAX_SOURCE_FILES);
  }

  async snapshot(paths: string[]): Promise<FileSnapshot[]> {
    return Promise.all(
      paths.map(async (path): Promise<FileSnapshot> => {
        const uri = this.uri(path);
        const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
        if (open) {
          const content = normalizeEol(open.getText());
          return { path, exists: true, content, contentHash: contentHash(content), documentVersion: open.version };
        }
        try {
          const content = normalizeEol(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
          return { path, exists: true, content, contentHash: contentHash(content) };
        } catch {
          return { path, exists: false, content: "", contentHash: contentHash("") };
        }
      }),
    );
  }

  /** Unsaved changes the user made. Accepted proposals the extension keeps unsaved in the editor do not count. */
  async dirtyPaths(paths: string[]): Promise<string[]> {
    return paths.filter((path) => {
      const document = vscode.workspace.textDocuments.find((d) => d.isDirty && d.uri.toString() === this.uri(path).toString());
      return !!document && !this.isKept(path, document);
    });
  }

  /**
   * Puts the proposal's code into the editor without saving it: into the file's own editor when the file exists,
   * otherwise into an unsaved new file bound to the target path.
   */
  async previewFunction(proposal: PlannedFunction): Promise<void> {
    if (this.previews.has(proposal.id)) return;
    const entries: PreviewEntry[] = [];
    this.previews.set(proposal.id, entries);
    try {
      for (const file of proposal.preview ?? []) {
        const { document, created: opened } = await this.editorDocument(file.path);
        let created = opened;
        if (!created && document.isDirty && !this.isKept(file.path, document)) {
          if (document.uri.scheme === "untitled") {
            // An unsaved new file at this path that this run did not make: left over from an earlier plan, kept
            // by VS Code across a restart. It is not on disk; replacing it loses only that unsaved text.
            if (!(await this.offerReplaceLeftover(file.path))) {
              throw new Error(`Close the unsaved ${file.path} tab (Don't Save), then try again.`);
            }
            created = true; // rejecting this proposal closes it, like a file the preview opened
          } else if (!(await this.offerRevert(document, file.path))) {
            throw new Error(`Save or revert ${file.path} before previewing a proposed function.`);
          }
        }
        entries.push({ path: file.path, uri: document.uri, original: document.getText(), created });
        await this.replaceText(document, file.content, `Could not preview ${file.path}.`);
        if (created) await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.One, preview: false });
      }
    } catch (err) {
      await this.discardFunctionPreview(proposal.id).catch(() => {});
      throw err;
    }
  }

  /** Leaves an accepted proposal's code in the editor, unsaved. It is saved when the whole plan is implemented. */
  async acceptFunctionPreview(functionId: string): Promise<void> {
    const entries = this.previews.get(functionId);
    if (!entries) return;
    this.previews.delete(functionId);
    for (const entry of entries) {
      const document = this.openDocument(entry.uri);
      if (document) this.kept.set(entry.path, normalizeEol(document.getText()));
    }
  }

  /** Puts back the editor text from before the preview, and closes new files the preview opened. */
  async discardFunctionPreview(functionId: string): Promise<void> {
    const entries = this.previews.get(functionId);
    if (!entries) return;
    this.previews.delete(functionId);
    for (const entry of [...entries].reverse()) {
      const document = this.openDocument(entry.uri);
      if (!document) continue; // the user closed it already
      if (entry.created) {
        await this.closePreviewDocument(document);
        continue;
      }
      await this.replaceText(document, entry.original, `Could not remove the preview from ${entry.path}.`);
      // Back to exactly the saved text: save so the editor no longer marks it modified. The file on disk does not change.
      if (document.isDirty && document.uri.scheme === "file" && (await this.diskText(document.uri)) === document.getText()) {
        await document.save();
      }
    }
  }

  /** The editor document for a path: the file itself when it exists on disk, otherwise an unsaved new file that saves there. */
  private async editorDocument(path: string): Promise<{ document: vscode.TextDocument; created: boolean }> {
    const fileUri = this.uri(path);
    if (await this.fileExists(fileUri)) return { document: await vscode.workspace.openTextDocument(fileUri), created: false };
    const untitled = fileUri.with({ scheme: "untitled" });
    const wasOpen = !!this.openDocument(untitled);
    // One this extension closed counts as new, even if VS Code still lists it.
    const ours = this.discarded.delete(untitled.toString());
    // Ask VS Code for the document rather than reusing a listed one, which may be closing.
    return { document: await vscode.workspace.openTextDocument(untitled), created: !wasOpen || ours };
  }

  private async offerReplaceLeftover(path: string): Promise<boolean> {
    const replace = "Replace it";
    const choice = await vscode.window.showWarningMessage(
      `${path} is open as an unsaved new file, probably left from an earlier plan; it is not on disk. Replace its text with the agent's proposal?`,
      { modal: true },
      replace,
    );
    return choice === replace;
  }

  private openDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
    return vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  }

  private isKept(path: string, document: vscode.TextDocument): boolean {
    return this.kept.get(path) === normalizeEol(document.getText());
  }

  private async replaceText(document: vscode.TextDocument, text: string, failure: string): Promise<void> {
    if (document.getText() === text) return;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), text);
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error(failure);
  }

  private async diskText(uri: vscode.Uri): Promise<string | undefined> {
    try {
      return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    } catch {
      return undefined;
    }
  }

  private async closePreviewDocument(document: vscode.TextDocument): Promise<void> {
    if (document.uri.scheme === "untitled") this.discarded.add(document.uri.toString());
    await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.One, preview: false });
    await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
  }

  /**
   * A file the preview needs has unsaved changes the user made. Ask before throwing them away; the saved file on
   * disk is kept either way.
   */
  private async offerRevert(document: vscode.TextDocument, path: string): Promise<boolean> {
    if (document.uri.scheme !== "file") return false;
    const discard = "Discard unsaved changes";
    const choice = await vscode.window.showWarningMessage(
      `${path} has unsaved changes. Discard them so the agent can show its proposal there?`,
      { modal: true },
      discard,
    );
    if (choice !== discard) return false;
    const saved = await this.diskText(document.uri);
    if (saved === undefined) return false;
    await this.replaceText(document, saved, `Could not discard the unsaved changes in ${path}.`);
    this.kept.delete(path);
    return document.isDirty ? document.save() : true;
  }

  private async fileExists(uri: vscode.Uri): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      return false;
    }
  }

  async apply(files: FileChange[]): Promise<ApplyFileOutcome[]> {
    // Accepted code for new files waits in unsaved editors bound to the target path. Close them so the real
    // files can be created; the change set carries their final content.
    for (const file of files) {
      const preview = this.openDocument(this.uri(file.path).with({ scheme: "untitled" }));
      if (!preview) continue;
      try {
        await this.closePreviewDocument(preview);
      } catch {
        // Creating the file below still reports what happened.
      }
    }

    const edit = new vscode.WorkspaceEdit();
    for (const file of files) {
      const uri = this.uri(file.path);
      if (file.kind === "create") {
        edit.createFile(uri, { overwrite: false, ignoreIfExists: false, contents: new TextEncoder().encode(file.newContent) });
      } else {
        const doc = await vscode.workspace.openTextDocument(uri);
        edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), file.newContent);
      }

    }

    let applied = false;
    let applyError: string | undefined;
    try {
      applied = await vscode.workspace.applyEdit(edit);
    } catch (err) {
      applyError = err instanceof Error ? err.message : String(err);
    }

    // Report what actually happened to each file, not what was intended.
    const outcomes: ApplyFileOutcome[] = [];
    for (const file of files) {
      try {
        const doc = await vscode.workspace.openTextDocument(this.uri(file.path));
        const text = normalizeEol(doc.getText());
        const matches = text === normalizeEol(file.newContent);
        const saved = matches ? (doc.isDirty ? await doc.save() : true) : false;
        outcomes.push({
          path: file.path,
          applied: matches,
          saved,
          appliedHash: contentHash(text),
          error: matches ? undefined : (applyError ?? (applied ? "content differs after apply" : "edit was rejected")),
        });
      } catch (err) {
        outcomes.push({ path: file.path, applied: false, saved: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    for (const outcome of outcomes) if (outcome.saved) this.kept.delete(outcome.path);
    return outcomes;
  }

  /**
   * Puts files back as they were before the prompt: closes unsaved new-file editors the preview opened, puts the
   * original text into existing files' editors and saves them, and deletes files the prompt created.
   */
  async restore(files: FileSnapshot[]): Promise<RestoreFileOutcome[]> {
    const outcomes: RestoreFileOutcome[] = [];
    for (const file of files) {
      const uri = this.uri(file.path);
      try {
        const untitled = this.openDocument(uri.with({ scheme: "untitled" }));
        if (untitled) await this.closePreviewDocument(untitled);
        if (file.exists) {
          if (await this.fileExists(uri)) {
            const document = await vscode.workspace.openTextDocument(uri);
            if (normalizeEol(document.getText()) !== file.content) {
              await this.replaceText(document, file.content, `Could not put back ${file.path}.`);
            }
            if (document.isDirty && !(await document.save())) throw new Error("it could not be saved");
          } else {
            await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(file.content));
          }
        } else if (await this.fileExists(uri)) {
          const edit = new vscode.WorkspaceEdit();
          edit.deleteFile(uri, { ignoreIfNotExists: true });
          if (!(await vscode.workspace.applyEdit(edit))) throw new Error("the delete was rejected");
        }
        this.kept.delete(file.path);
        const [now] = await this.snapshot([file.path]);
        const restored = !!now && now.exists === file.exists && (!file.exists || now.content === file.content);
        outcomes.push(restored ? { path: file.path, restored } : { path: file.path, restored, error: "content differs after the reset" });
      } catch (err) {
        outcomes.push({ path: file.path, restored: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return outcomes;
  }

  checkDefinitions(): CheckDefinition[] {
    const raw = vscode.workspace.getConfiguration("fnthom", this.root).get<unknown[]>("checks", []);
    return raw.flatMap((entry) => {
      const parsed = CheckDefinition.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  }

  runCheck(check: CheckDefinition, signal: AbortSignal): Promise<CheckRun> {
    return runCheckProcess(check, this.root.fsPath, signal);
  }
}

/** Read-only virtual documents for the two sides of a change diff. */
export const PROPOSAL_SCHEME = "hca-change";

export function changeUri(side: "before" | "after", path: string, version: string) {
  return vscode.Uri.from({ scheme: PROPOSAL_SCHEME, path: `/${path}`, query: new URLSearchParams({ side, version }).toString() });
}
