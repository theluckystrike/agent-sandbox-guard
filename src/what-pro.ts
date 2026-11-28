// Interactive "What pro adds" modal with live pure-TS demos.
import { Modal, Setting, type App } from 'obsidian';
import {
	buildIgnoreFiles,
	detectPolicyViolation,
	formatComplianceReportMarkdown,
	mergeManagedBlock,
	type FolderPolicyRule,
} from './policy';
import { isPro, PRO_UI, proGoUrl } from './pro';

interface DemoItem {
	readonly id: string;
	readonly title: string;
	readonly summary: string;
	readonly render: (el: HTMLElement) => void;
}

const SAMPLE_RULES: FolderPolicyRule[] = [
	{ folder: 'Private', tier: 'private' },
	{ folder: 'Reference', tier: 'read-only' },
	{ folder: 'Agent-Scratch', tier: 'agent-writable' },
];

function createDemoItems(configDir: string): DemoItem[] {
	return [
		{
			id: 'watcher-rollback',
			title: 'External write audit & 1-click rollback',
			summary: 'Detect unexpected modifications inside Private or Read-only folders and restore the pre-write snapshot atomically.',
			render: (el) => {
				const violation = detectPolicyViolation({
					path: 'Private/Journal/2026-11-27.md',
					kind: 'modify',
					rules: SAMPLE_RULES,
					defaultTier: 'read-only',
					isInternalEdit: false,
					isRollback: false,
					timestampIso: '2026-11-27T09:14:22Z',
					previousContent: '# Personal journal\nOriginal private note content.\n',
					newContent: '# Personal journal\nOverwritten by external CLI agent.\n',
				});
				const pre = el.createEl('pre', { cls: 'asg-demo-pre' });
				if (violation) {
					pre.setText(
						[
							`[${violation.severity.toUpperCase()}] ${violation.kind} detected in ${violation.tier} zone`,
							`Path:     ${violation.path}`,
							`Rule:     ${violation.matchedFolder ?? 'vault default'}`,
							`Delta:    ${violation.bytesDelta >= 0 ? '+' : ''}${violation.bytesDelta} chars`,
							`Snapshot: ${violation.hasSnapshot ? 'Captured before write (1-click Roll back ready)' : 'None'}`,
						].join('\n'),
					);
				}
			},
		},
		{
			id: 'agent-profiles',
			title: 'Per-agent ignore profile templates',
			summary: 'Generate tailored ignore files for Claude Code, Cursor, Codex, and Windsurf (.codeiumignore) with credential guards.',
			render: (el) => {
				const specs = buildIgnoreFiles(SAMPLE_RULES, {
					proActive: true,
					defaultTier: 'read-only',
					enabledProfiles: ['claude-code', 'cursor', 'codex', 'windsurf'],
					includeProfileDefaults: true,
					customIgnorePatterns: ['Secrets/*.key'],
					configDir,
				});
				const windsurf = specs.find((s) => s.profileId === 'windsurf') ?? specs[0];
				const merged = windsurf
					? mergeManagedBlock('# Existing team rule\n*.bak\n', windsurf.lines, {
						headerComment: windsurf.headerComment,
					})
					: { content: '' };
				const pre = el.createEl('pre', { cls: 'asg-demo-pre' });
				pre.setText(
					[
						`Generated targets: ${specs.map((s) => s.fileName).join(', ')}`,
						'--- Sample .codeiumignore ---',
						merged.content.trimEnd(),
					].join('\n'),
				);
			},
		},
		{
			id: 'compliance-report',
			title: 'Compliance report export (MD / JSON)',
			summary: 'Export a deterministic Markdown or JSON audit report of all folder zones, ignore targets, and recorded violations.',
			render: (el) => {
				const specs = buildIgnoreFiles(SAMPLE_RULES, {
					proActive: true,
					defaultTier: 'read-only',
					enabledProfiles: ['claude-code', 'cursor', 'codex', 'windsurf'],
					includeProfileDefaults: true,
					configDir,
				});
				const sampleViolation = detectPolicyViolation({
					path: 'Reference/architecture.md',
					kind: 'modify',
					rules: SAMPLE_RULES,
					defaultTier: 'read-only',
					isInternalEdit: false,
					isRollback: false,
					timestampIso: '2026-11-27T09:15:00Z',
					previousContent: '# Architecture\n',
					newContent: '# Architecture\nUnexpected edit\n',
				});
				const md = formatComplianceReportMarkdown({
					generatedAtIso: '2026-11-27T09:20:00Z',
					defaultTier: 'read-only',
					rules: SAMPLE_RULES,
					ignoreFiles: specs,
					violations: sampleViolation ? [sampleViolation] : [],
					snapshotCount: 14,
				});
				const pre = el.createEl('pre', { cls: 'asg-demo-pre' });
				pre.setText(md.trimEnd());
			},
		},
	];
}

export class WhatProModal extends Modal {
	private activeId = 'watcher-rollback';
	private readonly onCloseCallback?: () => void;

	constructor(app: App, onCloseCallback?: () => void) {
		super(app);
		this.onCloseCallback = onCloseCallback;
	}

	onOpen(): void {
		this.setTitle('What pro adds');
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('asg-what-pro-modal');

		contentEl.createEl('p', {
			cls: 'asg-muted',
			text: `${PRO_UI.proSummary} ${PRO_UI.priceText}`,
		});

		const demos = createDemoItems(this.app.vault.configDir);
		const tabsEl = contentEl.createDiv({ cls: 'asg-demo-tabs' });
		const bodyEl = contentEl.createDiv({ cls: 'asg-demo-body' });

		const renderActive = (): void => {
			tabsEl.empty();
			bodyEl.empty();
			for (const demo of demos) {
				const btn = tabsEl.createEl('button', {
					cls: demo.id === this.activeId ? 'asg-demo-tab is-active' : 'asg-demo-tab',
					text: demo.title,
				});
				btn.type = 'button';
				btn.addEventListener('click', () => {
					this.activeId = demo.id;
					renderActive();
				});
			}
			const current = demos.find((d) => d.id === this.activeId) ?? demos[0];
			if (current) {
				bodyEl.createEl('p', { text: current.summary });
				current.render(bodyEl);
			}
		};

		renderActive();

		const footer = new Setting(contentEl)
			.setName(isPro() ? 'Pro is active' : 'Unlock pro')
			.setDesc(
				isPro()
					? 'All Pro features are unlocked on this device.'
					: 'Sponsor on GitHub via NoteMods, then sign in from plugin settings.',
			);

		if (!isPro()) {
			footer.addButton((btn) =>
				btn
					.setButtonText('Get pro')
					.setCta()
					.onClick(() => {
						window.open(proGoUrl('modal'));
					}),
			);
		}
		footer.addButton((btn) =>
			btn.setButtonText('Close').onClick(() => {
				this.close();
			}),
		);
	}

	onClose(): void {
		this.contentEl.empty();
		this.onCloseCallback?.();
	}
}
