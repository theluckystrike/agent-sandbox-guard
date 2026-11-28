import { PluginSettingTab, Setting, type SettingDefinitionItem } from 'obsidian';
import { sponsorsSettingItems } from './license/github-obsidian';
import {
	isAgentProfileId,
	isZoneTier,
	normalizePolicyRules,
	type AgentProfileId,
	type FolderPolicyRule,
	type ZoneTier,
} from './policy';
import { isPro, PRO_UI, proGoUrl } from './pro';
import type AgentSandboxGuardPlugin from './main';

export interface AgentSandboxGuardSettings {
	defaultTier: ZoneTier;
	rules: FolderPolicyRule[];
	autoSyncIgnoreOnPolicyChange: boolean;
	// Pro settings
	watchExternalWrites: boolean;
	autoCaptureSnapshots: boolean;
	internalEditGraceSeconds: number;
	enabledProfiles: AgentProfileId[];
	includeProfileDefaults: boolean;
	customIgnorePatternsText: string;
	reportFolder: string;
}

export const DEFAULT_SETTINGS: AgentSandboxGuardSettings = {
	defaultTier: 'read-only',
	rules: [
		{ folder: 'Private', tier: 'private' },
		{ folder: 'Agent-Scratch', tier: 'agent-writable' },
	],
	autoSyncIgnoreOnPolicyChange: true,
	watchExternalWrites: true,
	autoCaptureSnapshots: true,
	internalEditGraceSeconds: 5,
	enabledProfiles: ['claude-code', 'cursor', 'codex'],
	includeProfileDefaults: true,
	customIgnorePatternsText: '',
	reportFolder: '',
};

/** Fills gaps and drops bad values from saved data, so old or hand-edited data.json never breaks the plugin. */
export function normalizeSettings(
	saved: Partial<AgentSandboxGuardSettings> | null | undefined,
): AgentSandboxGuardSettings {
	const s = saved ?? {};
	const defaultTier: ZoneTier = isZoneTier(s.defaultTier) ? s.defaultTier : DEFAULT_SETTINGS.defaultTier;
	const rules = Array.isArray(s.rules)
		? normalizePolicyRules(s.rules)
		: [...DEFAULT_SETTINGS.rules];

	const rawProfiles = Array.isArray(s.enabledProfiles)
		? s.enabledProfiles.filter((id): id is AgentProfileId => isAgentProfileId(id))
		: [...DEFAULT_SETTINGS.enabledProfiles];
	const enabledProfiles: AgentProfileId[] = rawProfiles.length > 0
		? [...new Set(rawProfiles)]
		: [...DEFAULT_SETTINGS.enabledProfiles];

	const rawGrace = typeof s.internalEditGraceSeconds === 'number' && Number.isFinite(s.internalEditGraceSeconds)
		? Math.round(s.internalEditGraceSeconds)
		: DEFAULT_SETTINGS.internalEditGraceSeconds;
	const internalEditGraceSeconds = Math.min(60, Math.max(1, rawGrace));

	return {
		defaultTier,
		rules,
		autoSyncIgnoreOnPolicyChange:
			typeof s.autoSyncIgnoreOnPolicyChange === 'boolean'
				? s.autoSyncIgnoreOnPolicyChange
				: DEFAULT_SETTINGS.autoSyncIgnoreOnPolicyChange,
		watchExternalWrites:
			typeof s.watchExternalWrites === 'boolean'
				? s.watchExternalWrites
				: DEFAULT_SETTINGS.watchExternalWrites,
		autoCaptureSnapshots:
			typeof s.autoCaptureSnapshots === 'boolean'
				? s.autoCaptureSnapshots
				: DEFAULT_SETTINGS.autoCaptureSnapshots,
		internalEditGraceSeconds,
		enabledProfiles,
		includeProfileDefaults:
			typeof s.includeProfileDefaults === 'boolean'
				? s.includeProfileDefaults
				: DEFAULT_SETTINGS.includeProfileDefaults,
		customIgnorePatternsText:
			typeof s.customIgnorePatternsText === 'string'
				? s.customIgnorePatternsText
				: DEFAULT_SETTINGS.customIgnorePatternsText,
		reportFolder: typeof s.reportFolder === 'string' ? s.reportFolder.trim() : DEFAULT_SETTINGS.reportFolder,
	};
}

export function parseCustomIgnorePatterns(text: string): string[] {
	return text
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.startsWith('#'));
}

export class AgentSandboxGuardSettingTab extends PluginSettingTab {
	declare plugin: AgentSandboxGuardPlugin;

	getSettingDefinitions(): SettingDefinitionItem[] {
		const p = this.plugin;
		return [
			{
				type: 'group',
				heading: 'Folder policies and ignore files (free)',
				items: [
					{
						name: 'Default vault access policy',
						desc: 'Fallback policy for folders without an explicit rule.',
						control: {
							type: 'dropdown',
							key: 'defaultTier',
							defaultValue: DEFAULT_SETTINGS.defaultTier,
							options: {
								private: 'Private',
								'read-only': 'Read-only',
								'agent-writable': 'Agent-writable',
							},
						},
					},
					{
						name: 'Auto-sync ignore files on policy change',
						desc: 'Update managed blocks in .claudeignore, .cursorignore, and .aiignore whenever you save folder policies.',
						control: {
							type: 'toggle',
							key: 'autoSyncIgnoreOnPolicyChange',
							defaultValue: DEFAULT_SETTINGS.autoSyncIgnoreOnPolicyChange,
						},
					},
					{
						name: 'Sandbox policy manager',
						render: (setting: Setting) => {
							setting
								.setName('Manage folder policies')
								.setDesc('Assign private, read-only, or agent-writable tiers to vault folders and regenerate ignore files.')
								.addButton((btn) =>
									btn
										.setButtonText('Open policy manager')
										.setCta()
										.onClick(() => {
											p.openPolicyModal();
										}),
								)
								.addButton((btn) =>
									btn
										.setButtonText('Sync ignore files now')
										.onClick(() => {
											void p.runSyncIgnoreFiles();
										}),
								);
						},
					},
				],
			},
			{
				type: 'group',
				heading: 'Watcher, rollback, and agent profiles (pro)',
				items: [
					{
						name: 'Watch external writes in protected folders',
						desc: 'Pro: detect unexpected modifications inside Private and Read-only folders and record them in the audit log.',
						control: {
							type: 'toggle',
							key: 'watchExternalWrites',
							defaultValue: DEFAULT_SETTINGS.watchExternalWrites,
						},
					},
					{
						name: 'Capture pre-write local snapshots',
						desc: 'Pro: cache protected note contents locally so unauthorized external writes can be rolled back in one click.',
						control: {
							type: 'toggle',
							key: 'autoCaptureSnapshots',
							defaultValue: DEFAULT_SETTINGS.autoCaptureSnapshots,
						},
					},
					{
						name: 'Include Windsurf (.codeiumignore) profile',
						desc: 'Pro: generate and sync .codeiumignore alongside Claude Code, Cursor, and Codex ignore files.',
						control: {
							type: 'toggle',
							key: 'enableWindsurfProfile',
							defaultValue: false,
						},
					},
					{
						name: 'Include per-agent default credential guards',
						desc: 'Pro: append agent-specific sensitive defaults such as .env and plugin data.json to managed ignore blocks.',
						control: {
							type: 'toggle',
							key: 'includeProfileDefaults',
							defaultValue: DEFAULT_SETTINGS.includeProfileDefaults,
						},
					},
					{
						name: 'Custom ignore patterns',
						desc: 'Pro: extra glob patterns (one per line) appended to managed ignore blocks.',
						control: {
							type: 'textarea',
							key: 'customIgnorePatternsText',
							defaultValue: '',
						},
					},
					{
						name: 'Compliance report folder',
						desc: 'Pro: vault folder for exported Markdown and JSON compliance reports (leave empty for vault root).',
						control: {
							type: 'text',
							key: 'reportFolder',
							defaultValue: '',
						},
					},
					{
						name: 'What pro adds',
						render: (setting: Setting) => {
							setting
								.setName('What pro adds')
								.setDesc('Preview external-write violation detection, one-click rollback, per-agent ignore profiles, and compliance reports.')
								.addButton((btn) =>
									btn
										.setButtonText('Open interactive demos')
										.onClick(() => {
											p.openWhatPro();
										}),
								)
								.addButton((btn) =>
									btn
										.setButtonText('Learn more')
										.onClick(() => {
											window.open(proGoUrl('settings'));
										}),
								);
						},
					},
				],
			},
			...(p.pro ? sponsorsSettingItems(p.pro, PRO_UI) : []),
		];
	}

	getControlValue(key: string): unknown {
		const s = this.plugin.settings;
		if (!isPro()) {
			if (
				key === 'watchExternalWrites'
				|| key === 'autoCaptureSnapshots'
				|| key === 'enableWindsurfProfile'
				|| key === 'includeProfileDefaults'
			) {
				return false;
			}
			if (key === 'customIgnorePatternsText' || key === 'reportFolder') {
				return '';
			}
		}
		if (key === 'enableWindsurfProfile') {
			return s.enabledProfiles.includes('windsurf');
		}
		return (s as unknown as Record<string, unknown>)[key];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		const applied = await this.plugin.updateSetting(key, value);
		if (!applied) {
			this.update();
		}
	}
}
