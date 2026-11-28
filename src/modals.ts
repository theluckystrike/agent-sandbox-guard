import { Modal, Notice, Setting, TFolder, type App } from 'obsidian';
import {
	formatTierLabel,
	normalizeFolderPath,
	normalizePolicyRules,
	resolveFolderPolicy,
	type AuditViolation,
	type FolderPolicyRule,
	type ZoneTier,
} from './policy';
import { isPro, showProNotice } from './pro';
import type AgentSandboxGuardPlugin from './main';

function collectVaultFolders(app: App, existingRules: readonly FolderPolicyRule[]): string[] {
	const set = new Set<string>();
	for (const file of app.vault.getAllLoadedFiles()) {
		if (file instanceof TFolder && file.path && file.path !== '/') {
			const norm = normalizeFolderPath(file.path);
			if (norm) set.add(norm);
		}
	}
	for (const rule of existingRules) {
		if (rule.folder) set.add(rule.folder);
	}
	return [...set].sort((a, b) => a.localeCompare(b));
}

export class SandboxPolicyModal extends Modal {
	private readonly plugin: AgentSandboxGuardPlugin;
	private readonly onCloseCallback?: () => void;
	private newFolderDraft = '';
	private newTierDraft: ZoneTier = 'private';
	private isClosed = false;

	constructor(app: App, plugin: AgentSandboxGuardPlugin, onCloseCallback?: () => void) {
		super(app);
		this.plugin = plugin;
		this.onCloseCallback = onCloseCallback;
	}

	onOpen(): void {
		this.isClosed = false;
		this.setTitle('Sandbox folder policies');
		this.render();
	}

	onClose(): void {
		this.isClosed = true;
		this.contentEl.empty();
		this.onCloseCallback?.();
	}

	private render(): void {
		if (this.isClosed) return;
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('asg-policy-modal');

		const rules = normalizePolicyRules(this.plugin.settings.rules);
		const ruleMap = new Map<string, ZoneTier>(rules.map((r) => [r.folder, r.tier]));
		const folders = collectVaultFolders(this.app, rules);

		const privateCount = rules.filter((r) => r.tier === 'private').length;
		const readOnlyCount = rules.filter((r) => r.tier === 'read-only').length;
		const writableCount = rules.filter((r) => r.tier === 'agent-writable').length;

		// Summary bar
		const summaryEl = contentEl.createDiv({ cls: 'asg-summary-bar' });
		summaryEl.createSpan({
			cls: 'asg-badge asg-badge-private',
			text: `Private: ${privateCount}`,
		});
		summaryEl.createSpan({
			cls: 'asg-badge asg-badge-readonly',
			text: `Read-only: ${readOnlyCount}`,
		});
		summaryEl.createSpan({
			cls: 'asg-badge asg-badge-writable',
			text: `Agent-writable: ${writableCount}`,
		});
		summaryEl.createSpan({
			cls: 'asg-badge asg-badge-default',
			text: `Default: ${formatTierLabel(this.plugin.settings.defaultTier)}`,
		});

		contentEl.createEl('p', {
			cls: 'asg-muted',
			text: 'Private folders are blocked in .claudeignore, .cursorignore, and .aiignore. Deepest matching folder rule wins.',
		});

		// Add explicit folder rule
		const addSetting = new Setting(contentEl)
			.setName('Add folder policy')
			.setDesc('Enter a vault-relative folder path such as private or projects/drafts.');

		addSetting.addText((text) =>
			text
				.setPlaceholder('Folder/path')
				.setValue(this.newFolderDraft)
				.onChange((value) => {
					this.newFolderDraft = value;
				}),
		);
		addSetting.addDropdown((dd) =>
			dd
				.addOption('private', 'Private')
				.addOption('read-only', 'Read-only')
				.addOption('agent-writable', 'Agent-writable')
				.setValue(this.newTierDraft)
				.onChange((value) => {
					if (value === 'private' || value === 'read-only' || value === 'agent-writable') {
						this.newTierDraft = value;
					}
				}),
		);
		addSetting.addButton((btn) =>
			btn
				.setButtonText('Add')
				.setCta()
				.onClick(() => {
					const norm = normalizeFolderPath(this.newFolderDraft);
					if (!norm) {
						new Notice('Enter a valid vault-relative folder path.');
						return;
					}
					this.newFolderDraft = '';
					void this.plugin.setFolderPolicy(norm, this.newTierDraft).then(() => {
						if (!this.isClosed) this.render();
					});
				}),
		);

		// Folder list
		const listEl = contentEl.createDiv({ cls: 'asg-folder-list' });
		if (folders.length === 0) {
			listEl.createEl('p', {
				cls: 'asg-muted',
				text: 'No subfolders found in this vault yet. Add a folder path above to pre-configure its policy.',
			});
		} else {
			for (const folder of folders) {
				const explicitTier = ruleMap.get(folder);
				const effective = resolveFolderPolicy(folder, rules, this.plugin.settings.defaultTier);
				const row = listEl.createDiv({ cls: 'asg-folder-row' });

				const info = row.createDiv({ cls: 'asg-folder-info' });
				info.createEl('code', { cls: 'asg-folder-path', text: `${folder}/` });
				const effectiveLabel = explicitTier
					? `Explicit: ${formatTierLabel(explicitTier)}`
					: `Inherited: ${formatTierLabel(effective.tier)}${effective.matchedFolder ? ` (from ${effective.matchedFolder}/)` : ' (vault default)'}`;
				info.createSpan({
					cls: `asg-tier-pill asg-tier-${effective.tier}`,
					text: effectiveLabel,
				});

				const select = row.createEl('select', { cls: 'dropdown asg-tier-select' });
				select.setAttribute('aria-label', `Policy for ${folder}`);
				const options: Array<{ value: string; label: string }> = [
					{ value: 'inherit', label: 'Inherit' },
					{ value: 'private', label: 'Private' },
					{ value: 'read-only', label: 'Read-only' },
					{ value: 'agent-writable', label: 'Agent-writable' },
				];
				for (const opt of options) {
					const optEl = select.createEl('option', { value: opt.value, text: opt.label });
					if ((explicitTier ?? 'inherit') === opt.value) {
						optEl.selected = true;
					}
				}
				select.addEventListener('change', () => {
					const next = select.value;
					const tier = next === 'private' || next === 'read-only' || next === 'agent-writable' ? next : null;
					void this.plugin.setFolderPolicy(folder, tier).then(() => {
						if (!this.isClosed) this.render();
					});
				});
			}
		}

		// Footer actions
		const footer = new Setting(contentEl).setName('Actions');
		footer.addButton((btn) =>
			btn
				.setButtonText('Sync ignore files')
				.setCta()
				.onClick(() => {
					void this.plugin.runSyncIgnoreFiles();
				}),
		);
		footer.addButton((btn) =>
			btn.setButtonText('Audit log (pro)').onClick(() => {
				if (!isPro()) {
					showProNotice('External write audit log');
					return;
				}
				this.close();
				this.plugin.openAuditLogModal();
			}),
		);
		footer.addButton((btn) =>
			btn.setButtonText('Export report (pro)').onClick(() => {
				if (!isPro()) {
					showProNotice('Compliance report export');
					return;
				}
				void this.plugin.exportComplianceReport('markdown');
			}),
		);
		footer.addButton((btn) =>
			btn.setButtonText('Close').onClick(() => {
				this.close();
			}),
		);
	}
}

export class AuditLogModal extends Modal {
	private readonly plugin: AgentSandboxGuardPlugin;
	private readonly onCloseCallback?: () => void;
	private isClosed = false;

	constructor(app: App, plugin: AgentSandboxGuardPlugin, onCloseCallback?: () => void) {
		super(app);
		this.plugin = plugin;
		this.onCloseCallback = onCloseCallback;
	}

	onOpen(): void {
		this.isClosed = false;
		this.setTitle('External write audit log');
		this.render();
	}

	onClose(): void {
		this.isClosed = true;
		this.contentEl.empty();
		this.onCloseCallback?.();
	}

	private render(): void {
		if (this.isClosed) return;
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('asg-audit-modal');

		const violations = this.plugin.getAuditLog();
		const openCount = violations.filter((v) => !v.rolledBack).length;
		const snapshotCount = this.plugin.getSnapshotCount();

		const summaryEl = contentEl.createDiv({ cls: 'asg-summary-bar' });
		summaryEl.createSpan({
			cls: openCount > 0 ? 'asg-badge asg-badge-private' : 'asg-badge asg-badge-writable',
			text: `Open violations: ${openCount}`,
		});
		summaryEl.createSpan({
			cls: 'asg-badge asg-badge-default',
			text: `Total events: ${violations.length}`,
		});
		summaryEl.createSpan({
			cls: 'asg-badge asg-badge-readonly',
			text: `Cached snapshots: ${snapshotCount}`,
		});

		const listEl = contentEl.createDiv({ cls: 'asg-audit-list' });
		if (violations.length === 0) {
			listEl.createEl('p', {
				cls: 'asg-muted',
				text: 'No unexpected external writes detected inside private or read-only folders.',
			});
		} else {
			for (const entry of violations) {
				this.renderViolationRow(listEl, entry);
			}
		}

		const footer = new Setting(contentEl).setName('Compliance and log actions');
		footer.addButton((btn) =>
			btn.setButtonText('Capture snapshots').onClick(() => {
				void this.plugin.runCaptureSnapshots().then(() => {
					if (!this.isClosed) this.render();
				});
			}),
		);
		footer.addButton((btn) =>
			btn.setButtonText('Export Markdown').onClick(() => {
				void this.plugin.exportComplianceReport('markdown');
			}),
		);
		footer.addButton((btn) =>
			btn.setButtonText('Export JSON').onClick(() => {
				void this.plugin.exportComplianceReport('json');
			}),
		);
		if (violations.length > 0) {
			footer.addButton((btn) =>
				btn.setButtonText('Clear log').onClick(() => {
					this.plugin.clearAuditLog();
					this.render();
				}),
			);
		}
		footer.addButton((btn) =>
			btn.setButtonText('Close').onClick(() => {
				this.close();
			}),
		);
	}

	private renderViolationRow(parent: HTMLElement, entry: AuditViolation): void {
		const row = parent.createDiv({ cls: 'asg-audit-row' });

		const header = row.createDiv({ cls: 'asg-audit-row-header' });
		header.createSpan({
			cls: entry.severity === 'critical' ? 'asg-badge asg-badge-private' : 'asg-badge asg-badge-readonly',
			text: entry.severity.toUpperCase(),
		});
		header.createEl('code', { cls: 'asg-folder-path', text: entry.path });
		header.createSpan({
			cls: 'asg-muted',
			text: `${entry.kind} (${formatTierLabel(entry.tier)})`,
		});

		const meta = row.createDiv({ cls: 'asg-audit-row-meta' });
		const deltaStr = entry.bytesDelta >= 0 ? `+${entry.bytesDelta}` : `${entry.bytesDelta}`;
		meta.createSpan({
			cls: 'asg-muted',
			text: `${entry.timestampIso}  |  Delta: ${deltaStr} chars`,
		});

		const actions = row.createDiv({ cls: 'asg-audit-row-actions' });
		if (entry.rolledBack) {
			actions.createSpan({ cls: 'asg-badge asg-badge-writable', text: 'Rolled back' });
		} else if (entry.hasSnapshot) {
			const rbBtn = actions.createEl('button', {
				cls: 'mod-cta',
				text: 'Roll back',
			});
			rbBtn.type = 'button';
			rbBtn.addEventListener('click', () => {
				rbBtn.disabled = true;
				void this.plugin.rollbackAuditEntry(entry.id).then((ok) => {
					if (!this.isClosed) {
						if (ok) this.render();
						else rbBtn.disabled = false;
					}
				});
			});
		} else {
			actions.createSpan({ cls: 'asg-muted', text: 'No snapshot' });
		}
	}
}
