import { App, Notice, TFile } from "obsidian";
import type { FileActions, RepointChoices } from "../types";
import { UnlinkOnDeleteSettings } from "../settings";
import { findReferences } from "./scan";
import { rewriteReferences } from "./rewrite";
import { ConfirmCleanupModal } from "../ui/confirm-modal";
import { announce } from "../ui/notice";

/**
 * Delete a file after asking what to do with the links to it.
 *
 * Obsidian's own delete cannot be intercepted: `vault.on("delete")` fires after
 * the file is already gone, and there is no cancellable pre-delete hook. So this
 * owns the whole sequence instead: the dialog comes first, and the file is
 * deleted whichever way it is answered.
 *
 * Scanning first also means the file's own tags and links are still there to
 * rank replacement notes with, rather than a best-effort cache of them.
 */
export async function deleteWithCleanup(
	app: App,
	file: TFile,
	settings: UnlinkOnDeleteSettings,
	onSelfDelete: (path: string) => void,
): Promise<void> {
	const notes = settings.enabled ? findReferences(app, [file], settings) : [];
	let repoints: RepointChoices = new Map();
	let actions: FileActions = new Map();
	let rewrite = true;

	if (notes.length > 0) {
		const caches = new Map([[file.path, app.metadataCache.getFileCache(file)]]);
		const modal = new ConfirmCleanupModal(app, [file], notes, settings, caches, true);
		const decision = await modal.openAndAwait();
		// The file goes either way. Not confirmed means "leave the links as is".
		rewrite = decision.confirmed;
		repoints = decision.repoints;
		actions = decision.actions;
	}

	// Tell the vault listener to keep its hands off: this one is already handled.
	onSelfDelete(file.path);
	try {
		await app.fileManager.trashFile(file);
	} catch (error) {
		console.error(`Unlink on delete: could not delete ${file.path}`, error);
		new Notice(`Unlink on delete: could not delete ${file.path}`);
		return;
	}

	if (notes.length === 0) {
		new Notice(`Unlink on delete: deleted "${file.basename}", nothing linked to it.`);
		return;
	}

	if (!rewrite) {
		new Notice(`Unlink on delete: deleted "${file.basename}", links left as they are.`);
		return;
	}

	announce(await rewriteReferences(app, notes, settings, repoints, actions));
}
