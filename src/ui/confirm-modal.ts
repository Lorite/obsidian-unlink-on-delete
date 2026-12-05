import { App, ButtonComponent, Modal, Platform, TFile, setIcon, setTooltip } from "obsidian";
import type { CachedMetadata } from "obsidian";
import type {
	CleanupDecision,
	FileAction,
	FileActions,
	ReferencingNote,
	RepointChoices,
} from "../types";
import { UnlinkOnDeleteSettings } from "../settings";
import { suggestReplacements } from "../core/suggest";
import { NotePickerModal } from "./note-picker";

/** How many notes to list before collapsing the rest into a summary line. */
const MAX_LISTED = 40;

interface Toggle {
	action: FileAction;
	label: string;
	tooltip: string;
	/** Lucide icon name. Absent for the arrow, which is plain text. */
	icon?: string;
}

const TOGGLES: Toggle[] = [
	{ action: "keep", label: "Leave this link as is", tooltip: "Leave this link as is", icon: "link-2" },
	{
		action: "unlink",
		label: "Unlink",
		tooltip: "Each link becomes plain text, keeping what it displayed.",
		icon: "link-2-off",
	},
	{
		action: "strike",
		label: "Strike through",
		tooltip: "Each link becomes struck-through text with today's date.",
		icon: "strikethrough",
	},
	{ action: "repoint", label: "Repoint to…", tooltip: "Point the links at another note instead." },
];

/**
 * Decide what happens to the links of each deleted file.
 *
 * Every deleted file gets one row with a single choice: leave its links alone,
 * unlink them, strike them through, or point them at another note.
 */
export class ConfirmCleanupModal extends Modal {
	private resolve: ((decision: CleanupDecision) => void) | null = null;
	private confirmed = false;
	private repoints: RepointChoices = new Map();
	private actions: FileActions = new Map();

	constructor(
		app: App,
		private deleted: TFile[],
		private notes: ReferencingNote[],
		private settings: UnlinkOnDeleteSettings,
		private caches: Map<string, CachedMetadata | null>,
		/** True when the file is still on disk and this dialog decides its fate. */
		private pendingDelete = false,
	) {
		super(app);
		for (const file of deleted) this.actions.set(file.path, settings.mode);
	}

	openAndAwait(): Promise<CleanupDecision> {
		return new Promise((resolve) => {
			this.resolve = resolve;
			this.open();
		});
	}

	onOpen(): void {
		const only = this.deleted.length === 1 ? this.deleted[0] : undefined;
		this.setTitle(
			only ? `"${only.basename}" was deleted` : `${this.deleted.length} files were deleted`,
		);
		this.render();
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();

		const total = this.notes.reduce((sum, note) => sum + note.references.length, 0);
		const where = `${countLabel(total, "link", "links")} in ${countLabel(
			this.notes.length,
			"note",
			"notes",
		)}`;
		contentEl.createEl("p", {
			text: this.pendingDelete ? `${where} point at it:` : `${where} now point nowhere:`,
		});

		const list = contentEl.createEl("ul", { cls: "unlink-on-delete-list" });
		for (const note of this.notes.slice(0, MAX_LISTED)) {
			const item = list.createEl("li");
			const link = item.createEl("a", {
				cls: "unlink-on-delete-path unlink-on-delete-open",
				text: note.file.path,
				attr: { href: "#" },
			});
			setTooltip(link, "Open in a new window");
			link.addEventListener("click", (event) => {
				event.preventDefault();
				this.openNote(note.file);
			});
			item.createSpan({
				cls: "unlink-on-delete-count",
				text: ` (${note.references.length})`,
			});
		}
		if (this.notes.length > MAX_LISTED) {
			list.createEl("li", { text: `and ${this.notes.length - MAX_LISTED} more…` });
		}

		const rows = contentEl.createDiv({ cls: "unlink-on-delete-rows" });
		for (const file of this.deleted) this.renderRow(rows, file);

		const buttons = contentEl.createDiv({
			cls: "modal-button-container unlink-on-delete-buttons",
		});
		const apply = new ButtonComponent(buttons).setButtonText("Apply").setCta().onClick(() => {
			this.confirmed = true;
			this.close();
		});
		setTooltip(apply.buttonEl, "Edits your notes and cannot be undone with Ctrl+Z.");
		const leave = new ButtonComponent(buttons)
			.setButtonText("Don't modify these links")
			.onClick(() => this.close());
		setTooltip(leave.buttonEl, "The file is deleted and the links stay as they are.");
	}

	private renderRow(parent: HTMLElement, file: TFile): void {
		const current = this.actions.get(file.path);
		const row = parent.createDiv({ cls: "unlink-on-delete-row" });
		row.createDiv({ cls: "unlink-on-delete-name", text: `[[${file.basename}]]` });

		const group = row.createDiv({ cls: "unlink-on-delete-toggles" });
		group.setAttribute("role", "group");
		group.setAttribute("aria-label", `What to do with links to ${file.basename}`);
		const toggles = this.settings.offerRepoint
			? TOGGLES
			: TOGGLES.filter((toggle) => toggle.action !== "repoint");

		for (const toggle of toggles) {
			const active = toggle.action === current;
			const button = group.createEl("button", {
				cls: `unlink-on-delete-toggle${active ? " is-active" : ""}`,
				attr: { type: "button", "aria-pressed": String(active), "aria-label": toggle.label },
			});
			if (toggle.icon) addIcon(button, toggle.icon);
			else button.createSpan({ cls: "unlink-on-delete-arrow", text: "→" });
			setTooltip(
				button,
				active && toggle.action === "repoint"
					? "Click again to choose a different note."
					: toggle.tooltip,
			);
			button.addEventListener("click", () => this.choose(file, toggle.action));
		}

		const target = this.repoints.get(file.path);
		if (current === "repoint" && target) {
			const link = row.createSpan({
				cls: "unlink-on-delete-target",
				text: `[[${target.basename}]]`,
			});
			setTooltip(link, target.path);
		}
	}

	private choose(file: TFile, action: FileAction): void {
		const current = this.actions.get(file.path);
		if (action === "repoint") {
			// Clicking the arrow again picks a different note.
			const suggestions = suggestReplacements(
				this.app,
				file,
				this.caches.get(file.path) ?? null,
			);
			new NotePickerModal(this.app, file.basename, suggestions, (picked) => {
				this.repoints.set(file.path, picked);
				this.actions.set(file.path, "repoint");
				this.render();
			}).open();
			return;
		}
		if (current === action) return;
		this.actions.set(file.path, action);
		this.render();
	}

	/**
	 * The modal's backdrop hides the main workspace, so a tab opened there would
	 * be invisible until the dialog closes. A popout window stays visible beside
	 * it. Mobile has no windows, so it gets a tab.
	 */
	private openNote(file: TFile): void {
		const leaf = this.app.workspace.getLeaf(Platform.isDesktopApp ? "window" : "tab");
		void leaf.openFile(file);
	}

	onClose(): void {
		this.contentEl.empty();
		// Closing without Apply leaves every link alone.
		const repoints: RepointChoices = new Map();
		if (this.confirmed) {
			for (const [path, file] of this.repoints) {
				if (this.actions.get(path) === "repoint") repoints.set(path, file);
			}
		}
		this.resolve?.({ confirmed: this.confirmed, actions: this.actions, repoints });
		this.resolve = null;
	}
}

/** Lucide shapes for icons that older Obsidian builds do not bundle. */
const FALLBACK_ICONS: Record<string, string[]> = {
	"link-2-off": [
		"M9 17H7A5 5 0 0 1 7 7",
		"M15 7h2a5 5 0 0 1 4 8",
		"M8 12h4",
		"M2 2l20 20",
	],
};

function addIcon(button: HTMLElement, icon: string): void {
	setIcon(button, icon);
	const paths = FALLBACK_ICONS[icon];
	if (button.querySelector("svg") || !paths) return;
	const svg = button.createSvg("svg", {
		cls: "svg-icon",
		attr: {
			viewBox: "0 0 24 24",
			fill: "none",
			stroke: "currentColor",
			"stroke-width": "2",
			"stroke-linecap": "round",
			"stroke-linejoin": "round",
		},
	});
	for (const d of paths) svg.createSvg("path", { attr: { d } });
}

function countLabel(count: number, singular: string, plural: string): string {
	return `${count} ${count === 1 ? singular : plural}`;
}
