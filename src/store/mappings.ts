import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import {
  MappingFile,
  TicketBranches,
  WorkspaceMappings,
  emptyFile,
  emptyWorkspace,
  normalizeFile,
} from './model.js';

/**
 * Persists ticket → branch links to a JSON file the user can hand-edit.
 *
 * Every mutation re-reads the file first: it is deliberately user-editable, so
 * an in-memory copy can go stale at any moment and writing it back wholesale
 * would silently discard the user's edits.
 */
export class MappingStore {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
  ) {}

  get filePath(): string {
    const configured = vscode.workspace
      .getConfiguration('jiradescent')
      .get<string>('mappingFilePath');
    if (configured && configured.trim()) {
      return path.resolve(configured.trim());
    }
    return path.join(this.context.globalStorageUri.fsPath, 'mappings.json');
  }

  /** Mappings are scoped to the open folder so two parent folders never collide. */
  get workspaceKey(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  async read(): Promise<MappingFile> {
    try {
      const text = await fs.readFile(this.filePath, 'utf8');
      return normalizeFile(JSON.parse(text));
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') {
        this.output.appendLine(
          `[mappings] Could not read ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (err instanceof SyntaxError) {
          void vscode.window.showWarningMessage(
            `Jiradescent: ${path.basename(this.filePath)} is not valid JSON, so no branch mappings were loaded. ` +
              `Fix or delete the file to restore them.`,
          );
        }
      }
      return emptyFile();
    }
  }

  async readWorkspace(): Promise<WorkspaceMappings> {
    const key = this.workspaceKey;
    if (!key) {
      return emptyWorkspace();
    }
    const file = await this.read();
    return file.workspaces[key] ?? emptyWorkspace();
  }

  /** Read-modify-write under a promise chain so concurrent commands serialize. */
  private queue: Promise<unknown> = Promise.resolve();

  private async update(
    mutate: (ws: WorkspaceMappings, file: MappingFile) => void,
  ): Promise<void> {
    const run = async (): Promise<void> => {
      const key = this.workspaceKey;
      if (!key) {
        throw new Error('Open a folder before creating branch mappings.');
      }
      const file = await this.read();
      const ws = file.workspaces[key] ?? emptyWorkspace();
      mutate(ws, file);
      file.workspaces[key] = ws;
      await this.write(file);
    };

    this.queue = this.queue.then(run, run);
    await this.queue;
  }

  private async write(file: MappingFile): Promise<void> {
    const target = this.filePath;
    await fs.mkdir(path.dirname(target), { recursive: true });

    // Write to a sibling temp file and rename, so a crash mid-write cannot
    // leave a truncated mapping file behind.
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, target);
  }

  async getTicketBranches(ticketKey: string): Promise<TicketBranches> {
    const ws = await this.readWorkspace();
    return ws.tickets[ticketKey.toUpperCase()] ?? {};
  }

  async setBranch(ticketKey: string, repoKey: string, branch: string): Promise<void> {
    await this.update((ws) => {
      const key = ticketKey.toUpperCase();
      ws.tickets[key] = { ...(ws.tickets[key] ?? {}), [repoKey]: branch };
    });
  }

  async setBranches(ticketKey: string, entries: Record<string, string>): Promise<void> {
    await this.update((ws) => {
      const key = ticketKey.toUpperCase();
      ws.tickets[key] = { ...(ws.tickets[key] ?? {}), ...entries };
    });
  }

  async unsetBranch(ticketKey: string, repoKey: string): Promise<void> {
    await this.update((ws) => {
      const key = ticketKey.toUpperCase();
      const branches = ws.tickets[key];
      if (!branches) {
        return;
      }
      delete branches[repoKey];
      if (!Object.keys(branches).length) {
        delete ws.tickets[key];
      }
    });
  }

  async setProject(name: string, ticketKeys: string[]): Promise<void> {
    await this.update((ws) => {
      ws.projects[name] = [...new Set(ticketKeys.map((k) => k.toUpperCase()))];
    });
  }

  async addToProject(name: string, ticketKeys: string[]): Promise<void> {
    await this.update((ws) => {
      const existing = ws.projects[name] ?? [];
      ws.projects[name] = [
        ...new Set([...existing, ...ticketKeys.map((k) => k.toUpperCase())]),
      ];
    });
  }

  async removeFromProject(name: string, ticketKey: string): Promise<void> {
    await this.update((ws) => {
      const existing = ws.projects[name];
      if (existing) {
        ws.projects[name] = existing.filter((k) => k !== ticketKey.toUpperCase());
      }
    });
  }

  async deleteProject(name: string): Promise<void> {
    await this.update((ws) => {
      delete ws.projects[name];
    });
  }

  async renameProject(from: string, to: string): Promise<void> {
    await this.update((ws) => {
      if (ws.projects[from]) {
        ws.projects[to] = ws.projects[from];
        delete ws.projects[from];
      }
    });
  }

  /** Create the file if absent so "Open Mapping File" never opens nothing. */
  async ensureFile(): Promise<vscode.Uri> {
    const target = this.filePath;
    try {
      await fs.access(target);
    } catch {
      await this.write(await this.read());
    }
    return vscode.Uri.file(target);
  }
}
