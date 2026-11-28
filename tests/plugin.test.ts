import { describe, expect, it } from 'vitest';
import { TFile, type App } from 'obsidian';
import { buildIgnoreFiles, detectPolicyViolation, type FolderPolicyRule } from '../src/policy';
import { DEFAULT_SETTINGS, normalizeSettings, parseCustomIgnorePatterns } from '../src/settings';
import { executeViolationRollback, SnapshotStore, syncIgnoreFiles } from '../src/watcher';

describe('settings normalization and custom pattern parsing', () => {
	it('recovers safe defaults from malformed saved data', () => {
		const norm = normalizeSettings({
			defaultTier: 'invalid' as never,
			internalEditGraceSeconds: 999,
			enabledProfiles: ['windsurf', 'unknown' as never],
			autoSyncIgnoreOnPolicyChange: 'yes' as never,
		});
		expect(norm.defaultTier).toBe(DEFAULT_SETTINGS.defaultTier);
		expect(norm.internalEditGraceSeconds).toBe(60);
		expect(norm.enabledProfiles).toEqual(['windsurf']);
		expect(norm.autoSyncIgnoreOnPolicyChange).toBe(true);
	});

	it('parses custom ignore patterns while skipping comments and blanks', () => {
		expect(parseCustomIgnorePatterns('# comment\n\n*.key\n  Secrets/*  \n')).toEqual([
			'*.key',
			'Secrets/*',
		]);
	});
});

describe('ignore file sync and atomic rollback', () => {
	it('writes managed blocks idempotently across dotfiles while preserving user rules and CRLF', async () => {
		const store = new Map<string, string>([
			['.claudeignore', '# User rule\r\n*.tmp\r\n'],
		]);
		const fakeApp = {
			vault: {
				getAbstractFileByPath: () => null,
				adapter: {
					exists: async (p: string) => store.has(p),
					read: async (p: string) => store.get(p) ?? '',
					write: async (p: string, data: string) => {
						store.set(p, data);
					},
				},
			},
		} as unknown as App;

		const specs = buildIgnoreFiles([{ folder: 'Private', tier: 'private' }], { proActive: false });
		const first = await syncIgnoreFiles(fakeApp, specs);
		expect(first.written).toEqual(['.claudeignore', '.cursorignore', '.aiignore']);
		expect(store.get('.claudeignore')).toContain('# User rule\r\n*.tmp\r\n');
		expect(store.get('.claudeignore')).toContain('Private/**\r\n');

		const second = await syncIgnoreFiles(fakeApp, specs);
		expect(second.written).toEqual([]);
		expect(second.unchanged).toEqual(['.claudeignore', '.cursorignore', '.aiignore']);
	});

	it('rolls back modified file atomically via vault.process preserving CRLF', async () => {
		let fileContent = 'TAMPERED\r\n';
		const mockFile = Object.create(TFile.prototype) as TFile;
		mockFile.path = 'Private/diary.md';

		let processCalled = false;
		const fakeApp = {
			vault: {
				getAbstractFileByPath: (p: string) => (p === 'Private/diary.md' ? mockFile : null),
				read: async () => fileContent,
				process: async (_file: TFile, fn: (data: string) => string) => {
					processCalled = true;
					fileContent = fn(fileContent);
					return fileContent;
				},
			},
		} as unknown as App;

		const rules: FolderPolicyRule[] = [{ folder: 'Private', tier: 'private' }];
		const violation = detectPolicyViolation({
			path: 'Private/diary.md',
			kind: 'modify',
			rules,
			defaultTier: 'read-only',
			isInternalEdit: false,
			isRollback: false,
			timestampIso: '2026-11-27T11:00:00Z',
			previousContent: 'ORIGINAL\r\nLINE\r\n',
			newContent: 'TAMPERED\r\n',
		});
		expect(violation).not.toBeNull();

		const events: string[] = [];
		const res = await executeViolationRollback(fakeApp, violation!, {
			onBeforeWrite: (p) => events.push(`before:${p}`),
			onAfterWrite: (p) => events.push(`after:${p}`),
		});

		expect(res.ok).toBe(true);
		expect(processCalled).toBe(true);
		expect(fileContent).toBe('ORIGINAL\r\nLINE\r\n');
		expect(events).toEqual(['before:Private/diary.md', 'after:Private/diary.md']);
	});

	it('invokes onError cleanup when rollback write fails so suppression does not leak', async () => {
		const mockFile = Object.create(TFile.prototype) as TFile;
		mockFile.path = 'Private/locked.md';

		const fakeApp = {
			vault: {
				getAbstractFileByPath: () => mockFile,
				read: async () => 'TAMPERED',
				process: async () => {
					throw new Error('EACCES');
				},
			},
		} as unknown as App;

		const violation = detectPolicyViolation({
			path: 'Private/locked.md',
			kind: 'modify',
			rules: [{ folder: 'Private', tier: 'private' }],
			defaultTier: 'read-only',
			isInternalEdit: false,
			isRollback: false,
			timestampIso: '2026-11-27T11:05:00Z',
			previousContent: 'ORIGINAL',
			newContent: 'TAMPERED',
		});

		const events: string[] = [];
		const res = await executeViolationRollback(fakeApp, violation!, {
			onBeforeWrite: (p) => events.push(`before:${p}`),
			onAfterWrite: (p) => events.push(`after:${p}`),
			onError: (p) => events.push(`error:${p}`),
		});

		expect(res.ok).toBe(false);
		expect(res.message).toContain('EACCES');
		expect(events).toEqual(['before:Private/locked.md', 'error:Private/locked.md']);
	});

	it('prioritizes Private folders ahead of Read-only when seeding snapshots up to maxEntries', async () => {
		const store = new SnapshotStore(2, 1024);
		const mkFile = (path: string) => ({ path, stat: { size: 20 } }) as TFile;
		const files = [mkFile('Ref/a.md'), mkFile('Ref/b.md'), mkFile('Private/secret.md')];
		const fakeApp = {
			vault: {
				getMarkdownFiles: () => files,
				cachedRead: async (f: TFile) => `content:${f.path}`,
			},
		} as unknown as App;

		const captured = await store.seedProtectedSnapshots(
			fakeApp,
			[
				{ folder: 'Private', tier: 'private' },
				{ folder: 'Ref', tier: 'read-only' },
			],
			'read-only',
		);

		expect(captured).toBe(2);
		expect(store.get('Private/secret.md')).toBe('content:Private/secret.md');
		expect(store.get('Ref/a.md')).toBe('content:Ref/a.md');
		expect(store.get('Ref/b.md')).toBeUndefined();
	});

	it('skips binary files in captureFile and refuses text rollback on binary files', async () => {
		const store = new SnapshotStore();
		const pdfFile = { path: 'Private/statement.pdf', stat: { size: 1024 } } as TFile;
		const fakeApp = {
			vault: {
				cachedRead: async () => 'CORRUPT_BINARY_TEXT',
				getAbstractFileByPath: () => null,
			},
		} as unknown as App;

		expect(await store.captureFile(fakeApp, pdfFile)).toBe(false);
		expect(store.size).toBe(0);

		const binaryViolation = detectPolicyViolation({
			path: 'Private/statement.pdf',
			kind: 'modify',
			rules: [{ folder: 'Private', tier: 'private' }],
			defaultTier: 'read-only',
			isInternalEdit: false,
			isRollback: false,
			timestampIso: '2026-11-27T12:00:00Z',
			previousContent: 'SHOULD_NOT_WRITE',
		});
		const rb = await executeViolationRollback(fakeApp, binaryViolation!, {
			onBeforeWrite: () => undefined,
			onAfterWrite: () => undefined,
		});
		expect(rb.ok).toBe(false);
		expect(rb.message).toContain('binary files');
	});

	it('recreates missing parent folders when rolling back a deleted text note', async () => {
		const createdFolders: string[] = [];
		const createdFiles = new Map<string, string>();
		const fakeApp = {
			vault: {
				getAbstractFileByPath: () => null,
				adapter: {
					exists: async (p: string) => createdFolders.includes(p),
				},
				createFolder: async (p: string) => {
					createdFolders.push(p);
				},
				create: async (p: string, data: string) => {
					createdFiles.set(p, data);
				},
			},
		} as unknown as App;

		const violation = detectPolicyViolation({
			path: 'Private/Deep/note.md',
			kind: 'delete',
			rules: [{ folder: 'Private', tier: 'private' }],
			defaultTier: 'read-only',
			isInternalEdit: false,
			isRollback: false,
			timestampIso: '2026-11-27T12:10:00Z',
			previousContent: '# Restored note\n',
		});

		const res = await executeViolationRollback(fakeApp, violation!, {
			onBeforeWrite: () => undefined,
			onAfterWrite: () => undefined,
		});
		expect(res.ok).toBe(true);
		expect(createdFolders).toEqual(['Private', 'Private/Deep']);
		expect(createdFiles.get('Private/Deep/note.md')).toBe('# Restored note\n');
	});

	it('enforces bounded snapshot eviction and skips oversized files', () => {
		const store = new SnapshotStore(2, 10);
		expect(store.set('a.md', '12345')).toBe(true);
		expect(store.set('b.md', '12345')).toBe(true);
		expect(store.set('c.md', '12345')).toBe(true);
		expect(store.size).toBe(2);
		expect(store.get('a.md')).toBeUndefined();
		expect(store.get('b.md')).toBe('12345');
		expect(store.get('c.md')).toBe('12345');
		expect(store.set('huge.md', '01234567890')).toBe(false);
	});
});
