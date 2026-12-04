// Pro through GitHub Sponsors. product.yaml pro: holds the same values; fx check compares them.
import { Notice } from 'obsidian';
import type { SponsorsConfig, SponsorsManager } from './license/index';

export const SPONSORS: SponsorsConfig = {
	clientId: 'Ov23lic5UPGPZqhBlBGg',
	sponsorLogin: 'theluckystrike',
	minMonthlyUsd: 9,
	oneTimeUsd: 29,
	oneTimeMonths: 0,
	scope: 'read:user',
};

export const PRO_UI = {
	proSummary:
		'Pro adds a live external-write watcher and audit log for protected folders, automatic pre-write local content snapshots with one-click rollback, Markdown and JSON compliance report exports, and per-agent ignore profile templates for Claude Code, Cursor, Codex, and Windsurf.',
	priceText: 'Sponsor $9 a month, or $29 once. When you have paid $29 in total, Pro stays on.',
};

export function proGoUrl(source: 'settings' | 'modal' | 'notice'): string {
	return `https://notemods.com/pro/go?p=agent-sandbox-guard&s=${source}`;
}

type Listener = () => void;

let manager: SponsorsManager | null = null;
let unbind: (() => void) | null = null;
let openWhatProHandler: (() => void) | null = null;
const listeners = new Set<Listener>();

/** True when Pro features are on. From the cached GitHub Sponsors answer; never sends a request. */
export function isPro(): boolean {
	return manager?.isPro() ?? false;
}

/** Calls cb each time the Pro state may have changed. Returns a function that removes the listener. */
export function onProChange(cb: Listener): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

/** Connects the facade to the plugin's GitHub Sponsors manager. */
export function bindPro(pro: SponsorsManager, openWhatPro?: () => void): void {
	unbind?.();
	manager = pro;
	openWhatProHandler = openWhatPro ?? null;
	unbind = pro.onChange(() => {
		for (const cb of [...listeners]) cb();
	});
}

/** Disconnects the manager and removes all listeners (plugin unload). */
export function resetPro(): void {
	unbind?.();
	unbind = null;
	manager = null;
	openWhatProHandler = null;
	listeners.clear();
}

let lastProNoticeAt = 0;

/** Shows a non-intrusive Pro notice (throttled to prevent spam) with a link to the interactive What pro adds modal. */
export function showProNotice(featureLabel: string): void {
	const now = Date.now();
	if (now - lastProNoticeAt < 3000) return;
	lastProNoticeAt = now;
	const frag = createFragment((f) => {
		f.appendText(`${featureLabel} is a Pro feature. `);
		const link = f.createEl('a', { text: 'See what pro adds', href: '#' });
		link.addEventListener('click', (evt) => {
			evt.preventDefault();
			openWhatProHandler?.();
		});
	});
	new Notice(frag, 6000);
}
