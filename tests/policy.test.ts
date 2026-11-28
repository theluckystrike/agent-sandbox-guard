import { describe, expect, it } from 'vitest';
import {
	buildIgnoreFiles,
	checkRollbackSafety,
	detectPolicyViolation,
	evaluateSandboxForSpec,
	formatComplianceReportJson,
	formatComplianceReportMarkdown,
	generateIgnoreBlock,
	isTextSnapshotPath,
	MANAGED_BLOCK_END,
	MANAGED_BLOCK_START,
	mergeManagedBlock,
	normalizeFolderPath,
	normalizePolicyRules,
	resolveFolderPolicy,
	type FolderPolicyRule,
} from '../src/policy';

describe('folder path normalization and policy inheritance', () => {
	it('normalizes slashes, trims whitespace, and rejects path traversal', () => {
		expect(normalizeFolderPath('  /Private\\Journal// ')).toBe('Private/Journal');
		expect(normalizeFolderPath('.')).toBe('');
		expect(normalizeFolderPath('/')).toBe('');
		expect(normalizeFolderPath('../outside')).toBe('');
		expect(normalizeFolderPath('Private/../Secret')).toBe('');
	});

	it('resolves deepest matching folder rule over parent and default rules', () => {
		const rules: FolderPolicyRule[] = [
			{ folder: 'Private', tier: 'private' },
			{ folder: 'Private/Shared', tier: 'read-only' },
			{ folder: 'Private/Shared/Scratch', tier: 'agent-writable' },
		];

		expect(resolveFolderPolicy('Private/diary.md', rules, 'read-only')).toEqual({
			tier: 'private',
			matchedFolder: 'Private',
			inherited: true,
		});
		expect(resolveFolderPolicy('Private/Shared/brief.md', rules, 'read-only')).toEqual({
			tier: 'read-only',
			matchedFolder: 'Private/Shared',
			inherited: true,
		});
		expect(resolveFolderPolicy('Private/Shared/Scratch/todo.md', rules, 'read-only')).toEqual({
			tier: 'agent-writable',
			matchedFolder: 'Private/Shared/Scratch',
			inherited: true,
		});
		expect(resolveFolderPolicy('Reference/api.md', rules, 'read-only')).toEqual({
			tier: 'read-only',
			matchedFolder: null,
			inherited: true,
		});
	});

	it('does not confuse sibling folders that share a name prefix', () => {
		const rules: FolderPolicyRule[] = [{ folder: 'Private', tier: 'private' }];
		expect(resolveFolderPolicy('PrivateNotes/info.md', rules, 'agent-writable')).toEqual({
			tier: 'agent-writable',
			matchedFolder: null,
			inherited: true,
		});
	});

	it('deduplicates rules deterministically with last rule winning', () => {
		const normalized = normalizePolicyRules([
			{ folder: 'Private/', tier: 'read-only' },
			{ folder: 'Private', tier: 'private' },
			{ folder: 'Agent-Scratch', tier: 'agent-writable' },
		]);
		expect(normalized).toEqual([
			{ folder: 'Agent-Scratch', tier: 'agent-writable' },
			{ folder: 'Private', tier: 'private' },
		]);
	});
});

describe('ignore block generation and managed-block idempotency', () => {
	it('generates sorted ignore globs for Private folders, nested un-ignore overrides, and Private vault default', () => {
		const rules: FolderPolicyRule[] = [
			{ folder: 'Journal/Personal', tier: 'private' },
			{ folder: 'Private', tier: 'private' },
			{ folder: 'Reference', tier: 'read-only' },
			{ folder: 'Agent-Scratch', tier: 'agent-writable' },
		];
		expect(generateIgnoreBlock(rules)).toEqual([
			'Private/',
			'Private/**',
			'Journal/Personal/',
			'Journal/Personal/**',
		]);

		// Nested Read-only override inside Private emits negation rules after Private/**
		const nested = generateIgnoreBlock([
			{ folder: 'Private', tier: 'private' },
			{ folder: 'Private/Shared', tier: 'read-only' },
		]);
		expect(nested).toEqual(['Private/**', '!Private/', '!Private/Shared/', '!Private/Shared/**']);

		// Vault defaultTier === 'private' with Agent-Scratch (writable), nested Secrets (private), and Pro .env guard
		// Depth-ascending order ensures nested Secrets and Pro guards come AFTER !Agent-Scratch/**
		const deepOverride = generateIgnoreBlock(
			[
				{ folder: 'Agent-Scratch', tier: 'agent-writable' },
				{ folder: 'Agent-Scratch/Secrets', tier: 'private' },
			],
			{
				defaultTier: 'private',
				profileId: 'claude-code',
				includeProfileDefaults: true,
				extraPatterns: ['*.key'],
				configDir: '.obsidian',
			},
		);
		expect(deepOverride).toEqual([
			'**/*',
			'!Agent-Scratch/',
			'!Agent-Scratch/**',
			'Agent-Scratch/Secrets/',
			'Agent-Scratch/Secrets/**',
			'.env',
			'.env.*',
			'.obsidian/plugins/*/data.json',
			'*.key',
		]);
	});

	it('classifies text-safe vs binary paths accurately to prevent binary snapshot corruption', () => {
		expect(isTextSnapshotPath('Private/journal.md')).toBe(true);
		expect(isTextSnapshotPath('Private/config.yaml')).toBe(true);
		expect(isTextSnapshotPath('.claudeignore')).toBe(true);
		expect(isTextSnapshotPath('Private/receipt.pdf')).toBe(false);
		expect(isTextSnapshotPath('Private/photo.png')).toBe(false);
		expect(isTextSnapshotPath('Private/archive.zip')).toBe(false);
	});

	it('inserts and updates managed block idempotently while preserving user rules', () => {
		const userFile = '# Team rules\n*.tmp\nnode_modules/\n';
		const first = mergeManagedBlock(userFile, ['Private/', 'Private/**']);
		expect(first.changed).toBe(true);
		expect(first.eol).toBe('\n');
		expect(first.content).toContain('# Team rules\n*.tmp\nnode_modules/');
		expect(first.content).toContain(MANAGED_BLOCK_START);
		expect(first.content).toContain('Private/**');
		expect(first.content).toContain(MANAGED_BLOCK_END);

		const second = mergeManagedBlock(first.content, ['Private/', 'Private/**']);
		expect(second.changed).toBe(false);
		expect(second.content).toBe(first.content);

		const third = mergeManagedBlock(first.content, ['Secrets/', 'Secrets/**']);
		expect(third.changed).toBe(true);
		expect(third.content).toContain('# Team rules\n*.tmp\nnode_modules/');
		expect(third.content).toContain('Secrets/**');
		expect(third.content).not.toContain('Private/**');
	});

	it('preserves CRLF line endings and content both above and below the managed block', () => {
		const crlfExisting = [
			'# Above',
			'*.log',
			MANAGED_BLOCK_START,
			'# old',
			'OldPrivate/',
			MANAGED_BLOCK_END,
			'# Below',
			'dist/',
			'',
		].join('\r\n');

		const res = mergeManagedBlock(crlfExisting, ['Private/', 'Private/**']);
		expect(res.eol).toBe('\r\n');
		expect(res.changed).toBe(true);
		expect(res.content).not.toMatch(/(?<!\r)\n/);
		expect(res.content).toContain('# Above\r\n*.log\r\n');
		expect(res.content).toContain('Private/\r\nPrivate/**\r\n');
		expect(res.content).toContain('# Below\r\ndist/\r\n');
	});

	it('gates Windsurf (.codeiumignore), profile defaults, and custom patterns behind Pro', () => {
		const rules: FolderPolicyRule[] = [{ folder: 'Private', tier: 'private' }];
		const freeSpecs = buildIgnoreFiles(rules, {
			proActive: false,
			enabledProfiles: ['claude-code', 'cursor', 'codex', 'windsurf'],
			includeProfileDefaults: true,
			customIgnorePatterns: ['Secrets/*.key'],
		});
		expect(freeSpecs.map((s) => s.fileName)).toEqual(['.claudeignore', '.cursorignore', '.aiignore']);
		expect(freeSpecs[0]?.lines).toEqual(['Private/', 'Private/**']);

		const proSpecs = buildIgnoreFiles(rules, {
			proActive: true,
			enabledProfiles: ['claude-code', 'cursor', 'codex', 'windsurf'],
			includeProfileDefaults: true,
			customIgnorePatterns: ['Secrets/*.key'],
		});
		expect(proSpecs.map((s) => s.fileName)).toEqual([
			'.claudeignore',
			'.cursorignore',
			'.aiignore',
			'.codeiumignore',
		]);
		expect(proSpecs[3]?.lines).toContain('.env');
		expect(proSpecs[3]?.lines).toContain('Secrets/*.key');
	});
});

describe('external-write violation detection and rollback safety', () => {
	const rules: FolderPolicyRule[] = [
		{ folder: 'Private', tier: 'private' },
		{ folder: 'Reference', tier: 'read-only' },
		{ folder: 'Agent-Scratch', tier: 'agent-writable' },
	];

	it('flags Private edits as critical and Read-Only edits as warning', () => {
		const priv = detectPolicyViolation({
			path: 'Private/journal.md',
			kind: 'modify',
			rules,
			defaultTier: 'read-only',
			isInternalEdit: false,
			isRollback: false,
			timestampIso: '2026-11-27T10:00:00Z',
			previousContent: 'Hello',
			newContent: 'Hello world!',
		});
		expect(priv?.severity).toBe('critical');
		expect(priv?.bytesDelta).toBe(7);
		expect(priv?.hasSnapshot).toBe(true);

		const ro = detectPolicyViolation({
			path: 'Reference/spec.md',
			kind: 'modify',
			rules,
			defaultTier: 'read-only',
			isInternalEdit: false,
			isRollback: false,
			timestampIso: '2026-11-27T10:01:00Z',
		});
		expect(ro?.severity).toBe('warning');

		const created = detectPolicyViolation({
			path: 'Private/injected.md',
			kind: 'create',
			rules,
			defaultTier: 'read-only',
			isInternalEdit: false,
			isRollback: false,
			timestampIso: '2026-11-27T10:02:00Z',
			newContent: '123456',
		});
		expect(created?.bytesDelta).toBe(6);

		const deleted = detectPolicyViolation({
			path: 'Private/deleted.md',
			kind: 'delete',
			rules,
			defaultTier: 'read-only',
			isInternalEdit: false,
			isRollback: false,
			timestampIso: '2026-11-27T10:03:00Z',
			previousContent: '12345678',
		});
		expect(deleted?.bytesDelta).toBe(-8);
	});

	it('ignores Agent-Writable folders, internal edits, and rollback writes', () => {
		expect(
			detectPolicyViolation({
				path: 'Agent-Scratch/draft.md',
				kind: 'modify',
				rules,
				defaultTier: 'read-only',
				isInternalEdit: false,
				isRollback: false,
				timestampIso: '2026-11-27T10:00:00Z',
			}),
		).toBeNull();

		expect(
			detectPolicyViolation({
				path: 'Private/journal.md',
				kind: 'modify',
				rules,
				defaultTier: 'read-only',
				isInternalEdit: true,
				isRollback: false,
				timestampIso: '2026-11-27T10:00:00Z',
			}),
		).toBeNull();

		expect(
			detectPolicyViolation({
				path: 'Private/journal.md',
				kind: 'modify',
				rules,
				defaultTier: 'read-only',
				isInternalEdit: false,
				isRollback: true,
				timestampIso: '2026-11-27T10:00:00Z',
			}),
		).toBeNull();
	});

	it('validates rollback safety and detects preserved CRLF line endings', () => {
		expect(checkRollbackSafety('current', undefined).canRollback).toBe(false);
		expect(checkRollbackSafety('same\r\nline', 'same\r\nline').canRollback).toBe(false);
		const safe = checkRollbackSafety('modified\n', 'original\r\nline\r\n');
		expect(safe).toEqual({ canRollback: true, eolPreserved: '\r\n' });
	});
});

describe('compliance reports and golden spec helper', () => {
	it('formats deterministic Markdown and JSON compliance reports without leaking full file contents', () => {
		const rules: FolderPolicyRule[] = [{ folder: 'Private', tier: 'private' }];
		const specs = buildIgnoreFiles(rules, { proActive: false });
		const v = detectPolicyViolation({
			path: 'Private/diary.md',
			kind: 'modify',
			rules,
			defaultTier: 'read-only',
			isInternalEdit: false,
			isRollback: false,
			timestampIso: '2026-11-27T12:00:00Z',
			previousContent: 'TOP_SECRET_NOTE_BODY',
			newContent: 'TAMPERED_BODY',
		});

		const md = formatComplianceReportMarkdown({
			generatedAtIso: '2026-11-27T12:05:00Z',
			defaultTier: 'read-only',
			rules,
			ignoreFiles: specs,
			violations: v ? [v] : [],
			snapshotCount: 3,
		});
		expect(md).toContain('# Agent Sandbox Guard compliance report');
		expect(md).toContain('`Private` | Private');
		expect(md).toContain('CRITICAL');
		expect(md).not.toContain('TOP_SECRET_NOTE_BODY');

		const jsonStr = formatComplianceReportJson({
			generatedAtIso: '2026-11-27T12:05:00Z',
			defaultTier: 'read-only',
			rules,
			ignoreFiles: specs,
			violations: v ? [v] : [],
			snapshotCount: 3,
		});
		const parsed = JSON.parse(jsonStr) as { violations: Array<Record<string, unknown>>; snapshotCount: number };
		expect(parsed.snapshotCount).toBe(3);
		expect(parsed.violations).toHaveLength(1);
		expect(parsed.violations[0]?.previousContent).toBeUndefined();
	});

	it('evaluates golden spec vectors cleanly', () => {
		const out = evaluateSandboxForSpec({
			path: 'Private/Shared/brief.md',
			rules: [
				{ folder: 'Private', tier: 'private' },
				{ folder: 'Private/Shared', tier: 'read-only' },
			],
			defaultTier: 'read-only',
		});
		expect(out.resolvedTier).toBe('read-only');
		expect(out.matchedFolder).toBe('Private/Shared');
		expect(out.ignoreLines).toEqual(['Private/**', '!Private/', '!Private/Shared/', '!Private/Shared/**']);
	});
});
