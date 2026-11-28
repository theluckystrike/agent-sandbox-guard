// Pure TypeScript sandbox policy engine: folder inheritance, ignore-file managed blocks,
// external-write violation detection, rollback safety checks, and compliance reports.
// Zero Obsidian runtime imports so it runs in Vitest, spec vectors, and browser previews.

export type ZoneTier = 'private' | 'read-only' | 'agent-writable';

export type AgentProfileId = 'claude-code' | 'cursor' | 'codex' | 'windsurf';

export type AuditEventKind = 'modify' | 'create' | 'delete';

export type ViolationSeverity = 'critical' | 'warning';

export interface FolderPolicyRule {
	folder: string;
	tier: ZoneTier;
}

export interface PolicyResolution {
	tier: ZoneTier;
	matchedFolder: string | null;
	inherited: boolean;
}

export interface AgentProfileDefinition {
	readonly id: AgentProfileId;
	readonly label: string;
	readonly fileName: string;
	readonly proOnly: boolean;
	readonly defaultExtraPatterns: readonly string[];
	readonly description: string;
}

export const AGENT_PROFILES: readonly AgentProfileDefinition[] = [
	{
		id: 'claude-code',
		label: 'Claude Code',
		fileName: '.claudeignore',
		proOnly: false,
		defaultExtraPatterns: ['.env', '.env.*', '{configDir}/plugins/*/data.json'],
		description: 'Blocks Claude Code from reading Private folders and sensitive local plugin data.',
	},
	{
		id: 'cursor',
		label: 'Cursor',
		fileName: '.cursorignore',
		proOnly: false,
		defaultExtraPatterns: ['.env', '.env.*', '*.pem', '*.key'],
		description: 'Blocks Cursor indexing and agent reads across Private folders and key files.',
	},
	{
		id: 'codex',
		label: 'Codex / Universal AI',
		fileName: '.aiignore',
		proOnly: false,
		defaultExtraPatterns: ['.env', '.env.*', '{configDir}/workspace*.json'],
		description: 'Universal AI ignore file for Codex CLI and generic local coding agents.',
	},
	{
		id: 'windsurf',
		label: 'Windsurf (Pro)',
		fileName: '.codeiumignore',
		proOnly: true,
		defaultExtraPatterns: ['.env', '.env.*', '{configDir}/plugins/*/data.json', '*.pem'],
		description: 'Blocks Windsurf / Codeium Cascade from indexing Private folders and credentials.',
	},
];

export const MANAGED_BLOCK_START = '# BEGIN agent-sandbox-guard';
export const MANAGED_BLOCK_END = '# END agent-sandbox-guard';

const TEXT_SNAPSHOT_EXTENSIONS = new Set([
	'md',
	'markdown',
	'txt',
	'json',
	'yaml',
	'yml',
	'toml',
	'ini',
	'env',
	'csv',
	'tsv',
	'xml',
	'html',
	'css',
	'js',
	'mjs',
	'cjs',
	'ts',
	'tsx',
	'jsx',
	'py',
	'sh',
	'canvas',
	'base',
]);

/**
 * Returns true only for UTF-8 text/Markdown/config files safe to snapshot and restore as text.
 * Prevents lossy UTF-8 corruption of binary attachments (PDFs, images, archives, etc.).
 */
export function isTextSnapshotPath(filePath: string): boolean {
	const norm = normalizeFolderPath(filePath);
	if (!norm) return false;
	const base = norm.slice(norm.lastIndexOf('/') + 1).toLowerCase();
	if (base === '.claudeignore' || base === '.cursorignore' || base === '.aiignore' || base === '.codeiumignore') {
		return true;
	}
	const dot = base.lastIndexOf('.');
	if (dot <= 0 || dot === base.length - 1) return false;
	return TEXT_SNAPSHOT_EXTENSIONS.has(base.slice(dot + 1));
}

export function isZoneTier(value: unknown): value is ZoneTier {
	return value === 'private' || value === 'read-only' || value === 'agent-writable';
}

export function isAgentProfileId(value: unknown): value is AgentProfileId {
	return value === 'claude-code' || value === 'cursor' || value === 'codex' || value === 'windsurf';
}

export function formatTierLabel(tier: ZoneTier): string {
	if (tier === 'private') return 'Private';
	if (tier === 'read-only') return 'Read-only';
	return 'Agent-writable';
}

/**
 * Normalizes a vault-relative folder or file path.
 * Strips leading/trailing slashes, converts backslashes, collapses repeated slashes,
 * and returns '' for root or unsafe traversal segments ('..').
 */
export function normalizeFolderPath(raw: string): string {
	const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
	if (!cleaned || cleaned === '.') return '';
	const parts = cleaned.split('/');
	for (const part of parts) {
		if (part === '..' || part === '') return '';
	}
	return parts.join('/');
}

/**
 * Normalizes and deduplicates folder policy rules (last rule wins for duplicate paths),
 * sorted deterministically by depth then lexicographically.
 */
export function normalizePolicyRules(rules: readonly FolderPolicyRule[]): FolderPolicyRule[] {
	const map = new Map<string, ZoneTier>();
	for (const rule of rules) {
		if (!rule || !isZoneTier(rule.tier)) continue;
		const folder = normalizeFolderPath(rule.folder);
		// Preserve explicit root rule '' only if raw input was explicitly '' or '/' or '.'
		const isExplicitRoot = rule.folder.trim() === '' || rule.folder.trim() === '/' || rule.folder.trim() === '.';
		if (!folder && !isExplicitRoot) continue;
		map.set(folder, rule.tier);
	}
	return [...map.entries()]
		.map(([folder, tier]) => ({ folder, tier }))
		.sort((a, b) => {
			const depthDiff = folderDepth(a.folder) - folderDepth(b.folder);
			if (depthDiff !== 0) return depthDiff;
			return a.folder.localeCompare(b.folder);
		});
}

function folderDepth(folder: string): number {
	if (!folder) return 0;
	return folder.split('/').length;
}

/**
 * Resolves the effective 3-tier access policy for any file or folder path using
 * deepest-matching folder precedence.
 */
export function resolveFolderPolicy(
	targetPath: string,
	rules: readonly FolderPolicyRule[],
	defaultTier: ZoneTier = 'read-only',
): PolicyResolution {
	const normalizedTarget = normalizeFolderPath(targetPath);
	const normalizedRules = normalizePolicyRules(rules);

	let bestRule: FolderPolicyRule | null = null;
	let bestLen = -1;

	for (const rule of normalizedRules) {
		if (rule.folder === '') {
			if (bestLen < 0) {
				bestRule = rule;
				bestLen = 0;
			}
			continue;
		}
		const exactMatch = normalizedTarget === rule.folder;
		const childMatch = normalizedTarget.startsWith(`${rule.folder}/`);
		if ((exactMatch || childMatch) && rule.folder.length > bestLen) {
			bestRule = rule;
			bestLen = rule.folder.length;
		}
	}

	if (!bestRule) {
		return {
			tier: defaultTier,
			matchedFolder: null,
			inherited: true,
		};
	}

	return {
		tier: bestRule.tier,
		matchedFolder: bestRule.folder,
		inherited: normalizedTarget !== bestRule.folder,
	};
}

/**
 * Generates deterministic gitignore-compatible lines in strict depth-ascending precedence order
 * (vault default -> depth 1 -> depth 2 -> ... -> per-agent credential guards & custom patterns),
 * so deeper Private overrides and Pro credential guards always win over shallower un-ignore rules.
 */
export function generateIgnoreBlock(
	rules: readonly FolderPolicyRule[],
	options: {
		defaultTier?: ZoneTier;
		profileId?: AgentProfileId;
		extraPatterns?: readonly string[];
		includeProfileDefaults?: boolean;
		configDir?: string;
	} = {},
): string[] {
	const normalized = normalizePolicyRules(rules);
	const ordered: string[] = [];
	const pushLine = (line: string): void => {
		const idx = ordered.indexOf(line);
		if (idx >= 0) ordered.splice(idx, 1);
		ordered.push(line);
	};

	const cfgDir = normalizeFolderPath(options.configDir ?? '') || '.config';
	const defaultTier = options.defaultTier ?? 'read-only';

	const nonPrivateFolders = normalized
		.filter((r) => r.tier !== 'private' && r.folder !== '')
		.map((r) => r.folder);

	const hasNonPrivateDescendant = (parentFolder: string): boolean =>
		nonPrivateFolders.some((child) => child.startsWith(`${parentFolder}/`));

	const addUnignoreChain = (folder: string): void => {
		const parts = folder.split('/');
		let prefix = '';
		for (let i = 0; i < parts.length; i++) {
			prefix = prefix ? `${prefix}/${parts[i]}` : (parts[i] ?? '');
			if (prefix) pushLine(`!${prefix}/`);
		}
		pushLine(`!${folder}/**`);
	};

	if (defaultTier === 'private') {
		pushLine('**/*');
	}

	// normalized is already sorted by folderDepth ascending, then folder.localeCompare.
	for (const rule of normalized) {
		if (rule.tier === 'private') {
			if (rule.folder === '') {
				pushLine('**/*');
			} else if (hasNonPrivateDescendant(rule.folder)) {
				// Omit directory-only slash so gitignore engines can descend to re-include nested overrides.
				pushLine(`${rule.folder}/**`);
			} else {
				pushLine(`${rule.folder}/`);
				pushLine(`${rule.folder}/**`);
			}
		} else if (rule.folder !== '') {
			const parentPrivate =
				defaultTier === 'private'
				|| normalized.some(
					(other) =>
						other.tier === 'private'
						&& (other.folder === '' || rule.folder.startsWith(`${other.folder}/`)),
				);
			if (parentPrivate) {
				addUnignoreChain(rule.folder);
			}
		}
	}

	const profileGuards = new Set<string>();
	if (options.includeProfileDefaults && options.profileId) {
		const profile = AGENT_PROFILES.find((p) => p.id === options.profileId);
		if (profile) {
			for (const pat of profile.defaultExtraPatterns) {
				const expanded = pat.replace('{configDir}', cfgDir).trim();
				if (expanded) profileGuards.add(expanded);
			}
		}
	}

	for (const guard of [...profileGuards].sort((a, b) => a.localeCompare(b))) {
		pushLine(guard);
	}

	// Preserve user-authored order for custom ignore patterns so custom !negations keep exact precedence.
	if (options.extraPatterns) {
		for (const pat of options.extraPatterns) {
			const trimmed = pat.trim();
			if (trimmed && !trimmed.startsWith('#')) {
				pushLine(trimmed);
			}
		}
	}

	return ordered;
}

export function detectLineEnding(text: string): '\n' | '\r\n' {
	return text.includes('\r\n') ? '\r\n' : '\n';
}

export interface ManagedBlockMergeResult {
	content: string;
	changed: boolean;
	eol: '\n' | '\r\n';
}

/**
 * Idempotently inserts or updates a managed ignore block between
 * `# BEGIN agent-sandbox-guard` and `# END agent-sandbox-guard`.
 * Preserves user-authored lines outside the block and preserves CRLF vs LF endings.
 */
export function mergeManagedBlock(
	existingContent: string,
	ignoreLines: readonly string[],
	options: { headerComment?: string } = {},
): ManagedBlockMergeResult {
	const eol = detectLineEnding(existingContent);
	const header = options.headerComment ?? '# Managed by Agent Sandbox Guard. Edit policies in Obsidian settings.';
	const blockBody = ignoreLines.length > 0
		? [MANAGED_BLOCK_START, header, ...ignoreLines, MANAGED_BLOCK_END]
		: [MANAGED_BLOCK_START, header, '# No Private folders configured.', MANAGED_BLOCK_END];
	const blockText = blockBody.join(eol);

	if (!existingContent) {
		const next = `${blockText}${eol}`;
		return { content: next, changed: next !== existingContent, eol };
	}

	const rawLines = existingContent.split(/\r?\n/);
	const startIdx = rawLines.findIndex((line) => line.trim() === MANAGED_BLOCK_START);
	const endIdx = startIdx >= 0
		? rawLines.findIndex((line, idx) => idx > startIdx && line.trim() === MANAGED_BLOCK_END)
		: -1;

	let merged: string;
	if (startIdx >= 0 && endIdx > startIdx) {
		const before = rawLines.slice(0, startIdx);
		const after = rawLines.slice(endIdx + 1);
		// Remove trailing empty element produced by final newline so we re-apply cleanly.
		while (after.length > 0 && after[after.length - 1] === '') {
			after.pop();
		}
		const combined = [...before, ...blockBody, ...after];
		merged = `${combined.join(eol)}${eol}`;
	} else {
		const trimmedExisting = existingContent.replace(/(?:\r?\n)+$/, '');
		merged = trimmedExisting
			? `${trimmedExisting}${eol}${eol}${blockText}${eol}`
			: `${blockText}${eol}`;
	}

	return {
		content: merged,
		changed: merged !== existingContent,
		eol,
	};
}

export interface IgnoreFileSpec {
	profileId: AgentProfileId;
	fileName: string;
	lines: string[];
	headerComment: string;
}

/**
 * Builds the list of ignore file specifications to generate based on Free vs Pro tier.
 * Free always generates .claudeignore, .cursorignore, and .aiignore for Private folders.
 * Pro unlocks Windsurf (.codeiumignore), per-agent default credential guards, and custom patterns.
 */
export function buildIgnoreFiles(
	rules: readonly FolderPolicyRule[],
	options: {
		proActive: boolean;
		defaultTier?: ZoneTier;
		enabledProfiles?: readonly AgentProfileId[];
		customIgnorePatterns?: readonly string[];
		includeProfileDefaults?: boolean;
		configDir?: string;
	},
): IgnoreFileSpec[] {
	const freeProfiles: AgentProfileId[] = ['claude-code', 'cursor', 'codex'];
	const requested = options.enabledProfiles && options.enabledProfiles.length > 0
		? options.enabledProfiles
		: freeProfiles;

	const activeIds = options.proActive
		? requested.filter((id) => isAgentProfileId(id))
		: requested.filter((id) => {
			const def = AGENT_PROFILES.find((p) => p.id === id);
			return def !== undefined && !def.proOnly;
		});

	const finalIds = activeIds.length > 0 ? activeIds : freeProfiles;
	const seen = new Set<AgentProfileId>();
	const specs: IgnoreFileSpec[] = [];

	for (const id of finalIds) {
		if (seen.has(id)) continue;
		seen.add(id);
		const def = AGENT_PROFILES.find((p) => p.id === id);
		if (!def) continue;
		const lines = generateIgnoreBlock(rules, {
			defaultTier: options.defaultTier,
			profileId: def.id,
			includeProfileDefaults: options.proActive && Boolean(options.includeProfileDefaults),
			extraPatterns: options.proActive ? options.customIgnorePatterns : [],
			configDir: options.configDir,
		});
		specs.push({
			profileId: def.id,
			fileName: def.fileName,
			lines,
			headerComment: `# Managed by Agent Sandbox Guard (${def.label}). Edit folder policies in Obsidian.`,
		});
	}

	return specs;
}

export interface AuditViolation {
	id: string;
	timestampIso: string;
	path: string;
	kind: AuditEventKind;
	tier: ZoneTier;
	matchedFolder: string | null;
	severity: ViolationSeverity;
	bytesDelta: number;
	hasSnapshot: boolean;
	previousContent?: string;
	rolledBack: boolean;
}

export interface DetectViolationInput {
	path: string;
	kind: AuditEventKind;
	rules: readonly FolderPolicyRule[];
	defaultTier: ZoneTier;
	isInternalEdit: boolean;
	isRollback: boolean;
	timestampIso: string;
	previousContent?: string;
	newContent?: string;
}

/**
 * Evaluates whether a vault file event violates the sandbox policy.
 * Returns null when the event is an internal Obsidian edit, a rollback write,
 * or targets an Agent-Writable folder.
 */
let violationSeq = 0;

export function detectPolicyViolation(input: DetectViolationInput): AuditViolation | null {
	if (input.isInternalEdit || input.isRollback) return null;
	const normalizedPath = normalizeFolderPath(input.path);
	if (!normalizedPath) return null;

	const resolved = resolveFolderPolicy(normalizedPath, input.rules, input.defaultTier);
	if (resolved.tier === 'agent-writable') return null;

	const severity: ViolationSeverity = resolved.tier === 'private' ? 'critical' : 'warning';
	const prevLen = input.previousContent !== undefined ? input.previousContent.length : 0;
	const nextLen = input.newContent !== undefined ? input.newContent.length : 0;
	const hasSnapshot = input.previousContent !== undefined;
	let bytesDelta = 0;
	if (input.kind === 'create' && input.newContent !== undefined) {
		bytesDelta = nextLen;
	} else if (input.kind === 'delete' && hasSnapshot) {
		bytesDelta = -prevLen;
	} else if (hasSnapshot && input.newContent !== undefined) {
		bytesDelta = nextLen - prevLen;
	}

	violationSeq += 1;
	return {
		id: `${input.timestampIso}-${violationSeq}-${normalizedPath}-${input.kind}`,
		timestampIso: input.timestampIso,
		path: normalizedPath,
		kind: input.kind,
		tier: resolved.tier,
		matchedFolder: resolved.matchedFolder,
		severity,
		bytesDelta,
		hasSnapshot,
		previousContent: input.previousContent,
		rolledBack: false,
	};
}

export interface RollbackSafetyResult {
	canRollback: boolean;
	reason?: string;
	eolPreserved: '\n' | '\r\n';
}

/**
 * Validates that a rollback snapshot exists and differs from the current file content.
 */
export function checkRollbackSafety(
	currentContent: string | null,
	snapshotContent: string | undefined,
): RollbackSafetyResult {
	if (snapshotContent === undefined) {
		return {
			canRollback: false,
			reason: 'No pre-write snapshot is available for this event.',
			eolPreserved: '\n',
		};
	}
	const eolPreserved = detectLineEnding(snapshotContent);
	if (currentContent !== null && currentContent === snapshotContent) {
		return {
			canRollback: false,
			reason: 'Current file content already matches the pre-write snapshot.',
			eolPreserved,
		};
	}
	return {
		canRollback: true,
		eolPreserved,
	};
}

export interface ComplianceReportData {
	generatedAtIso: string;
	defaultTier: ZoneTier;
	rules: readonly FolderPolicyRule[];
	ignoreFiles: readonly IgnoreFileSpec[];
	violations: readonly AuditViolation[];
	snapshotCount: number;
}

function escapeMarkdownCell(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/`/g, '\\`');
}

export function formatComplianceReportMarkdown(data: ComplianceReportData): string {
	const normalizedRules = normalizePolicyRules(data.rules);
	const privateCount = normalizedRules.filter((r) => r.tier === 'private').length;
	const readOnlyCount = normalizedRules.filter((r) => r.tier === 'read-only').length;
	const writableCount = normalizedRules.filter((r) => r.tier === 'agent-writable').length;
	const openViolations = data.violations.filter((v) => !v.rolledBack).length;

	const lines: string[] = [
		'# Agent Sandbox Guard compliance report',
		'',
		`- Generated: ${data.generatedAtIso}`,
		`- Default vault policy: ${formatTierLabel(data.defaultTier)}`,
		`- Configured folder rules: ${normalizedRules.length} (${privateCount} Private, ${readOnlyCount} Read-only, ${writableCount} Agent-writable)`,
		`- Generated ignore files: ${data.ignoreFiles.map((f) => f.fileName).join(', ') || 'None'}`,
		`- Protected snapshots cached: ${data.snapshotCount}`,
		`- Recorded violations: ${data.violations.length} (${openViolations} open)`,
		'',
		'## Folder policies',
		'',
	];

	if (normalizedRules.length === 0) {
		lines.push('No explicit folder overrides configured. All folders inherit the default vault policy.');
	} else {
		lines.push('| Folder | Policy tier |');
		lines.push('|---|---|');
		for (const rule of normalizedRules) {
			lines.push(`| \`${escapeMarkdownCell(rule.folder || '/')}\` | ${formatTierLabel(rule.tier)} |`);
		}
	}

	lines.push('', '## External write audit log', '');
	if (data.violations.length === 0) {
		lines.push('No unauthorized external writes recorded.');
	} else {
		lines.push('| Timestamp | Severity | Event | Path | Policy | Status |');
		lines.push('|---|---|---|---|---|---|');
		for (const v of data.violations) {
			const status = v.rolledBack ? 'Rolled back' : (v.hasSnapshot ? 'Snapshot ready' : 'Logged');
			lines.push(
				`| ${v.timestampIso} | ${v.severity.toUpperCase()} | ${v.kind} | \`${escapeMarkdownCell(v.path)}\` | ${formatTierLabel(v.tier)} | ${status} |`,
			);
		}
	}

	return `${lines.join('\n')}\n`;
}

export function formatComplianceReportJson(data: ComplianceReportData): string {
	const sanitizedViolations = data.violations.map((v) => ({
		id: v.id,
		timestampIso: v.timestampIso,
		path: v.path,
		kind: v.kind,
		tier: v.tier,
		matchedFolder: v.matchedFolder,
		severity: v.severity,
		bytesDelta: v.bytesDelta,
		hasSnapshot: v.hasSnapshot,
		rolledBack: v.rolledBack,
	}));

	return JSON.stringify(
		{
			generatedAtIso: data.generatedAtIso,
			defaultTier: data.defaultTier,
			snapshotCount: data.snapshotCount,
			rules: normalizePolicyRules(data.rules),
			ignoreFiles: data.ignoreFiles.map((f) => ({
				profileId: f.profileId,
				fileName: f.fileName,
				lines: f.lines,
			})),
			violations: sanitizedViolations,
		},
		null,
		2,
	);
}

/** Input contract for golden spec vectors in packages/spec/vectors/agent-sandbox-guard.json. */
export interface SandboxSpecInput {
	path: string;
	rules: FolderPolicyRule[];
	defaultTier?: ZoneTier;
	eventKind?: AuditEventKind;
	isInternalEdit?: boolean;
	existingIgnore?: string;
}

export interface SandboxSpecOutput {
	resolvedTier: ZoneTier;
	matchedFolder: string | null;
	inherited: boolean;
	ignoreLines: string[];
	violationSeverity: ViolationSeverity | null;
	mergedChanged: boolean;
	eol: '\n' | '\r\n';
}

export function evaluateSandboxForSpec(input: SandboxSpecInput): SandboxSpecOutput {
	const defaultTier = input.defaultTier ?? 'read-only';
	const resolution = resolveFolderPolicy(input.path, input.rules, defaultTier);
	const ignoreLines = generateIgnoreBlock(input.rules, { defaultTier });
	const merged = mergeManagedBlock(input.existingIgnore ?? '', ignoreLines);
	const violation = input.eventKind
		? detectPolicyViolation({
			path: input.path,
			kind: input.eventKind,
			rules: input.rules,
			defaultTier,
			isInternalEdit: Boolean(input.isInternalEdit),
			isRollback: false,
			timestampIso: '2026-11-27T00:00:00Z',
		})
		: null;

	return {
		resolvedTier: resolution.tier,
		matchedFolder: resolution.matchedFolder,
		inherited: resolution.inherited,
		ignoreLines,
		violationSeverity: violation?.severity ?? null,
		mergedChanged: merged.changed,
		eol: merged.eol,
	};
}
