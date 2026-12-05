import { Notice, Plugin, TAbstractFile, TFile, TFolder, debounce } from "obsidian";
import type { CachedMetadata } from "obsidian";
import type { FileActions, RepointChoices } from "./types";
import { DEFAULT_SETTINGS, UnlinkOnDeleteSettings } from "./settings";
import { findReferences } from "./core/scan";
import { rewriteReferences } from "./core/rewrite";
import { deleteWithCleanup } from "./core/delete-with-cleanup";
import { ConfirmCleanupModal } from "./ui/confirm-modal";
import { UnlinkOnDeleteSettingTab } from "./ui/settings-tab";
import { announce } from "./ui/notice";

/**
 * Deletions arrive one file at a time. Waiting a moment lets a multi-file delete
 * settle into a single pass, and gives the metadata cache time to catch up.
 */
const BATCH_DELAY_MS = 400;

export default class UnlinkOnDeletePlugin extends Plugin {
	settings: UnlinkOnDeleteSettings = DEFAULT_SETTINGS;

	private queue = new Map<string, TFile>();
	/** Last known metadata of deleted files, keyed by path. */
	private caches = new Map<string, CachedMetadata | null>();
	/** Files this plugin deleted itself, already handled before they went. */
	private handled = new Set<string>();
	private running = false;

	private flush = debounce(() => void this.processQueue(), BATCH_DELAY_MS, true);

	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new UnlinkOnDeleteSettingTab(this.app, this));
		this.registerDeleteCommand();

		// Registered inside onLayoutReady so the initial vault index does not look
		// like a burst of deletions on startup.
		this.app.workspace.onLayoutReady(() => {
			this.registerEvent(this.app.vault.on("delete", (file) => this.enqueue(file)));
			// A deleted note's own tags and links are gone by the time we scan, so
			// keep the best-effort cache Obsidian hands over. The batch delay means
			// this has landed before the queue is processed.
			this.registerEvent(
				this.app.metadataCache.on("deleted", (file, prevCache) => {
					this.caches.set(file.path, prevCache);
				}),
			);
		});
	}

	/**
	 * A delete this plugin owns end to end, so the file is still there to keep if
	 * the dialog is dismissed. Obsidian's own delete cannot be intercepted.
	 */
	private registerDeleteCommand(): void {
		this.addCommand({
			id: "delete-file-and-clean-up-links",
			name: "Delete current file and clean up links to it",
			checkCallback: (checking: boolean) => {
				const file = this.app.workspace.getActiveFile();
				if (!file) return false;
				if (!checking) void this.deleteWithCleanup(file);
				return true;
			},
		});

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFile)) return;
				menu.addItem((item) =>
					item
						.setTitle("Delete and clean up links")
						.setIcon("trash-2")
						.onClick(() => void this.deleteWithCleanup(file)),
				);
			}),
		);
	}

	private async deleteWithCleanup(file: TFile): Promise<void> {
		try {
			await deleteWithCleanup(this.app, file, this.settings, (path) => this.handled.add(path));
		} catch (error) {
			console.error("Unlink on delete: delete failed", error);
			new Notice("Unlink on delete: delete failed, see the developer console.");
		}
	}

	async loadSettings(): Promise<void> {
		const stored = (await this.loadData()) as Partial<UnlinkOnDeleteSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, stored ?? {});
		// The retired "offer both options" value now just means the plain-text default.
		if (this.settings.mode !== "strike") this.settings.mode = "unlink";
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	private enqueue(file: TAbstractFile): void {
		if (!this.settings.enabled) return;

		for (const deleted of collectFiles(file)) {
			// Already dealt with by the plugin's own delete command.
			if (this.handled.delete(deleted.path)) continue;
			this.queue.set(deleted.path, deleted);
		}
		if (this.queue.size > 0) this.flush();
	}

	private async processQueue(): Promise<void> {
		if (this.running) {
			// Another batch is mid-flight. Come back once it is done.
			this.flush();
			return;
		}
		const deleted = [...this.queue.values()];
		this.queue.clear();
		const caches = new Map(this.caches);
		this.caches.clear();
		if (deleted.length === 0) return;

		this.running = true;
		try {
			const notes = findReferences(this.app, deleted, this.settings);
			if (notes.length === 0) return;

			let repoints: RepointChoices = new Map();
			let actions: FileActions = new Map();
			if (this.settings.confirmBeforeRewriting) {
				const modal = new ConfirmCleanupModal(this.app, deleted, notes, this.settings, caches);
				const decision = await modal.openAndAwait();
				if (!decision.confirmed) return;
				repoints = decision.repoints;
				actions = decision.actions;
			}

			const result = await rewriteReferences(this.app, notes, this.settings, repoints, actions);
			announce(result);
		} catch (error) {
			console.error("Unlink on delete: cleanup failed", error);
			new Notice("Unlink on delete: cleanup failed, see the developer console.");
		} finally {
			this.running = false;
		}
	}
}

/** Expand a deleted folder into the files it contained. */
function collectFiles(file: TAbstractFile): TFile[] {
	if (file instanceof TFile) return [file];
	if (file instanceof TFolder) return file.children.flatMap(collectFiles);
	return [];
}
