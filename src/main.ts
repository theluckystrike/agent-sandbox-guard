import { Modal, Notice, Plugin, TAbstractFile, TFile, TFolder } from 'obsidian';
import { createGitHubSponsors } from './license/github-obsidian';
import type { SponsorsManager } from './license/index';
import {
	buildIgnoreFiles,
	detectPolicyViolation,
	formatComplianceReportJson,
	formatComplianceReportMarkdown,
	isTextSnapshotPath,
	normalizeFolderPath,
	normalizePolicyRules,
	resolveFolderPolicy,
	type AuditViolation,
	type ZoneTier,
} from './policy';
import { bindPro, isPro, onProChange, resetPro, showProNotice, SPONSORS } from './pro';
import {
	AgentSandboxGuardSettingTab,
	DEFAULT_SETTINGS,
	normalizeSettings,
	parseCustomIgnorePatterns,
	type AgentSandboxGuardSettings,
} from './settings';
import { AuditLogModal, SandboxPolicyModal } from './modals';
import { WhatProModal } from './what-pro';
import { ensureParentFolder, executeViolationRollback, SnapshotStore, syncIgnoreFiles } from './watcher';

const MAX_AUDIT_LOG_ENTRIES = 200;
const SUPPRESS_WINDOW_MS = 2000;

export default class AgentSandboxGuardPlugin extends Plugin {
	settings: AgentSandboxGuardSettings = { ...DEFAULT_SETTINGS };
	pro: SponsorsManager | null = null;
	private settingTab: AgentSandboxGuardSettingTab | null = null;
	private activeModal: Modal | null = null;
	private statusBarEl: HTMLElement | null = null;
	private readonly snapshots = new SnapshotStore();
	private readonly auditLog: AuditViolation[] = [];
	private readonly lastInternalEditMs = new Map<string, number>();
	private lastFileOpUiMs = 0;
	private lastActiveMetaUiMs = 0;
	private lastVaultRenameMs = 0;
	private readonly suppressedUntilMs = new Map<string, number>();
	private syncQueue: Promise<void> = Promise.resolve();
	private customPatternSyncTimer: number | null = null;
	private unloaded = false;
	private layoutReady = false;
	private seededOnStartup = false;

	async onload(): Promise<void> {
		this.unloaded = false;
		this.layoutReady = false;
		this.seededOnStartup = false;
		await this.loadSettings();

		this.pro = createGitHubSponsors(this.app, this.manifest.id, SPONSORS, this);
		this.pro.init();
		bindPro(this.pro, () => this.openWhatPro());

		this.register(
			onProChange(() => {
				if (this.unloaded) return;
				this.updateStatusBar();
				this.settingTab?.update();
				if (this.layoutReady && isPro() && this.settings.autoCaptureSnapshots) {
					this.seededOnStartup = true;
					void this.snapshots.seedProtectedSnapshots(
						this.app,
						this.settings.rules,
						this.settings.defaultTier,
					);
				}
			}),
		);

		this.app.workspace.onLayoutReady(() => {
			if (this.unloaded) return;
			this.layoutReady = true;
			void (async () => {
				try {
					await this.pro?.refresh();
				} catch {
					// Offline or transient GitHub error; cached Pro state stays intact.
				}
				if (this.unloaded) return;
				if (!this.seededOnStartup && isPro() && this.settings.autoCaptureSnapshots) {
					this.seededOnStartup = true;
					await this.snapshots.seedProtectedSnapshots(
						this.app,
						this.settings.rules,
						this.settings.defaultTier,
					);
				}
				if (!this.unloaded) {
					this.updateStatusBar();
					this.settingTab?.update();
				}
			})();
		});

		this.settingTab = new AgentSandboxGuardSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass('asg-status-bar');
		this.registerDomEvent(this.statusBarEl, 'click', () => {
			if (isPro()) {
				this.openAuditLogModal();
			} else {
				this.openPolicyModal();
			}
		});
		this.updateStatusBar();

		this.addRibbonIcon('shield-check', 'Open sandbox policy manager', () => {
			this.openPolicyModal();
		});

		this.addCommand({
			id: 'open-sandbox-policy',
			name: 'Open sandbox policy manager',
			callback: () => {
				this.openPolicyModal();
			},
		});

		this.addCommand({
			id: 'sync-ignore-files',
			name: 'Generate and sync AI ignore files',
			callback: () => {
				void this.runSyncIgnoreFiles();
			},
		});

		this.addCommand({
			id: 'open-audit-log',
			name: 'Open external write audit log (pro)',
			callback: () => {
				if (!isPro()) {
					showProNotice('External write audit log');
					return;
				}
				this.openAuditLogModal();
			},
		});

		this.addCommand({
			id: 'capture-snapshots',
			name: 'Capture protected folder snapshots (pro)',
			callback: () => {
				if (!isPro()) {
					showProNotice('Pre-write protected snapshots');
					return;
				}
				void this.runCaptureSnapshots();
			},
		});

		this.addCommand({
			id: 'export-compliance-markdown',
			name: 'Export compliance report as Markdown (pro)',
			callback: () => {
				if (!isPro()) {
					showProNotice('Compliance report export');
					return;
				}
				void this.exportComplianceReport('markdown');
			},
		});

		this.addCommand({
			id: 'export-compliance-json',
			name: 'Export compliance report as JSON (pro)',
			callback: () => {
				if (!isPro()) {
					showProNotice('Compliance report export');
					return;
				}
				void this.exportComplianceReport('json');
			},
		});

		this.addCommand({
			id: 'open-what-pro',
			name: 'See what pro adds',
			callback: () => {
				this.openWhatPro();
			},
		});

		// Track targeted in-app UI interactions without suppressing background agent writes
		// while the user is simply typing in another note's editor.
		this.registerDomEvent(activeDocument, 'keydown', (evt: KeyboardEvent) => {
			const target = evt.targetNode?.instanceOf(Element) ? evt.targetNode : null;
			const inEditor = Boolean(target?.closest('.cm-editor'));
			const inNonEditorDocView = Boolean(
				target?.closest('.metadata-container')
				|| target?.closest('.canvas-wrapper')
				|| target?.closest('.bases-view'),
			);
			if (inNonEditorDocView) {
				this.lastActiveMetaUiMs = Date.now();
				return;
			}
			// Command shortcuts (e.g. Cmd/Ctrl+N) or non-editor keys (File Explorer delete/confirm modal)
			if (!inEditor || evt.metaKey || evt.ctrlKey) {
				this.lastFileOpUiMs = Date.now();
			}
		});
		this.registerDomEvent(activeDocument, 'pointerdown', (evt: PointerEvent) => {
			const target = evt.targetNode?.instanceOf(Element) ? evt.targetNode : null;
			if (!target) return;
			if (
				target.closest('.metadata-container')
				|| target.closest('.markdown-preview-view input[type="checkbox"]')
				|| target.closest('.canvas-wrapper')
				|| target.closest('.bases-view')
			) {
				this.lastActiveMetaUiMs = Date.now();
				return;
			}
			// Catch non-editor clicks (including SVG icons in File Explorer/ribbon) and wikilink clicks in editor.
			if (
				!target.closest('.cm-editor')
				|| target.closest('.cm-hmd-internal-link')
				|| target.closest('.internal-link')
			) {
				this.lastFileOpUiMs = Date.now();
			}
		});

		this.registerEvent(
			this.app.workspace.on('editor-change', (_editor, info) => {
				const file = info.file;
				if (file) {
					this.lastInternalEditMs.set(file.path, Date.now());
				}
			}),
		);

		this.registerEvent(
			this.app.workspace.on('file-open', (file) => {
				if (file && isPro() && this.settings.autoCaptureSnapshots && isTextSnapshotPath(file.path)) {
					const resolved = resolveFolderPolicy(file.path, this.settings.rules, this.settings.defaultTier);
					if (resolved.tier !== 'agent-writable' && this.snapshots.get(file.path) === undefined) {
						void this.snapshots.captureFile(this.app, file);
					}
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on('modify', (file) => {
				void this.handleVaultFileEvent('modify', file);
			}),
		);

		this.registerEvent(
			this.app.vault.on('create', (file) => {
				void this.handleVaultFileEvent('create', file);
			}),
		);

		this.registerEvent(
			this.app.vault.on('delete', (file) => {
				void this.handleVaultFileEvent('delete', file);
			}),
		);

		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				this.lastVaultRenameMs = Date.now();
				this.snapshots.rename(oldPath, file.path);
				if (file instanceof TFolder) {
					void this.handleFolderRename(oldPath, file.path);
				}
			}),
		);
	}

	onunload(): void {
		this.unloaded = true;
		if (this.customPatternSyncTimer !== null) {
			window.clearTimeout(this.customPatternSyncTimer);
			this.customPatternSyncTimer = null;
		}
		this.closeActiveModal();
		resetPro();
		this.snapshots.clear();
		this.auditLog.length = 0;
		this.lastInternalEditMs.clear();
		this.suppressedUntilMs.clear();
	}

	async loadSettings(): Promise<void> {
		this.settings = normalizeSettings((await this.loadData()) as Partial<AgentSandboxGuardSettings> | null);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	openPolicyModal(): void {
		this.closeActiveModal();
		const modal = new SandboxPolicyModal(this.app, this, () => {
			if (this.activeModal === modal) this.activeModal = null;
		});
		this.activeModal = modal;
		modal.open();
	}

	openAuditLogModal(): void {
		this.closeActiveModal();
		const modal = new AuditLogModal(this.app, this, () => {
			if (this.activeModal === modal) this.activeModal = null;
		});
		this.activeModal = modal;
		modal.open();
	}

	openWhatPro(): void {
		this.closeActiveModal();
		const modal = new WhatProModal(this.app, () => {
			if (this.activeModal === modal) this.activeModal = null;
		});
		this.activeModal = modal;
		modal.open();
	}

	closeActiveModal(): void {
		if (this.activeModal) {
			const modal = this.activeModal;
			this.activeModal = null;
			modal.close();
		}
	}

	getAuditLog(): readonly AuditViolation[] {
		return this.auditLog;
	}

	getSnapshotCount(): number {
		return this.snapshots.size;
	}

	clearAuditLog(): void {
		this.auditLog.length = 0;
		this.updateStatusBar();
	}

	async setFolderPolicy(folder: string, tier: ZoneTier | null): Promise<void> {
		const norm = normalizeFolderPath(folder);
		if (!norm) return;
		const filtered = this.settings.rules.filter((r) => normalizeFolderPath(r.folder) !== norm);
		if (tier !== null) {
			filtered.push({ folder: norm, tier });
		}
		this.settings.rules = normalizePolicyRules(filtered);
		await this.saveSettings();
		this.updateStatusBar();
		if (this.settings.autoSyncIgnoreOnPolicyChange) {
			await this.runSyncIgnoreFiles(true);
		}
		if (isPro() && this.settings.autoCaptureSnapshots && tier !== 'agent-writable') {
			await this.snapshots.seedProtectedSnapshots(
				this.app,
				this.settings.rules,
				this.settings.defaultTier,
			);
		}
	}

	async runSyncIgnoreFiles(quiet = false): Promise<void> {
		const task = this.syncQueue.then(async () => {
			if (this.unloaded) return;
			const specs = buildIgnoreFiles(this.settings.rules, {
				proActive: isPro(),
				defaultTier: this.settings.defaultTier,
				enabledProfiles: this.settings.enabledProfiles,
				includeProfileDefaults: this.settings.includeProfileDefaults,
				customIgnorePatterns: parseCustomIgnorePatterns(this.settings.customIgnorePatternsText),
				configDir: this.app.vault.configDir,
			});
			for (const spec of specs) {
				this.suppressPath(spec.fileName);
			}
			try {
				const res = await syncIgnoreFiles(this.app, specs);
				for (const spec of specs) {
					this.suppressPath(spec.fileName);
				}
				if (!quiet) {
					const total = res.written.length + res.unchanged.length;
					const detail = res.written.length > 0
						? `Updated ${res.written.join(', ')}.`
						: `All ${total} ignore files are already up to date.`;
					new Notice(detail);
				}
			} catch (err) {
				new Notice(
					`Failed to sync ignore files: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		});
		this.syncQueue = task.catch(() => undefined);
		await task;
	}

	async runCaptureSnapshots(): Promise<void> {
		const count = await this.snapshots.seedProtectedSnapshots(
			this.app,
			this.settings.rules,
			this.settings.defaultTier,
		);
		new Notice(`Captured ${count} protected folder snapshots.`);
	}

	async rollbackAuditEntry(entryId: string): Promise<boolean> {
		const entry = this.auditLog.find((v) => v.id === entryId);
		if (!entry) return false;
		const result = await executeViolationRollback(this.app, entry, {
			onBeforeWrite: (path) => {
				this.suppressPath(path);
			},
			onAfterWrite: (path, restored) => {
				this.snapshots.set(path, restored);
				this.suppressPath(path);
			},
			onError: (path) => {
				this.suppressedUntilMs.delete(path);
			},
		});
		if (result.ok) {
			entry.rolledBack = true;
			entry.previousContent = undefined;
			this.updateStatusBar();
		}
		new Notice(result.message);
		return result.ok;
	}

	async exportComplianceReport(format: 'markdown' | 'json'): Promise<string | null> {
		const nowIso = new Date().toISOString();
		const specs = buildIgnoreFiles(this.settings.rules, {
			proActive: isPro(),
			defaultTier: this.settings.defaultTier,
			enabledProfiles: this.settings.enabledProfiles,
			includeProfileDefaults: this.settings.includeProfileDefaults,
			customIgnorePatterns: parseCustomIgnorePatterns(this.settings.customIgnorePatternsText),
			configDir: this.app.vault.configDir,
		});
		const payload = {
			generatedAtIso: nowIso,
			defaultTier: this.settings.defaultTier,
			rules: this.settings.rules,
			ignoreFiles: specs,
			violations: this.auditLog,
			snapshotCount: this.snapshots.size,
		};
		const content = format === 'json'
			? formatComplianceReportJson(payload)
			: formatComplianceReportMarkdown(payload);

		const ext = format === 'json' ? 'json' : 'md';
		const stamp = nowIso.replace(/[:.]/g, '-').slice(0, 19);
		const folder = normalizeFolderPath(this.settings.reportFolder);
		const basePrefix = folder
			? `${folder}/agent-sandbox-compliance-${stamp}`
			: `agent-sandbox-compliance-${stamp}`;

		let targetPath = `${basePrefix}.${ext}`;
		let suffix = 2;
		try {
			await ensureParentFolder(this.app, targetPath);
			while (await this.app.vault.adapter.exists(targetPath)) {
				targetPath = `${basePrefix}-${suffix}.${ext}`;
				suffix++;
			}
			this.suppressPath(targetPath);
			await this.app.vault.create(targetPath, content);
			this.suppressPath(targetPath);
			new Notice(`Exported compliance report to ${targetPath}.`);
			return targetPath;
		} catch (err) {
			this.suppressedUntilMs.delete(targetPath);
			new Notice(
				`Failed to export compliance report: ${err instanceof Error ? err.message : String(err)}`,
			);
			return null;
		}
	}

	async updateSetting(key: string, value: unknown): Promise<boolean> {
		const proKeys = new Set([
			'watchExternalWrites',
			'autoCaptureSnapshots',
			'enableWindsurfProfile',
			'includeProfileDefaults',
			'customIgnorePatternsText',
			'reportFolder',
		]);
		if (proKeys.has(key) && !isPro()) {
			showProNotice('This sandbox guard setting');
			return false;
		}

		let shouldSyncIgnore = false;
		let shouldSeedSnapshots = false;

		if (key === 'defaultTier' && (value === 'private' || value === 'read-only' || value === 'agent-writable')) {
			this.settings.defaultTier = value;
			shouldSyncIgnore = this.settings.autoSyncIgnoreOnPolicyChange;
			shouldSeedSnapshots = value !== 'agent-writable';
		} else if (key === 'autoSyncIgnoreOnPolicyChange' && typeof value === 'boolean') {
			this.settings.autoSyncIgnoreOnPolicyChange = value;
		} else if (key === 'watchExternalWrites' && typeof value === 'boolean') {
			this.settings.watchExternalWrites = value;
			shouldSeedSnapshots = value;
		} else if (key === 'autoCaptureSnapshots' && typeof value === 'boolean') {
			this.settings.autoCaptureSnapshots = value;
			shouldSeedSnapshots = value;
		} else if (key === 'enableWindsurfProfile' && typeof value === 'boolean') {
			const next = new Set(this.settings.enabledProfiles);
			if (value) next.add('windsurf');
			else next.delete('windsurf');
			this.settings.enabledProfiles = [...next];
			shouldSyncIgnore = this.settings.autoSyncIgnoreOnPolicyChange;
		} else if (key === 'includeProfileDefaults' && typeof value === 'boolean') {
			this.settings.includeProfileDefaults = value;
			shouldSyncIgnore = this.settings.autoSyncIgnoreOnPolicyChange;
		} else if (key === 'customIgnorePatternsText' && typeof value === 'string') {
			this.settings.customIgnorePatternsText = value;
			if (this.settings.autoSyncIgnoreOnPolicyChange) {
				if (this.customPatternSyncTimer !== null) {
					window.clearTimeout(this.customPatternSyncTimer);
				}
				this.customPatternSyncTimer = window.setTimeout(() => {
					this.customPatternSyncTimer = null;
					void this.runSyncIgnoreFiles(true);
				}, 400);
			}
		} else if (key === 'reportFolder' && typeof value === 'string') {
			this.settings.reportFolder = normalizeFolderPath(value);
		} else {
			return false;
		}

		await this.saveSettings();
		this.updateStatusBar();
		if (shouldSyncIgnore) {
			await this.runSyncIgnoreFiles(true);
		}
		if (shouldSeedSnapshots && this.layoutReady && isPro() && this.settings.autoCaptureSnapshots) {
			await this.snapshots.seedProtectedSnapshots(
				this.app,
				this.settings.rules,
				this.settings.defaultTier,
			);
		}
		return true;
	}

	private suppressPath(path: string): void {
		this.suppressedUntilMs.set(path, Date.now() + SUPPRESS_WINDOW_MS);
	}

	private isPathSuppressed(path: string, now: number): boolean {
		const until = this.suppressedUntilMs.get(path);
		if (until === undefined) return false;
		if (now <= until) return true;
		this.suppressedUntilMs.delete(path);
		return false;
	}

	private async handleFolderRename(oldPath: string, newPath: string): Promise<void> {
		const normOld = normalizeFolderPath(oldPath);
		const normNew = normalizeFolderPath(newPath);
		if (!normOld || !normNew || normOld === normNew) return;
		let changed = false;
		const updated = this.settings.rules.map((rule) => {
			if (rule.folder === normOld) {
				changed = true;
				return { folder: normNew, tier: rule.tier };
			}
			if (rule.folder.startsWith(`${normOld}/`)) {
				changed = true;
				return { folder: `${normNew}${rule.folder.slice(normOld.length)}`, tier: rule.tier };
			}
			return rule;
		});
		if (!changed) return;
		this.settings.rules = normalizePolicyRules(updated);
		await this.saveSettings();
		this.updateStatusBar();
		if (this.settings.autoSyncIgnoreOnPolicyChange) {
			await this.runSyncIgnoreFiles(true);
		}
	}

	private isInternalVaultAction(kind: 'modify' | 'create' | 'delete', file: TFile, now: number): boolean {
		const graceMs = this.settings.internalEditGraceSeconds * 1000;
		const lastEdit = this.lastInternalEditMs.get(file.path) ?? 0;
		if (now - lastEdit <= graceMs) return true;

		if (!activeDocument.hasFocus()) return false;

		if (kind === 'create' || kind === 'delete') {
			return now - this.lastFileOpUiMs <= graceMs;
		}

		// Obsidian automatically updates internal links across referencing notes right after a rename.
		if (now - this.lastVaultRenameMs <= graceMs) {
			return true;
		}

		// For modify events, treat Properties UI, Reading-view checkboxes, Canvas, or Bases edits on the active file as internal.
		if (now - this.lastActiveMetaUiMs <= graceMs) {
			const activeFile = this.app.workspace.getActiveFile();
			return activeFile !== null && activeFile.path === file.path;
		}
		return false;
	}

	private async handleVaultFileEvent(kind: 'modify' | 'create' | 'delete', file: TAbstractFile): Promise<void> {
		if (this.unloaded || !this.layoutReady || !(file instanceof TFile)) return;
		if (!isPro() || !this.settings.watchExternalWrites) return;

		const now = Date.now();
		const isInternalEdit = this.isInternalVaultAction(kind, file, now);
		const isPluginWrite = this.isPathSuppressed(file.path, now);
		const textSafe = isTextSnapshotPath(file.path);

		const previousContent = textSafe ? this.snapshots.get(file.path) : undefined;
		let newContent: string | undefined;
		if (kind !== 'delete' && textSafe) {
			try {
				newContent = await this.app.vault.read(file);
			} catch {
				newContent = undefined;
			}
			if (this.unloaded) return;
		}

		const violation = detectPolicyViolation({
			path: file.path,
			kind,
			rules: this.settings.rules,
			defaultTier: this.settings.defaultTier,
			isInternalEdit,
			isRollback: isPluginWrite,
			timestampIso: new Date(now).toISOString(),
			previousContent,
			newContent,
		});

		if (violation) {
			this.auditLog.unshift(violation);
			if (this.auditLog.length > MAX_AUDIT_LOG_ENTRIES) {
				this.auditLog.length = MAX_AUDIT_LOG_ENTRIES;
			}
			this.updateStatusBar();
			new Notice(
				`Sandbox guard: external ${kind} in ${violation.tier} folder (${file.path}).`,
				6000,
			);
		}

		// Update snapshot cache only for text-safe files so binary attachments are never corrupted.
		if (kind === 'delete') {
			this.snapshots.remove(file.path);
		} else if (textSafe && newContent !== undefined && this.settings.autoCaptureSnapshots) {
			const resolved = resolveFolderPolicy(file.path, this.settings.rules, this.settings.defaultTier);
			if (resolved.tier !== 'agent-writable') {
				this.snapshots.set(file.path, newContent);
			}
		}
	}

	private updateStatusBar(): void {
		if (!this.statusBarEl) return;
		const openViolations = this.auditLog.filter((v) => !v.rolledBack).length;
		if (isPro() && openViolations > 0) {
			this.statusBarEl.setText(`Sandbox: ${openViolations} alert${openViolations === 1 ? '' : 's'}`);
			this.statusBarEl.addClass('asg-status-alert');
		} else {
			const privateCount = this.settings.rules.filter((r) => r.tier === 'private').length;
			this.statusBarEl.setText(`Sandbox: ${privateCount} private`);
			this.statusBarEl.removeClass('asg-status-alert');
		}
	}
}

export const NOTEMODS_TIER2_META = { cutoff: '2026-12-04T00:00:00Z', oneTimeTier: 690565, monthlyTier: 690564, oneTimeUsd: 29, monthlyUsd: 9 };
