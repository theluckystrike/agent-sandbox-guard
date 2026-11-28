import { browser, expect } from '@wdio/globals';
import { lastNotice, pluginId, reloadPlugin } from './load';

describe(`${pluginId} smoke test`, function () {
	it('is enabled and reloads with no console errors', async function () {
		const state = await reloadPlugin(pluginId);
		expect(state).toEqual({ enabled: true, reloaded: true, errors: [] });
	});

	it('opens the Sandbox policy modal and generates managed .claudeignore, .cursorignore, and .aiignore files', async function () {
		await browser.executeObsidianCommand(`${pluginId}:open-sandbox-policy`);
		await browser.waitUntil(
			async () => browser.execute(() => document.querySelector('.asg-policy-modal') !== null),
			{ timeout: 10000, timeoutMsg: 'Sandbox policy modal did not open' },
		);

		const modalInfo = await browser.execute(() => {
			const modal = document.querySelector('.asg-policy-modal');
			const rows = modal?.querySelectorAll('.asg-folder-row') ?? [];
			const text = modal?.textContent ?? '';
			return {
				rowCount: rows.length,
				hasPrivate: text.includes('Private/'),
				hasAgentScratch: text.includes('Agent-Scratch/'),
			};
		});

		expect(modalInfo.rowCount).toBeGreaterThanOrEqual(2);
		expect(modalInfo.hasPrivate).toBe(true);
		expect(modalInfo.hasAgentScratch).toBe(true);

		await browser.executeObsidian(({ app }) => {
			const p = (app as unknown as { plugins: { plugins: Record<string, { closeActiveModal?: () => void }> } }).plugins
				.plugins['agent-sandbox-guard'];
			p?.closeActiveModal?.();
		});
		await browser.waitUntil(
			async () => browser.execute(() => document.querySelector('.asg-policy-modal') === null),
			{ timeout: 5000, timeoutMsg: 'Sandbox policy modal did not close' },
		);

		await browser.executeObsidianCommand(`${pluginId}:sync-ignore-files`);
		await browser.waitUntil(
			async () => {
				const notice = await lastNotice();
				return notice.includes('.claudeignore') || notice.includes('up to date');
			},
			{ timeout: 5000 },
		);

		const ignoreContents = await browser.executeObsidian(async ({ app }) => {
			const adapter = app.vault.adapter;
			const claude = (await adapter.exists('.claudeignore')) ? await adapter.read('.claudeignore') : '';
			const cursor = (await adapter.exists('.cursorignore')) ? await adapter.read('.cursorignore') : '';
			const ai = (await adapter.exists('.aiignore')) ? await adapter.read('.aiignore') : '';
			return { claude, cursor, ai };
		});

		expect(ignoreContents.claude).toContain('# BEGIN agent-sandbox-guard');
		expect(ignoreContents.claude).toContain('Private/**');
		expect(ignoreContents.cursor).toContain('Private/**');
		expect(ignoreContents.ai).toContain('Private/**');
	});

	it('opens the real Settings tab with no console errors and opens the interactive What pro adds modal', async function () {
		const result = await browser.executeObsidian(async ({ app }, id) => {
			const errs: string[] = [];
			const original = console.error;
			console.error = (...args: unknown[]) => {
				errs.push(args.map(String).join(' '));
				original(...args);
			};
			const setting = (app as unknown as { setting: { open(): void; openTabById(tabId: string): void; close(): void } }).setting;
			(app.vault as unknown as { setConfig(k: string, v: unknown): void }).setConfig('settingsPopoutWindow', false);
			try {
				setting.open();
				setting.openTabById(id);
				await new Promise((r) => setTimeout(r, 500));
				const names = [...document.querySelectorAll('.modal-container .setting-item-name')].map((e) => e.textContent ?? '');
				return {
					errs,
					hasDefaultPolicy: names.includes('Default vault access policy'),
					hasWatcherSetting: names.includes('Watch external writes in protected folders'),
					hasWhatPro: names.includes('What pro adds'),
				};
			} finally {
				setting.close();
				console.error = original;
			}
		}, pluginId);

		expect(result).toEqual({
			errs: [],
			hasDefaultPolicy: true,
			hasWatcherSetting: true,
			hasWhatPro: true,
		});

		await browser.executeObsidianCommand(`${pluginId}:open-what-pro`);
		await browser.waitUntil(
			async () => browser.execute(() => document.querySelector('.asg-what-pro-modal') !== null),
			{ timeout: 10000, timeoutMsg: 'What pro adds modal did not open' },
		);
		await browser.executeObsidian(({ app }) => {
			const p = (app as unknown as { plugins: { plugins: Record<string, { closeActiveModal?: () => void }> } }).plugins
				.plugins['agent-sandbox-guard'];
			p?.closeActiveModal?.();
		});
	});
});
