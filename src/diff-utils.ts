/**
 * Pure diff helpers for the /diffinator overlay. No host imports: this module
 * is unit-smoke-testable under plain `bun`.
 *
 * The overlay renders with the harness's `renderDiff`, which consumes a
 * "code-frame" format: each row is `<marker><number>|<content>` where marker
 * is `-`, `+`, or a space (context). `convertUnifiedToCodeFrame` rewrites a
 * raw unified diff (`git diff` output) into that format while tracking, per
 * row, the old/new line numbers and the raw content — the metadata the overlay
 * needs for cursor annotation and Refine feedback.
 */

export interface DiffFileLike {
	filename: string;
	content: string;
	additions: number;
	deletions: number;
	isBinary: boolean;
}

export interface DiffRowInfo {
	kind: "header" | "hunk" | "context" | "add" | "remove" | "noNewline";
	oldNum?: number;
	newNum?: number;
	/** Content sans diff prefix, raw (header/hunk rows carry their full line). */
	text: string;
}

export interface ConvertedDiff {
	codeFrame: string;
	rows: DiffRowInfo[];
}

export interface RefineAnnotation {
	fileIndex: number;
	row: number;
	note: string;
	oldNum?: number;
	newNum?: number;
	text: string;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * True for the `--- a/…` / `+++ b/…` file-header lines git emits (including
 * quoted paths and `/dev/null`). Content lines may themselves start with
 * `-- ` / `++ `, which render as `--- …` / `+++ …`; those must not be
 * treated as headers.
 */
function isFilePathHeader(line: string): boolean {
	return /^[+-]{3} (?:"?[ab]\/|\/dev\/null)/.test(line);
}

/**
 * Split raw `git diff` output into per-file diffs, mirroring the host's
 * `parseFileDiffs` (utils/git diff.parseFiles): split on `diff --git ` line
 * starts, `filename` = the `b/` path, additions/deletions counted from `+`/`-`
 * prefixed hunk lines (skipping the `--- a/…` / `+++ b/…` file headers),
 * `isBinary` set when a `Binary files ` line is present.
 */
export function parseFileDiffs(raw: string): DiffFileLike[] {
	const files: DiffFileLike[] = [];
	const parts = raw.split(/^(?=diff --git )/m);
	for (const part of parts) {
		if (!part.trim()) continue;
		const lines = part.split("\n");
		const header = lines[0] ?? "";
		// git quotes paths containing spaces/non-ASCII (quotePath is on by
		// default): `diff --git "a/my file.txt" "b/my file.txt"`.
		const match = header.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/);
		if (!match) continue;
		let additions = 0;
		let deletions = 0;
		let isBinary = false;
		for (const line of lines) {
			if (line.startsWith("Binary files ")) isBinary = true;
			if (isFilePathHeader(line)) continue;
			if (line.startsWith("+")) additions += 1;
			else if (line.startsWith("-")) deletions += 1;
		}
		files.push({ filename: match[2]!, content: part, additions, deletions, isBinary });
	}
	return files;
}

function isHeaderLine(line: string): boolean {
	return (
		line.startsWith("diff --git ") ||
		line.startsWith("index ") ||
		line.startsWith("new file mode ") ||
		line.startsWith("deleted file mode ") ||
		line.startsWith("old mode ") ||
		line.startsWith("new mode ") ||
		line.startsWith("rename from ") ||
		line.startsWith("rename to ") ||
		line.startsWith("similarity index ") ||
		line.startsWith("dissimilarity index ") ||
		isFilePathHeader(line)
	);
}

/**
 * Convert a raw unified diff into the harness code-frame format plus per-row
 * line-number metadata. Line-for-line: every input line yields exactly one
 * codeFrame row and one DiffRowInfo, so rendered rows map 1:1 back to rows.
 */
export function convertUnifiedToCodeFrame(content: string): ConvertedDiff {
	const rawLines = content.split("\n");
	// `git diff` output ends with a newline after the last content line; a file
	// lacking a trailing newline instead ends with the `\ No newline…` marker
	// with no trailing newline. Drop the trailing empty element in both cases.
	while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();

	const codeFrame: string[] = [];
	const rows: DiffRowInfo[] = [];
	let oldNum = 0;
	let newNum = 0;

	for (const line of rawLines) {
		if (line.startsWith("@@")) {
			const match = line.match(HUNK_RE);
			if (match) {
				codeFrame.push(line);
				rows.push({ kind: "hunk", text: line });
				oldNum = Number.parseInt(match[1], 10) || 1;
				newNum = Number.parseInt(match[3], 10) || 1;
				continue;
			}
			// Malformed hunk header: emit raw (renders dim).
			codeFrame.push(line);
			rows.push({ kind: "header", text: line });
			continue;
		}
		if (isHeaderLine(line)) {
			codeFrame.push(line);
			rows.push({ kind: "header", text: line });
			continue;
		}
		if (line.startsWith("\\")) {
			// `\ No newline at end of file`
			codeFrame.push(line);
			rows.push({ kind: "noNewline", text: line });
			continue;
		}
		const marker = line[0];
		const text = line.slice(1);
		if (marker === "-") {
			codeFrame.push(`-${oldNum}|${text}`);
			rows.push({ kind: "remove", oldNum, text });
			oldNum += 1;
			continue;
		}
		if (marker === "+") {
			codeFrame.push(`+${newNum}|${text}`);
			rows.push({ kind: "add", newNum, text });
			newNum += 1;
			continue;
		}
		if (marker === " ") {
			codeFrame.push(` ${newNum}|${text}`);
			rows.push({ kind: "context", oldNum, newNum, text });
			oldNum += 1;
			newNum += 1;
			continue;
		}
		// Unknown line (e.g. `GIT binary patch` fragments): emit raw (renders dim).
		codeFrame.push(line);
		rows.push({ kind: "header", text: line });
	}

	return { codeFrame: codeFrame.join("\n"), rows };
}

function markdownFenceFor(text: string): string {
	let fence = "```";
	while (text.includes(fence)) fence += "`";
	return fence;
}

/** Wrap text in an inline-code span, lengthening the delimiter when the text
 * contains backticks so the span cannot terminate early. */
function inlineCodeFor(text: string): string {
	let fence = "`";
	while (text.includes(fence)) fence += "`";
	return `${fence}${text}${fence}`;
}

/**
 * Build the Refine user-message from collected annotations. Groups by
 * fileIndex (file order preserved); a file with no annotations gets no
 * section. Returns "" when there are no annotations.
 */
export function buildFeedbackMarkdown(annotations: RefineAnnotation[], files: DiffFileLike[]): string {
	if (annotations.length === 0) return "";
	const byFile: RefineAnnotation[][] = files.map(() => []);
	for (const annotation of annotations) {
		if (annotation.fileIndex >= 0 && annotation.fileIndex < byFile.length) {
			byFile[annotation.fileIndex]!.push(annotation);
		}
	}
	let out =
		"The user reviewed the working-tree diff with /diffinator and left annotations.\n" +
		"Address each one: answer questions and implement the requested changes.\n";
	for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
		const list = byFile[fileIndex];
		if (!list || list.length === 0) continue;
		const file = files[fileIndex]!;
		out += `\n## ${file.filename}\n`;
		for (const annotation of list) {
			const isFileHeader = annotation.oldNum === undefined && annotation.newNum === undefined;
			if (!isFileHeader) {
				const oldPart = annotation.oldNum !== undefined ? ` (old ${annotation.oldNum})` : "";
				const newPart = annotation.newNum !== undefined ? annotation.newNum : annotation.oldNum;
				out += `- Line ${newPart}${oldPart}: ${inlineCodeFor(annotation.text)}\n`;
				out += formatLineNote(annotation.note);
			} else {
				out += formatFileNote(annotation.note);
			}
		}
	}
	return out;
}

function formatLineNote(note: string): string {
	if (!note.includes("\n")) return `  Note: ${note}\n`;
	const fence = markdownFenceFor(note);
	return `${fence}md\n${note}\n${fence}\n`;
}

function formatFileNote(note: string): string {
	if (!note.includes("\n")) return `- Note: ${note}\n`;
	const fence = markdownFenceFor(note);
	return `- ${fence}md\n${note}\n${fence}\n`;
}
