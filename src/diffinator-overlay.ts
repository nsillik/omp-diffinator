/**
 * Fullscreen master/detail diff-review overlay for /diffinator.
 *
 * Left pane (when shown): changed-file tree with ± counts. Right pane: the
 * selected file's diff rendered through the harness's `renderDiff` (code-frame
 * format with intra-line word diffs and syntax-highlighted context). The
 * current diff line is highlighted; arrows/vim keys move it; `a` annotates the
 * current line (or the whole file from the tree/header rows); Esc/Close exits
 * the review; Refine sends the annotations to the agent as a follow-up user
 * message.
 *
 * Mirrors the harness's own plan-review overlay (`plan-review-overlay.ts`):
 * same chrome, focus regions, Tab/Shift+Tab cycling, inline `Input` annotation
 * footer, and sidebar windowing. The TUI calls `requestRender()` after every
 * `handleInput`, so no manual re-render is needed.
 */
import {
	type Component,
	Ellipsis,
	Input,
	matchesKey,
	replaceTabs,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	getKeybindings,
} from "@oh-my-pi/pi-tui";
import { renderDiff, theme } from "@oh-my-pi/pi-coding-agent";
import { convertUnifiedToCodeFrame, type ConvertedDiff, type DiffFileLike, type DiffRowInfo, type RefineAnnotation } from "./diff-utils";

/** Title shown in the overlay's top border. */
const OVERLAY_TITLE = "Diffinator";
/** Minimum body rows kept visible even on short terminals. */
const MIN_BODY_ROWS = 3;
/** Sidebar gates: enough files, a wide terminal, and a usable body column. */
const SIDEBAR_MIN_FILES = 2;
const SIDEBAR_MIN_TOTAL_WIDTH = 64;
const SIDEBAR_MIN_BODY_WIDTH = 40;

export type DiffinatorResult = { action: "close" } | { action: "refine"; annotations: RefineAnnotation[] };

type Focus = "tree" | "body" | "actions";

interface BodyState {
	visualToLogical: number[];
	logicalStart: number[];
	logicalEnd: number[];
	lastRow: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Local chrome helpers (overlay-box.ts is not exported from the host package).
// ─────────────────────────────────────────────────────────────────────────────

function padding(n: number): string {
	if (n <= 0) return "";
	return " ".repeat(n);
}

/** Pad or truncate a (possibly ANSI-styled) string to exactly `width` columns. */
function fit(text: string, width: number): string {
	if (width <= 0) return "";
	const w = visibleWidth(text);
	if (w === width) return text;
	if (w < width) return text + padding(width - w);
	const cut = truncateToWidth(text, width);
	const cw = visibleWidth(cut);
	return cw < width ? cut + padding(width - cw) : cut;
}

function paint(s: string): string {
	return theme.fg("border", s);
}

function topBorder(width: number, title: string): string {
	const box = theme.boxRound;
	const inner = Math.max(0, width - 2);
	if (!title) return paint(box.topLeft + box.horizontal.repeat(inner) + box.topRight);
	const shown = truncateToWidth(` ${title} `, Math.max(0, inner - 2));
	const fillWidth = Math.max(0, inner - 1 - visibleWidth(shown));
	return (
		paint(box.topLeft + box.horizontal) +
		theme.bold(theme.fg("accent", shown)) +
		paint(box.horizontal.repeat(fillWidth) + box.topRight)
	);
}

function topBorderSplit(width: number, title: string, sidebarWidth: number): string {
	const box = theme.boxRound;
	const dividerCol = sidebarWidth + 3;
	const leftLen = Math.max(0, dividerCol - 1);
	const rightLen = Math.max(0, width - 2 - dividerCol);
	let left: string;
	if (!title) {
		left = paint(box.topLeft + box.horizontal.repeat(leftLen));
	} else {
		const shown = truncateToWidth(` ${title} `, Math.max(0, leftLen - 1));
		const fillWidth = Math.max(0, leftLen - 1 - visibleWidth(shown));
		left =
			paint(box.topLeft + box.horizontal) +
			theme.bold(theme.fg("accent", shown)) +
			paint(box.horizontal.repeat(fillWidth));
	}
	return left + paint(box.teeDown + box.horizontal.repeat(rightLen) + box.topRight);
}

function divider(width: number): string {
	const box = theme.boxRound;
	return paint(box.teeRight + box.horizontal.repeat(Math.max(0, width - 2)) + box.teeLeft);
}

function dividerSplit(width: number, sidebarWidth: number): string {
	const box = theme.boxRound;
	const dividerCol = sidebarWidth + 3;
	const leftLen = Math.max(0, dividerCol - 1);
	const rightLen = Math.max(0, width - 2 - dividerCol);
	return paint(
		box.teeRight + box.horizontal.repeat(leftLen) + box.teeUp + box.horizontal.repeat(rightLen) + box.teeLeft,
	);
}

function bottomBorder(width: number): string {
	const box = theme.boxRound;
	return paint(box.bottomLeft + box.horizontal.repeat(Math.max(0, width - 2)) + box.bottomRight);
}

function row(content: string, width: number): string {
	const box = theme.boxRound;
	return `${paint(box.vertical)} ${fit(content, Math.max(0, width - 4))} ${paint(box.vertical)}`;
}

function splitBodyWidth(width: number, sidebarWidth: number): number {
	return Math.max(0, width - sidebarWidth - 7);
}

function splitRow(sidebar: string, body: string, width: number, sidebarWidth: number): string {
	const box = theme.boxRound;
	const bodyWidth = splitBodyWidth(width, sidebarWidth);
	const bar = paint(box.vertical);
	return `${bar} ${fit(sidebar, sidebarWidth)} ${bar} ${fit(body, bodyWidth)} ${bar}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Overlay
// ─────────────────────────────────────────────────────────────────────────────

export class DiffinatorOverlay implements Component {
	readonly #files: DiffFileLike[];
	readonly #done: (result: DiffinatorResult) => void;

	#fileIndex = 0;
	#cursorRow = 0;
	#scrollOffset = 0;
	#focus: Focus = "body";
	#sidebarShown = false;
	#regionRows = MIN_BODY_ROWS;
	#selectedAction = 0;

	#annotating = false;
	#input: Input;
	#annotationTarget: { fileIndex: number; row: number | null } | undefined;
	/** Per fileIndex (insertion order), the annotations collected so far. */
	#annotations = new Map<number, RefineAnnotation[]>();
	#convertedCache = new Map<number, ConvertedDiff>();
	/** Rendered diff lines per `${fileIndex}:${bodyContentWidth}`. */
	#renderedCache = new Map<string, string[]>();

	#bodyState: BodyState = { visualToLogical: [], logicalStart: [], logicalEnd: [], lastRow: 0 };

	constructor(files: DiffFileLike[], done: (result: DiffinatorResult) => void) {
		this.#files = files;
		this.#done = done;
		this.#input = new Input();
		this.#input.setUseTerminalCursor(false);
		this.#input.onSubmit = value => this.#commitAnnotation(value);
		this.#input.onEscape = () => this.#exitAnnotate();
	}

	invalidate(): void {
		this.#convertedCache.clear();
		this.#renderedCache.clear();
	}

	// ── Input ─────────────────────────────────────────────────────────────────

	handleInput(data: string): void {
		if (this.#annotating) {
			this.#input.handleInput(data);
			return;
		}
		if (getKeybindings().matches(data, "tui.select.cancel")) {
			this.#done({ action: "close" });
			return;
		}
		if (matchesKey(data, "tab") || data === "\t") {
			this.#cycleRegion(1);
			return;
		}
		if (matchesKey(data, "shift+tab") || data === "\x1b[Z") {
			this.#cycleRegion(-1);
			return;
		}
		switch (this.#focus) {
			case "tree":
				this.#handleTree(data);
				return;
			case "body":
				this.#handleBody(data);
				return;
			case "actions":
				this.#handleActions(data);
				return;
		}
	}

	#cycleRegion(direction: number): void {
		const regions: Focus[] = this.#sidebarShown ? ["tree", "body", "actions"] : ["body", "actions"];
		const current = regions.indexOf(this.#focus);
		const base = current < 0 ? regions.length - 1 : current;
		this.#focus = regions[(base + direction + regions.length) % regions.length]!;
	}

	#handleTree(data: string): void {
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			this.#moveFile(-1);
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			this.#moveFile(1);
			return;
		}
		if (matchesKey(data, "left") || matchesKey(data, "h")) {
			return;
		}
		if (
			matchesKey(data, "right") ||
			matchesKey(data, "l") ||
			matchesKey(data, "enter") ||
			matchesKey(data, "return") ||
			data === "\n"
		) {
			this.#focus = "body";
			return;
		}
		if (data === "a") {
			this.#startAnnotate(null);
			return;
		}
	}

	#moveFile(delta: number): void {
		const next = Math.max(0, Math.min(this.#files.length - 1, this.#fileIndex + delta));
		if (next === this.#fileIndex) return;
		this.#fileIndex = next;
		this.#cursorRow = 0;
		this.#scrollOffset = 0;
	}

	#handleBody(data: string): void {
		if (data === "a") {
			this.#startBodyAnnotate();
			return;
		}
		if (matchesKey(data, "left") || matchesKey(data, "h")) {
			if (this.#sidebarShown) this.#focus = "tree";
			return;
		}
		if (
			matchesKey(data, "right") ||
			matchesKey(data, "l") ||
			matchesKey(data, "enter") ||
			matchesKey(data, "return") ||
			data === "\n"
		) {
			this.#focus = "actions";
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			if (this.#cursorRow > 0) this.#cursorRow -= 1;
			else if (this.#sidebarShown) this.#focus = "tree";
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			const last = this.#lastRow();
			if (this.#cursorRow < last) {
				this.#cursorRow += 1;
			} else if (this.#fileIndex < this.#files.length - 1) {
				this.#fileIndex += 1;
				this.#cursorRow = 0;
				this.#scrollOffset = 0;
			} else {
				this.#focus = "actions";
			}
			return;
		}
		if (data === "g") {
			this.#cursorRow = 0;
			return;
		}
		if (data === "G") {
			this.#cursorRow = this.#lastRow();
			return;
		}
		// Paging/fast keys only move within the current file (no auto-advance).
		if (
			matchesKey(data, "pageUp") ||
			matchesKey(data, "pageDown") ||
			matchesKey(data, "home") ||
			matchesKey(data, "end") ||
			matchesKey(data, "shift+up") ||
			matchesKey(data, "shift+down")
		) {
			const last = this.#lastRow();
			if (matchesKey(data, "home")) {
				this.#cursorRow = 0;
			} else if (matchesKey(data, "end")) {
				this.#cursorRow = last;
			} else if (matchesKey(data, "pageUp")) {
				this.#cursorRow = Math.max(0, this.#cursorRow - Math.max(1, this.#regionRows - 1));
			} else if (matchesKey(data, "pageDown")) {
				this.#cursorRow = Math.min(last, this.#cursorRow + Math.max(1, this.#regionRows - 1));
			} else if (matchesKey(data, "shift+up")) {
				this.#cursorRow = Math.max(0, this.#cursorRow - 5);
			} else if (matchesKey(data, "shift+down")) {
				this.#cursorRow = Math.min(last, this.#cursorRow + 5);
			}
		}
	}

	#handleActions(data: string): void {
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			this.#moveAction(-1);
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			this.#moveAction(1);
			return;
		}
		if (matchesKey(data, "left") || matchesKey(data, "h")) {
			this.#focus = "body";
			return;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return") || data === "\n") {
			this.#confirmAction();
		}
	}

	#moveAction(delta: number): void {
		const disabled = (i: number) => i === 1 && this.#annotationCount() === 0;
		let index = this.#selectedAction;
		while (true) {
			const next = Math.max(0, Math.min(1, index + delta));
			if (next === index) return;
			index = next;
			if (!disabled(index)) {
				this.#selectedAction = index;
				return;
			}
		}
	}

	#confirmAction(): void {
		if (this.#selectedAction === 1) {
			if (this.#annotationCount() === 0) return;
			const annotations: RefineAnnotation[] = [];
			for (const list of this.#annotations.values()) annotations.push(...list);
			this.#done({ action: "refine", annotations });
			return;
		}
		this.#done({ action: "close" });
	}

	// ── Annotation ────────────────────────────────────────────────────────────

	#startBodyAnnotate(): void {
		const file = this.#files[this.#fileIndex]!;
		if (file.isBinary) {
			this.#startAnnotate(null);
			return;
		}
		const rows = this.#convertedFor(this.#fileIndex).rows;
		if (rows.length === 0) return;
		const row = rows[Math.min(this.#cursorRow, rows.length - 1)]!;
		if (row.kind === "header" || row.kind === "hunk" || row.kind === "noNewline") this.#startAnnotate(null);
		else this.#startAnnotate(this.#cursorRow);
	}

	/** `row` null = file-level annotation (tree `a`, or a header/hunk row). */
	#startAnnotate(row: number | null): void {
		this.#annotationTarget = { fileIndex: this.#fileIndex, row };
		this.#annotating = true;
		this.#input.setValue("");
	}

	#commitAnnotation(value: string): void {
		this.#annotating = false;
		const note = value.trim();
		const target = this.#annotationTarget;
		this.#annotationTarget = undefined;
		if (note && target) {
			const file = this.#files[target.fileIndex]!;
			let ref: RefineAnnotation;
			if (target.row === null) {
				ref = { fileIndex: target.fileIndex, row: 0, note, text: file.filename };
			} else {
				const info: DiffRowInfo | undefined = this.#convertedFor(target.fileIndex).rows[target.row];
				ref = {
					fileIndex: target.fileIndex,
					row: target.row,
					note,
					oldNum: info?.oldNum,
					newNum: info?.newNum,
					text: info?.text ?? "",
				};
			}
			const list = this.#annotations.get(target.fileIndex);
			if (list) list.push(ref);
			else this.#annotations.set(target.fileIndex, [ref]);
		}
		this.#input.setValue("");
	}

	#exitAnnotate(): void {
		this.#annotating = false;
		this.#annotationTarget = undefined;
		this.#input.setValue("");
	}

	// ── Derived state ─────────────────────────────────────────────────────────

	#convertedFor(fileIndex: number): ConvertedDiff {
		let converted = this.#convertedCache.get(fileIndex);
		if (!converted) {
			converted = convertUnifiedToCodeFrame(this.#files[fileIndex]!.content);
			this.#convertedCache.set(fileIndex, converted);
		}
		return converted;
	}

	#lastRow(): number {
		const file = this.#files[this.#fileIndex]!;
		if (file.isBinary) return 0;
		return this.#convertedFor(this.#fileIndex).rows.length - 1;
	}

	#annotationCount(): number {
		let count = 0;
		for (const list of this.#annotations.values()) count += list.length;
		return count;
	}

	// ── Rendering ─────────────────────────────────────────────────────────────

	render(width: number): readonly string[] {
		const termHeight = process.stdout.rows || 40;
		const sidebarShown = this.#sidebarVisible(width);
		this.#sidebarShown = sidebarShown;
		const sidebarWidth = sidebarShown ? this.#sidebarWidthFor(width) : 0;
		const innerWidth = Math.max(1, width - 4);
		const bodyContentWidth = sidebarShown ? splitBodyWidth(width, sidebarWidth) : innerWidth;

		const footerLines = this.#renderFooterLines(innerWidth);
		const optionLines = this.#renderOptionLines();
		// Chrome: top border, divider, 2 action rows, divider, footer, bottom border.
		const chrome = 6 + footerLines.length;
		const regionRows = Math.max(MIN_BODY_ROWS, termHeight - chrome);
		this.#regionRows = regionRows;

		const bodyLines = this.#buildBody(bodyContentWidth, regionRows);
		const sidebarLines = sidebarShown ? this.#renderSidebarLines(regionRows, sidebarWidth) : [];

		const out: string[] = [];
		if (sidebarShown) {
			out.push(topBorderSplit(width, OVERLAY_TITLE, sidebarWidth));
			for (let i = 0; i < regionRows; i++) {
				out.push(splitRow(sidebarLines[i] ?? "", bodyLines[i] ?? "", width, sidebarWidth));
			}
			out.push(dividerSplit(width, sidebarWidth));
		} else {
			out.push(topBorder(width, OVERLAY_TITLE));
			for (const line of bodyLines) out.push(row(line, width));
			out.push(divider(width));
		}
		for (const line of optionLines) out.push(row(line, width));
		out.push(divider(width));
		for (const line of footerLines) out.push(row(line, width));
		out.push(bottomBorder(width));
		return out;
	}

	#sidebarWidthFor(width: number): number {
		return Math.max(18, Math.min(30, Math.round(width * 0.24)));
	}

	#sidebarVisible(width: number): boolean {
		if (this.#files.length < SIDEBAR_MIN_FILES) return false;
		if (width < SIDEBAR_MIN_TOTAL_WIDTH) return false;
		return splitBodyWidth(width, this.#sidebarWidthFor(width)) >= SIDEBAR_MIN_BODY_WIDTH;
	}

	/**
	 * Build the current file's visual rows: render the diff, splice annotation
	 * callouts after their anchor rows, wrap to the body width, window around the
	 * cursor, and highlight the cursor's visual span. Updates `#bodyState`.
	 */
	#buildBody(bodyContentWidth: number, regionRows: number): string[] {
		const file = this.#files[this.#fileIndex]!;
		const annotations = this.#annotations.get(this.#fileIndex) ?? [];

		let rendered: string[];
		if (file.isBinary) {
			rendered = [theme.fg("dim", "Binary file")];
		} else {
			// renderDiff (syntax highlighting + intra-line word diffs) is the
			// expensive step; it only depends on the file and the body width,
			// so cache its output across renders/keystrokes.
			const cacheKey = `${this.#fileIndex}:${bodyContentWidth}`;
			rendered = this.#renderedCache.get(cacheKey);
			if (!rendered) {
				const converted = this.#convertedFor(this.#fileIndex);
				const diffRows = renderDiff(converted.codeFrame, { filePath: file.filename }).split("\n");
				// Host-format drift fallback: emit the converter's rows as plain
				// styled code-frame lines instead of relying on renderDiff.
				rendered =
					diffRows.length === converted.rows.length
						? diffRows
						: converted.rows.map(r => this.#plainRow(r));
				this.#renderedCache.set(cacheKey, rendered);
			}
		}

		const visualRows: string[] = [];
		const visualToLogical: number[] = [];
		const logicalStart: number[] = [];
		const logicalEnd: number[] = [];
		for (let logical = 0; logical < rendered.length; logical++) {
			logicalStart[logical] = visualRows.length;
			for (const wrapped of wrapTextWithAnsi(rendered[logical]!, bodyContentWidth)) {
				visualToLogical.push(logical);
				visualRows.push(wrapped);
			}
			logicalEnd[logical] = visualRows.length - 1;
			for (const annotation of annotations) {
				if (annotation.row !== logical) continue;
				const callout =
					theme.fg("warning", "▎ ") +
					theme.fg("dim", "note: ") +
					theme.fg("accent", truncateToWidth(replaceTabs(annotation.note), bodyContentWidth - 8, Ellipsis.Unicode));
				for (const wrapped of wrapTextWithAnsi(callout, bodyContentWidth)) {
					visualToLogical.push(logical);
					visualRows.push(wrapped);
				}
			}
		}
		const lastRow = Math.max(0, rendered.length - 1);
		this.#bodyState = { visualToLogical, logicalStart, logicalEnd, lastRow };

		if (this.#cursorRow > lastRow) this.#cursorRow = lastRow;

		// Keep the cursor's visual span inside the viewport.
		const cursorStart = logicalStart[this.#cursorRow] ?? 0;
		const cursorEnd = logicalEnd[this.#cursorRow] ?? 0;
		if (cursorStart < this.#scrollOffset) this.#scrollOffset = cursorStart;
		// `>=`: a cursor whose last visual line lands exactly at the viewport
		// bottom would otherwise render one row past the window and vanish.
		if (cursorEnd >= this.#scrollOffset + regionRows) this.#scrollOffset = Math.max(0, cursorEnd - regionRows + 1);
		const maxOffset = Math.max(0, visualRows.length - regionRows);
		if (this.#scrollOffset > maxOffset) this.#scrollOffset = maxOffset;

		const out: string[] = [];
		for (let v = this.#scrollOffset; v < this.#scrollOffset + regionRows; v++) {
			const visualRow = visualRows[v];
			if (visualRow === undefined) {
				out.push("");
				continue;
			}
			out.push(visualToLogical[v] === this.#cursorRow ? theme.bg("selectedBg", visualRow) : visualRow);
		}
		return out;
	}

	/** Fallback row rendering when renderDiff output drifts from the converter. */
	#plainRow(row: DiffRowInfo): string {
		const color =
			row.kind === "remove" ? "toolDiffRemoved" : row.kind === "add" ? "toolDiffAdded" : "toolDiffContext";
		if (row.kind === "remove") return theme.fg(color, `-${row.oldNum}|${row.text}`);
		if (row.kind === "add") return theme.fg(color, `+${row.newNum}|${row.text}`);
		if (row.kind === "context") return theme.fg(color, ` ${row.newNum}|${row.text}`);
		return theme.fg(color, row.text);
	}

	#renderSidebarLines(regionRows: number, sidebarWidth: number): string[] {
		const lines: string[] = [];
		const slots = Math.max(0, regionRows);
		const total = this.#files.length;
		let start = 0;
		if (total > slots) {
			start = Math.max(0, Math.min(this.#fileIndex - Math.floor(slots / 2), total - slots));
		}
		for (let r = 0; r < slots; r++) {
			const p = start + r;
			lines.push(p < total ? this.#renderTreeEntry(p, sidebarWidth) : "");
		}
		return lines;
	}

	#renderTreeEntry(p: number, width: number): string {
		const file = this.#files[p]!;
		const selected = p === this.#fileIndex && this.#focus === "tree";
		const glow = p === this.#fileIndex && this.#focus !== "tree";
		const ann = (this.#annotations.get(p)?.length ?? 0) > 0 ? " ✎" : "";
		const stat: string[] = [];
		if (!file.isBinary) {
			if (file.additions > 0) stat.push(theme.fg("toolDiffAdded", `+${file.additions}`));
			if (file.deletions > 0) stat.push(theme.fg("toolDiffRemoved", `-${file.deletions}`));
		}
		const statText = stat.length > 0 ? ` ${stat.join(" ")}` : "";
		const avail = Math.max(0, width - 1 - visibleWidth(statText) - visibleWidth(ann));
		const title = truncateToWidth(file.filename, avail, Ellipsis.Unicode);
		const body = title + statText + ann;
		const gutter = selected ? "›" : glow ? "▎" : " ";
		const line = gutter + body;
		if (selected) return theme.bg("selectedBg", theme.bold(fit(line, width)));
		if (glow) return theme.fg("accent", line);
		return theme.fg("muted", line);
	}

	#renderOptionLines(): string[] {
		const active = this.#focus === "actions";
		const hasAnnotations = this.#annotationCount() > 0;
		return ["Close", "Refine"].map((label, i) => {
			const selected = i === this.#selectedAction;
			const isDisabled = i === 1 && !hasAnnotations;
			const cursor = selected ? theme.fg(active ? "accent" : "dim", `${theme.nav.cursor} `) : "  ";
			const text = isDisabled
				? theme.fg("dim", label)
				: selected && active
					? theme.bold(theme.fg("accent", label))
					: theme.fg("text", label);
			return cursor + text;
		});
	}

	#buildHelp(): string {
		const sep = " · ";
		const parts: string[] = [];
		switch (this.#focus) {
			case "tree":
				parts.push("↑↓ file", "⏎ open", "a annotate");
				break;
			case "body":
				parts.push("↑↓ line", "⇧ faster", "pgup/pgdn", "g/G ends", "a annotate");
				break;
			case "actions":
				parts.push("↑↓ select", "⏎ confirm");
				break;
		}
		parts.push("tab regions", "esc close");
		return parts.join(sep);
	}

	#renderFooterLines(innerWidth: number): string[] {
		if (this.#annotating) {
			const caption = truncateToWidth(
				`${theme.fg("dim", "Annotate")} ${theme.fg("accent", this.#targetLocation())}`,
				innerWidth,
				Ellipsis.Unicode,
			);
			return [caption, this.#input.render(innerWidth)[0] ?? "", theme.fg("dim", "enter save · esc cancel")];
		}
		return [theme.fg("dim", this.#buildHelp())];
	}

	#targetLocation(): string {
		const target = this.#annotationTarget;
		const file = target ? this.#files[target.fileIndex] : undefined;
		if (!target || !file) return "";
		if (target.row === null) return `‹${file.filename}›`;
		const info: DiffRowInfo | undefined = this.#convertedFor(target.fileIndex).rows[target.row];
		const num = info?.newNum ?? info?.oldNum;
		return num !== undefined ? `‹${file.filename}› · line ${num}` : `‹${file.filename}›`;
	}
}
