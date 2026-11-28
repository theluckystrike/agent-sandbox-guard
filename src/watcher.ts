// Vault file operations: atomic ignore-file sync (vault.process + dotfile adapter fallback),
// bounded pre-write snapshot store, and atomic 1-click rollback.
import { TFile, type App } from 'obsidian';
import {
	checkRollbackSafety,
	isTextSnapshotPath,
	mergeManagedBlock,
	resolveFolderPolicy,
	type AuditViolation,
	type FolderPolicyRule,
	type IgnoreFileSpec,
	type ZoneTier,
} from './policy';

export const MAX_SNAPSHOT_BYTES = 512 * 1024;
export const MAX_SNAPSHOT_COUNT = 200;

export interface IgnoreSyncResult {
	written: string[];
	unchanged: string[];
}

/**
 * Writes managed ignore blocks to each target ignore file (.claudeignore, .cursorignore, .aiignore, .codeiumignore).
 * Uses atomic vault.process when Obsidian indexes the file as a TFile, and falls back to vault.adapter.process
 * or read/write for hidden dotfiles not indexed by getAbstractFileByPath.
 */
export async function syncIgnoreFiles(app: App, specs: readonly IgnoreFileSpec[]): Promise<IgnoreSyncResult> {
	const written: string[] = [];
	const unchanged: string[] = [];

	for (const spec of specs) {
		const abstract = app.vault.getAbstractFileByPath(spec.fileName);
		let didChange = false;

		if (abstract instanceof TFile) {
			await app.vault.process(abstract, (existing) => {
				const res = mergeManagedBlock(existing, spec.lines, { headerComment: spec.headerComment });
				didChange = res.changed;
				return res.content;
			});
		} else {
			const adapter = app.vault.adapter as typeof app.vault.adapter & {
				process?: (normalizedPath: string, fn: (data: string) => string) => Promise<string>;
			};
			const exists = await adapter.exists(spec.fileName);
			if (exists && typeof adapter.process === 'function') {
				await adapter.process(spec.fileName, (existing) => {
					const res = mergeManagedBlock(existing, spec.lines, { headerComment: spec.headerComment });
					didChange = res.changed;
					return res.content;
				});
			} else {
				const existing = exists ? await adapter.read(spec.fileName) : '';
				const res = mergeManagedBlock(existing, spec.lines, { headerComment: spec.headerComment });
				didChange = res.changed;
				if (res.changed || !exists) {
					await adapter.write(spec.fileName, res.content);
				}
			}
		}

		if (didChange) written.push(spec.fileName);
		else unchanged.push(spec.fileName);
	}

	return { written, unchanged };
}

/**
 * Bounded in-memory pre-write snapshot store for Private and Read-Only files.
 */
export class SnapshotStore {
	private readonly snapshots = new Map<string, string>();
	private readonly maxEntries: number;
	private readonly maxBytes: number;

	constructor(maxEntries = MAX_SNAPSHOT_COUNT, maxBytes = MAX_SNAPSHOT_BYTES) {
		this.maxEntries = maxEntries;
		this.maxBytes = maxBytes;
	}

	get size(): number {
		return this.snapshots.size;
	}

	get(path: string): string | undefined {
		return this.snapshots.get(path);
	}

	set(path: string, content: string): boolean {
		if (content.length > this.maxBytes) {
			this.snapshots.delete(path);
			return false;
		}
		if (this.snapshots.has(path)) {
			this.snapshots.delete(path);
		} else if (this.snapshots.size >= this.maxEntries) {
			const oldest = this.snapshots.keys().next().value;
			if (oldest !== undefined) this.snapshots.delete(oldest);
		}
		this.snapshots.set(path, content);
		return true;
	}

	remove(path: string): void {
		this.snapshots.delete(path);
	}

	rename(oldPath: string, newPath: string): void {
		const existing = this.snapshots.get(oldPath);
		if (existing !== undefined) {
			this.snapshots.delete(oldPath);
			this.set(newPath, existing);
		}
	}

	clear(): void {
		this.snapshots.clear();
	}

	async captureFile(app: App, file: TFile): Promise<boolean> {
		if (!isTextSnapshotPath(file.path)) return false;
		if (file.stat && file.stat.size > this.maxBytes) return false;
		try {
			const content = await app.vault.cachedRead(file);
			return this.set(file.path, content);
		} catch {
			return false;
		}
	}

	/**
	 * Seeds or refreshes pre-write snapshots for Markdown files inside Private and Read-Only zones,
	 * prioritizing Private folders ahead of Read-Only folders up to maxEntries.
	 */
	async seedProtectedSnapshots(
		app: App,
		rules: readonly FolderPolicyRule[],
		defaultTier: ZoneTier,
	): Promise<number> {
		const privateFiles: TFile[] = [];
		const readOnlyFiles: TFile[] = [];

		for (const file of app.vault.getMarkdownFiles()) {
			const res = resolveFolderPolicy(file.path, rules, defaultTier);
			if (res.tier === 'private') privateFiles.push(file);
			else if (res.tier === 'read-only') readOnlyFiles.push(file);
		}

		const selected: TFile[] = [];
		for (const file of [...privateFiles, ...readOnlyFiles]) {
			if (selected.length >= this.maxEntries) break;
			if (!isTextSnapshotPath(file.path)) continue;
			if (file.stat && file.stat.size > this.maxBytes) continue;
			selected.push(file);
		}

		// Insert Read-only first and Private last so Map eviction removes Read-only before Private.
		const insertOrder = selected.reverse();
		let captured = 0;
		for (const file of insertOrder) {
			if (await this.captureFile(app, file)) {
				captured++;
			}
		}
		return captured;
	}
}

export interface RollbackExecutionResult {
	ok: boolean;
	message: string;
}

/**
 * Ensures every parent directory segment of a vault-relative file path exists before creating a file.
 */
export async function ensureParentFolder(app: App, filePath: string): Promise<void> {
	const lastSlash = filePath.lastIndexOf('/');
	if (lastSlash <= 0) return;
	const parentDir = filePath.slice(0, lastSlash);
	if (await app.vault.adapter.exists(parentDir)) return;
	const segments = parentDir.split('/');
	let current = '';
	for (const seg of segments) {
		current = current ? `${current}/${seg}` : seg;
		if (!(await app.vault.adapter.exists(current))) {
			await app.vault.createFolder(current);
		}
	}
}

/**
 * Atomically restores a violation's pre-write snapshot using vault.process (or vault.create if deleted).
 * Invokes onBeforeWrite / onAfterWrite / onError hooks so the plugin suppresses self-triggered violation alerts
 * without leaking suppression entries if a write fails.
 */
export async function executeViolationRollback(
	app: App,
	violation: AuditViolation,
	hooks: {
		onBeforeWrite: (path: string) => void;
		onAfterWrite: (path: string, restoredContent: string) => void;
		onError?: (path: string) => void;
	},
): Promise<RollbackExecutionResult> {
	if (!isTextSnapshotPath(violation.path)) {
		return { ok: false, message: 'Text rollback is disabled for binary files to prevent data corruption.' };
	}
	const existingFile = app.vault.getAbstractFileByPath(violation.path);
	let currentContent: string | null = null;
	if (existingFile instanceof TFile) {
		try {
			currentContent = await app.vault.read(existingFile);
		} catch {
			currentContent = null;
		}
	}

	const check = checkRollbackSafety(currentContent, violation.previousContent);
	if (!check.canRollback || violation.previousContent === undefined) {
		return { ok: false, message: check.reason ?? 'Rollback is not available.' };
	}

	const snapshot = violation.previousContent;
	hooks.onBeforeWrite(violation.path);
	try {
		if (existingFile instanceof TFile) {
			await app.vault.process(existingFile, () => snapshot);
		} else {
			await ensureParentFolder(app, violation.path);
			await app.vault.create(violation.path, snapshot);
		}
		hooks.onAfterWrite(violation.path, snapshot);
		return { ok: true, message: `Rolled back ${violation.path} to pre-write snapshot.` };
	} catch (err) {
		hooks.onError?.(violation.path);
		return {
			ok: false,
			message: `Rollback failed for ${violation.path}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}
