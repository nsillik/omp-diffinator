/**
 * Test-only stubs for the harness host packages (@oh-my-pi/pi-tui,
 * @oh-my-pi/pi-coding-agent). The packages are not installed in this repo;
 * bun:test `mock.module` swaps them in before the modules under test import
 * them. Behavior is minimal but faithful where the overlay relies on it:
 * - `theme.bg("selectedBg", …)` wraps its content so tests can detect the
 *   highlighted cursor row in rendered output.
 * - `renderDiff` is identity over the code frame (no syntax highlighting) and
 *   counts calls so memoization is observable.
 */

export const renderDiffState = { calls: 0 };

const KEYMAP: Record<string, string> = {
	up: "\x1b[A",
	down: "\x1b[B",
	left: "\x1b[D",
	right: "\x1b[C",
	tab: "\t",
	"shift+tab": "\x1b[Z",
	enter: "\r",
	return: "\r",
	home: "\x1b[H",
	end: "\x1b[F",
	pageUp: "\x1b[5~",
	pageDown: "\x1b[6~",
	"shift+up": "\x1b[1;2A",
	"shift+down": "\x1b[1;2B",
};

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function visibleWidthOf(s: string): number {
	return stripAnsi(s).length;
}

function wrapNaive(text: string, width: number): string[] {
	if (width <= 0) return [text];
	const clean = stripAnsi(text);
	if (clean.length <= width) return [text];
	const lines: string[] = [];
	for (let i = 0; i < clean.length; i += width) lines.push(clean.slice(i, i + width));
	return lines;
}

export const piTuiStub = {
	Ellipsis: { Unicode: "…" },
	Input: class InputStub {
		onSubmit: (value: string) => void = () => {};
		onEscape: () => void = () => {};
		setUseTerminalCursor(): void {}
		setValue(_value: string): void {}
		handleInput(_data: string): void {}
		render(): string[] {
			return [""];
		}
	},
	matchesKey: (data: string, key: string): boolean => data === KEYMAP[key] || data === key,
	replaceTabs: (s: string): string => s.replace(/\t/g, "  "),
	truncateToWidth: (s: string, width: number): string => {
		const clean = stripAnsi(s);
		if (clean.length <= width) return s;
		return clean.slice(0, Math.max(0, width - 1)) + "…";
	},
	visibleWidth: visibleWidthOf,
	wrapTextWithAnsi: wrapNaive,
	getKeybindings: () => ({ matches: (data: string): boolean => data === "\x1b" }),
};

export const themeStub = {
	fg: (_color: string, s: string): string => s,
	bold: (s: string): string => s,
	bg: (name: string, s: string): string => (name === "selectedBg" ? `⟨sel:${s}⟩` : s),
	boxRound: {
		topLeft: "┌",
		topRight: "┐",
		bottomLeft: "└",
		bottomRight: "┘",
		horizontal: "─",
		vertical: "│",
		teeRight: "├",
		teeLeft: "┤",
		teeDown: "┬",
		teeUp: "┴",
	},
	nav: { cursor: "▸" },
};

export const piCodingAgentStub = {
	renderDiff: (frame: string, _opts: unknown): string => {
		renderDiffState.calls += 1;
		return frame;
	},
	theme: themeStub,
};
