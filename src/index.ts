import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { DiffinatorOverlay, type DiffinatorResult } from "./diffinator-overlay";
import { buildFeedbackMarkdown, parseFileDiffs } from "./diff-utils";

export default function diffinator(pi: ExtensionAPI) {
	pi.registerCommand("diffinator", {
		description: "Review and annotate the working-tree diff. Usage: /diffinator [base-ref]",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui" || !ctx.hasUI) {
				ctx.ui.notify("/diffinator requires the interactive terminal UI", "error");
				return;
			}
			const base = args.trim() || "HEAD";
			// Option-like or whitespace-bearing arguments would reach git as
			// options (`/diffinator -z` → NUL-terminated output, `--output=`
			// → file writes). Refs cannot contain whitespace or start with `-`.
			if (base.startsWith("-") || /\s/.test(base)) {
				ctx.ui.notify(`Invalid base ref "${base}" — expected a git ref (e.g. main, HEAD~1)`, "error");
				return;
			}
			// The extension API exposes `exec` (not the git helpers): run `git diff`
			// directly. A failed `git diff <base>` (e.g. no commits yet) falls back
			// to plain `git diff`; nonzero exit is a returned `code`, not a throw.
			const run = async (gitArgs: string[]): Promise<string> => {
				const result = await pi.exec("git", gitArgs, { cwd: ctx.cwd });
				if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${gitArgs.join(" ")} exited ${result.code}`);
				return result.stdout;
			};
			let raw: string;
			try {
				raw = await run(["diff", base]);
			} catch (err) {
				// Only the no-commits-yet case (`git diff HEAD` failing) falls back
				// to plain `git diff`; any other bad base would silently review a
				// different change set than the one requested.
				if (base !== "HEAD") {
					ctx.ui.notify(`Could not compute diff: ${String(err)}`, "error");
					return;
				}
				try {
					raw = await run(["diff"]);
				} catch (fallbackErr) {
					ctx.ui.notify(`Could not compute diff: ${String(fallbackErr)}`, "error");
					return;
				}
			}
			const files = parseFileDiffs(raw).filter(f => f.isBinary || f.content.trim().length > 0);
			if (files.length === 0) {
				ctx.ui.notify("No changes to review", "info");
				return;
			}
			const result = await ctx.ui.custom<DiffinatorResult>(
				(_tui, _theme, _keybindings, done) => new DiffinatorOverlay(files, done),
				{
					overlay: true,
					overlayOptions: {
						anchor: "bottom-center",
						width: "100%",
						maxHeight: "100%",
						margin: 0,
						fullscreen: true,
						mouseTracking: false,
					},
				},
			);
			if (result?.action === "refine") {
				const feedback = buildFeedbackMarkdown(result.annotations, files);
				if (feedback) pi.sendUserMessage(feedback, { deliverAs: "followUp" });
			}
		},
	});
}
