import { describe, expect, test } from "bun:test";
import {
	buildFeedbackMarkdown,
	convertUnifiedToCodeFrame,
	parseFileDiffs,
	type DiffFileLike,
} from "../src/diff-utils";

// ── Fixture 1: hand-written 2-hunk diff with >999 line numbers and a
//    `\ No newline at end of file` marker. Shape matches `git diff HEAD`.
const FIXTURE = [
	"diff --git a/big.txt b/big.txt",
	"index abc123..def456 100644",
	"--- a/big.txt",
	"+++ b/big.txt",
	"@@ -1001,3 +1005,5 @@",
	" ctx1001",
	"-old1002",
	"+new1002 changed",
	" ctx1003",
	"@@ -2000,1 +2010,1 @@",
	"-old2000",
	"+new2010",
	"\\ No newline at end of file",
].join("\n");

const EXPECTED_CODEFRAME = [
	"diff --git a/big.txt b/big.txt",
	"index abc123..def456 100644",
	"--- a/big.txt",
	"+++ b/big.txt",
	"@@ -1001,3 +1005,5 @@",
	" 1005|ctx1001",
	"-1002|old1002",
	"+1006|new1002 changed",
	" 1007|ctx1003",
	"@@ -2000,1 +2010,1 @@",
	"-2000|old2000",
	"+2010|new2010",
	"\\ No newline at end of file",
];

const EXPECTED_ROWS = [
	{ kind: "header", text: "diff --git a/big.txt b/big.txt" },
	{ kind: "header", text: "index abc123..def456 100644" },
	{ kind: "header", text: "--- a/big.txt" },
	{ kind: "header", text: "+++ b/big.txt" },
	{ kind: "hunk", text: "@@ -1001,3 +1005,5 @@" },
	{ kind: "context", oldNum: 1001, newNum: 1005, text: "ctx1001" },
	{ kind: "remove", oldNum: 1002, text: "old1002" },
	{ kind: "add", newNum: 1006, text: "new1002 changed" },
	{ kind: "context", oldNum: 1003, newNum: 1007, text: "ctx1003" },
	{ kind: "hunk", text: "@@ -2000,1 +2010,1 @@" },
	{ kind: "remove", oldNum: 2000, text: "old2000" },
	{ kind: "add", newNum: 2010, text: "new2010" },
	{ kind: "noNewline", text: "\\ No newline at end of file" },
];

// ── Fixture 2: real `git diff HEAD` output captured from a scratch repo
//    (staged alpha.txt edit + unstaged beta.txt trailing-newline removal).
const REAL_DIFF = [
	"diff --git a/alpha.txt b/alpha.txt",
	"index b3c5a95..94cea4e 100644",
	"--- a/alpha.txt",
	"+++ b/alpha.txt",
	"@@ -1,5 +1,10 @@",
	" line1",
	"-line2",
	"+line2 changed",
	" line3",
	" line4",
	" line5",
	"+line6",
	"+line7",
	"+line8",
	"+line9",
	"+line10",
	"diff --git a/beta.txt b/beta.txt",
	"index e84fa9b..eeed123 100644",
	"--- a/beta.txt",
	"+++ b/beta.txt",
	"@@ -1 +1 @@",
	"-tail",
	"+tail",
	"\\ No newline at end of file",
].join("\n");

const FILES: DiffFileLike[] = [
	{ filename: "alpha.txt", content: REAL_DIFF, additions: 6, deletions: 1, isBinary: false },
	{ filename: "beta.txt", content: REAL_DIFF, additions: 1, deletions: 1, isBinary: false },
];

describe("convertUnifiedToCodeFrame", () => {
	test(">999 line numbers, 2 hunks, no-newline marker (fixture 1)", () => {
		const converted = convertUnifiedToCodeFrame(FIXTURE);
		const codeFrameLines = converted.codeFrame.split("\n");
		expect(codeFrameLines).toEqual(EXPECTED_CODEFRAME);
		expect(converted.rows).toEqual(EXPECTED_ROWS);
	});

	test("real git diff HEAD: 24 rows, line-number metadata", () => {
		const real = convertUnifiedToCodeFrame(REAL_DIFF);
		expect(real.rows.length).toBe(24);
		expect(real.codeFrame.split("\n").length).toBe(24);
		expect(real.rows[5]).toMatchObject({ kind: "context", oldNum: 1, newNum: 1 });
		expect(real.rows[6]).toMatchObject({ kind: "remove", oldNum: 2 });
		expect(real.rows[7]).toMatchObject({ kind: "add", newNum: 2 });
		expect(real.rows[12]).toMatchObject({ kind: "add", newNum: 7 });
		expect(real.rows[15]).toMatchObject({ kind: "add", newNum: 10 });
		expect(real.rows[18]).toMatchObject({ kind: "header" }); // `--- a/beta.txt`
		expect(real.rows[18].oldNum).toBeUndefined();
		expect(real.rows[18].newNum).toBeUndefined();
		expect(real.rows[20]).toMatchObject({ kind: "hunk" });
		expect(real.rows[23]).toMatchObject({ kind: "noNewline" });
	});

	test("new file: `-0,0` hunk header and new line numbers 1..N", () => {
		const diff = [
			"diff --git a/new.txt b/new.txt",
			"new file mode 100644",
			"index 0000000..abc1234",
			"--- /dev/null",
			"+++ b/new.txt",
			"@@ -0,0 +1,3 @@",
			"+one",
			"+two",
			"+three",
		].join("\n");
		const converted = convertUnifiedToCodeFrame(diff);
		expect(converted.rows.map(r => r.kind)).toEqual([
			"header", "header", "header", "header", "header", "hunk", "add", "add", "add",
		]);
		expect(converted.rows[6]).toMatchObject({ kind: "add", newNum: 1, text: "one" });
		expect(converted.rows[8]).toMatchObject({ kind: "add", newNum: 3, text: "three" });
	});

	test("rename headers stay rows and carry no line numbers", () => {
		const diff = [
			"diff --git a/old-name.txt b/new-name.txt",
			"similarity index 100%",
			"rename from old-name.txt",
			"rename to new-name.txt",
		].join("\n");
		const converted = convertUnifiedToCodeFrame(diff);
		expect(converted.rows.map(r => r.kind)).toEqual(["header", "header", "header", "header"]);
		expect(converted.rows[0]!.text).toBe("diff --git a/old-name.txt b/new-name.txt");
	});

	test("trailing newline at end of diff does not emit a phantom row", () => {
		const diff = ["diff --git a/c.txt b/c.txt", "index a..b 100644", "--- a/c.txt", "+++ b/c.txt", "@@ -1 +1 @@", "-a", "+b", ""].join("\n");
		const converted = convertUnifiedToCodeFrame(diff);
		expect(converted.rows.length).toBe(7);
		expect(converted.rows[6]).toMatchObject({ kind: "add", newNum: 1, text: "b" });
		expect(converted.codeFrame.endsWith("+1|b")).toBe(true);
	});

	// ── Failing (pre-fix): content lines starting with `-- ` / `++ ` render as
	//    `--- …` / `+++ …` diff lines and were misclassified as file headers,
	//    breaking row kinds and line numbers.
	test("removed/added content starting with '-- '/ '++ ' is not a file header", () => {
		const diff = [
			"diff --git a/d.txt b/d.txt",
			"index a..b 100644",
			"--- a/d.txt",
			"+++ b/d.txt",
			"@@ -1,2 +1,2 @@",
			"--- todo",
			"+++ todo",
		].join("\n");
		const converted = convertUnifiedToCodeFrame(diff);
		expect(converted.rows[5]).toMatchObject({ kind: "remove", oldNum: 1, text: "-- todo" });
		expect(converted.rows[6]).toMatchObject({ kind: "add", newNum: 1, text: "++ todo" });
	});
});

describe("parseFileDiffs", () => {
	test("splits real diff into two files with correct stats", () => {
		const parsed = parseFileDiffs(REAL_DIFF);
		expect(parsed.length).toBe(2);
		expect(parsed[0]).toMatchObject({ filename: "alpha.txt", additions: 6, deletions: 1, isBinary: false });
		expect(parsed[1]).toMatchObject({ filename: "beta.txt", additions: 1, deletions: 1, isBinary: false });
		expect(parsed[1]!.content.includes("\\ No newline at end of file")).toBe(true);
	});

	test("binary file detected with zero stats", () => {
		const binaryDiff = [
			"diff --git a/img.png b/img.png",
			"index abc123..def456 100644",
			"Binary files a/img.png and b/img.png differ",
		].join("\n");
		const parsed = parseFileDiffs(binaryDiff);
		expect(parsed.length).toBe(1);
		expect(parsed[0]).toMatchObject({ isBinary: true, additions: 0, deletions: 0 });
	});

	test("empty and non-diff input produce no files", () => {
		expect(parseFileDiffs("")).toEqual([]);
		expect(parseFileDiffs("no diff header here\n")).toEqual([]);
	});

	// ── Failing (pre-fix): git quotes paths with spaces/non-ASCII (quotePath
	//    is on by default); the unquoted regex dropped the whole file.
	test("quoted paths (spaces in filename) are parsed, not dropped", () => {
		const diff = [
			'diff --git "a/my file.txt" "b/my file.txt"',
			"index a..b 100644",
			"--- a/my file.txt",
			"+++ b/my file.txt",
			"@@ -1 +1 @@",
			"-old",
			"+new",
		].join("\n");
		const parsed = parseFileDiffs(diff);
		expect(parsed.length).toBe(1);
		expect(parsed[0]!.filename).toBe("my file.txt");
		expect(parsed[0]!.additions).toBe(1);
		expect(parsed[0]!.deletions).toBe(1);
		expect(parsed[0]!.content.startsWith('diff --git "a/my file.txt" "b/my file.txt"')).toBe(true);
	});

	// ── Failing (pre-fix): removing content `--danger` renders the diff line
	//    `---danger` and adding `++newmark` renders `+++newmark`; both were
	//    skipped by the blanket `+++`/`---` check, undercounting the stats.
	test("added/removed content starting with ++/-- is counted in stats", () => {
		const diff = [
			"diff --git a/e.txt b/e.txt",
			"index a..b 100644",
			"--- a/e.txt",
			"+++ b/e.txt",
			"@@ -1,4 +1,4 @@",
			"-plain",
			"---danger",
			"+normal",
			"+++newmark",
		].join("\n");
		const parsed = parseFileDiffs(diff);
		expect(parsed[0]!.additions).toBe(2);
		expect(parsed[0]!.deletions).toBe(2);
	});

	test("rename keeps the new (b/) filename", () => {
		const diff = [
			"diff --git a/old-name.txt b/new-name.txt",
			"similarity index 100%",
			"rename from old-name.txt",
			"rename to new-name.txt",
		].join("\n");
		const parsed = parseFileDiffs(diff);
		expect(parsed.length).toBe(1);
		expect(parsed[0]!.filename).toBe("new-name.txt");
	});
});

describe("buildFeedbackMarkdown", () => {
	test("empty annotations produce empty output", () => {
		expect(buildFeedbackMarkdown([], FILES)).toBe("");
	});

	test("groups annotations by file, skips files without annotations", () => {
		const feedback = buildFeedbackMarkdown(
			[
				{ fileIndex: 0, row: 7, note: "Fix the typo", oldNum: 2, text: "line2 changed" },
				{ fileIndex: 1, row: 0, note: "Check trailing newline", text: "beta.txt" },
			],
			FILES,
		);
		expect(feedback).toContain("## alpha.txt");
		expect(feedback).toContain("## beta.txt");
		expect(feedback).toContain("- Line 2 (old 2): `line2 changed`");
		expect(feedback).toContain("  Note: Fix the typo");
		expect(feedback).toContain("- Note: Check trailing newline");
		expect(feedback.startsWith("The user reviewed the working-tree diff with /diffinator and left annotations.")).toBe(true);
	});

	test("no section for a file without annotations", () => {
		const partial = buildFeedbackMarkdown(
			[{ fileIndex: 0, row: 12, note: "Drop this", newNum: 10, text: "line10" }],
			FILES,
		);
		expect(partial).toContain("## alpha.txt");
		expect(partial).not.toContain("## beta.txt");
		expect(partial).toContain("- Line 10: `line10`");
	});

	test("multiline note is fenced, escalating the fence when it contains ```", () => {
		const note = "fix like this:\n```ts\nx = 1\n```";
		const feedback = buildFeedbackMarkdown(
			[{ fileIndex: 0, row: 7, note, oldNum: 2, text: "line2 changed" }],
			FILES,
		);
		expect(feedback).toContain("````md\n");
		expect(feedback).toContain("```ts\nx = 1\n```");
		expect(feedback).toContain("````\n");
	});

	// ── Failing (pre-fix): a backtick inside the annotated line's text
	//    terminated the inline code span early, producing broken markdown.
	test("backticks in annotated text do not break the inline code span", () => {
		const feedback = buildFeedbackMarkdown(
			[{ fileIndex: 0, row: 7, note: "use stash", oldNum: 2, text: "use `git stash` now" }],
			FILES,
		);
		expect(feedback).toContain("- Line 2 (old 2): ``use `git stash` now``\n");
	});

	test("text containing double backticks escalates the inline code delimiter", () => {
		const feedback = buildFeedbackMarkdown(
			[{ fileIndex: 0, row: 7, note: "x", oldNum: 2, text: "a `` b" }],
			FILES,
		);
		expect(feedback).toContain("```a `` b```");
	});
});
