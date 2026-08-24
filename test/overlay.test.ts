import { describe, expect, test, mock } from "bun:test";
import { piCodingAgentStub, piTuiStub, renderDiffState } from "./host-stubs";

mock.module("@oh-my-pi/pi-tui", () => piTuiStub);
mock.module("@oh-my-pi/pi-coding-agent", () => piCodingAgentStub);

const { DiffinatorOverlay } = await import("../src/diffinator-overlay");
import type { DiffFileLike } from "../src/diff-utils";

/** 5 header rows + 60 added lines → 65 logical rows, well past any viewport. */
function makeBigFile(): DiffFileLike {
	const lines = [
		"diff --git a/f.txt b/f.txt",
		"index 0000000..1111111",
		"--- a/f.txt",
		"+++ b/f.txt",
		"@@ -0,0 +1,60 @@",
	];
	for (let i = 1; i <= 60; i++) lines.push(`+line${i}`);
	return { filename: "f.txt", content: lines.join("\n"), additions: 60, deletions: 0, isBinary: false };
}

describe("DiffinatorOverlay body navigation", () => {
	// ── Failing (pre-fix): scroll trigger used `>` instead of `>=`, so a
	//    cursor landing exactly one row past the viewport bottom stayed
	//    off-screen (no highlighted row) until the next keypress.
	test("cursor stays visible when it crosses the viewport bottom", () => {
		const overlay = new DiffinatorOverlay([makeBigFile()], () => {});
		// chrome = 6 + footer(1); regionRows = max(3, termHeight - 7).
		const regionRows = Math.max(3, (process.stdout.rows || 40) - 7);
		expect(regionRows).toBeGreaterThan(0);

		for (let i = 0; i < regionRows; i++) overlay.handleInput("j");
		const out = overlay.render(200);

		const highlighted = out.filter(line => line.includes("⟨sel:"));
		expect(highlighted.length).toBe(1);
		// The cursor rests on logical row `regionRows` (rows 0-4 are headers,
		// adds start at 5), which must be the visible, highlighted row — not
		// row 0 at the top of the viewport.
		const cursorContent = `+${regionRows - 4}|line${regionRows - 4}`;
		expect(highlighted[0]).toContain(cursorContent);
	});

	test("cursor visible at top of file after scrolling back up", () => {
		const overlay = new DiffinatorOverlay([makeBigFile()], () => {});
		overlay.render(200);
		overlay.handleInput("G"); // jump to last row
		overlay.render(200);
		overlay.handleInput("g"); // jump to first row
		const out = overlay.render(200);
		const highlighted = out.filter(line => line.includes("⟨sel:"));
		expect(highlighted.length).toBe(1);
		// Row 0 is the `diff --git` header — the cursor rests there after `g`.
		expect(highlighted[0]).toContain("diff --git a/f.txt b/f.txt");
	});

	// ── Failing (pre-fix): renderDiff re-ran on every render/keystroke even
	//    though its inputs (file, body width) had not changed.
	test("renderDiff output is memoized per (file, width)", () => {
		renderDiffState.calls = 0;
		const overlay = new DiffinatorOverlay([makeBigFile()], () => {});
		overlay.render(120);
		overlay.handleInput("j");
		overlay.render(120);
		expect(renderDiffState.calls).toBe(1);
	});

	test("renderDiff does not re-run when navigating within a file", () => {
		renderDiffState.calls = 0;
		const overlay = new DiffinatorOverlay([makeBigFile()], () => {});
		overlay.render(120);
		overlay.handleInput("j"); // move cursor down in file 1
		overlay.render(120);
		overlay.handleInput("\x1b[6~"); // pageDown → still file 1 (no auto-advance)
		overlay.render(120);
		expect(renderDiffState.calls).toBe(1);
	});

	test("renderDiff re-runs when switching files", () => {
		renderDiffState.calls = 0;
		const second = { ...makeBigFile(), filename: "g.txt" };
		const overlay = new DiffinatorOverlay([makeBigFile(), second], () => {});
		overlay.render(120); // wide enough for sidebar
		overlay.handleInput("\x1b[Z"); // shift+tab → tree region (tab goes to actions)
		overlay.handleInput("j"); // next file
		overlay.handleInput("\n"); // enter → back to body
		overlay.render(120);
		expect(renderDiffState.calls).toBe(2);
	});
	test("binary file skips renderDiff entirely", () => {
		renderDiffState.calls = 0;
		const binary: DiffFileLike = { filename: "img.png", content: "Binary files a/img.png and b/img.png differ", additions: 0, deletions: 0, isBinary: true };
		const overlay = new DiffinatorOverlay([binary], () => {});
		overlay.render(120);
		expect(renderDiffState.calls).toBe(0);
	});
});
