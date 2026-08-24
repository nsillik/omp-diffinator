import { describe, expect, test, mock } from "bun:test";
import { piCodingAgentStub, piTuiStub } from "./host-stubs";

mock.module("@oh-my-pi/pi-tui", () => piTuiStub);
mock.module("@oh-my-pi/pi-coding-agent", () => piCodingAgentStub);

const { default: diffinator } = await import("../src/index.ts");

interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

function makeEnv(execImpl: (args: string[]) => Promise<ExecResult>) {
	const execCalls: string[][] = [];
	const notifyCalls: [string, string | undefined][] = [];
	const customCalls: unknown[] = [];
	const sentMessages: unknown[] = [];
	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;

	const pi = {
		exec: async (_cmd: string, args: string[], _opts: unknown): Promise<ExecResult> => {
			execCalls.push(args);
			return execImpl(args);
		},
		registerCommand: (_name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			handler = def.handler;
		},
		sendUserMessage: async (message: string): Promise<void> => {
			sentMessages.push(message);
		},
	};
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: "/tmp/work",
		ui: {
			notify: (message: string, severity?: string): void => {
				notifyCalls.push([message, severity]);
			},
			custom: async (): Promise<{ action: "close" } | { action: "refine"; annotations: unknown[] }> => {
				customCalls.push(1);
				return { action: "close" };
			},
		},
	};
	return {
		run: (args: string) => handler!(args, ctx),
		pi,
		execCalls,
		notifyCalls,
		customCalls,
		sentMessages,
		ctx,
	};
}

const SMALL_DIFF = [
	"diff --git a/alpha.txt b/alpha.txt",
	"index b3c5a95..94cea4e 100644",
	"--- a/alpha.txt",
	"+++ b/alpha.txt",
	"@@ -1,5 +1,6 @@",
	" line1",
	"-line2",
	"+line2 changed",
	" line3",
].join("\n");

describe("diffinator command handler", () => {
	test("happy path: runs `git diff HEAD` and launches the overlay", async () => {
		const env = makeEnv(async args => (args[1] === "HEAD" ? { code: 0, stdout: SMALL_DIFF, stderr: "" } : { code: 1, stdout: "", stderr: "" }));
		diffinator(env.pi);
		await env.run("HEAD");
		expect(env.execCalls).toEqual([["diff", "HEAD"]]);
		expect(env.customCalls.length).toBe(1);
		expect(env.notifyCalls).toEqual([]);
	});

	test("refine result is delivered as a follow-up message", async () => {
		const env = makeEnv(async () => ({ code: 0, stdout: SMALL_DIFF, stderr: "" }));
		env.ctx.ui.custom = async (): Promise<{ action: "refine"; annotations: unknown[] }> => ({
			action: "refine",
			annotations: [{ fileIndex: 0, row: 6, note: "typo", oldNum: 2, text: "line2 changed" }],
		});
		diffinator(env.pi);
		await env.run("HEAD");
		expect(env.sentMessages.length).toBe(1);
		expect(String(env.sentMessages[0])).toContain("## alpha.txt");
		expect(String(env.sentMessages[0])).toContain("typo");
	});

	test("empty diff notifies 'No changes to review'", async () => {
		const env = makeEnv(async () => ({ code: 0, stdout: "", stderr: "" }));
		diffinator(env.pi);
		await env.run("HEAD");
		expect(env.customCalls).toEqual([]);
		expect(env.notifyCalls).toEqual([["No changes to review", "info"]]);
	});

	test("non-TUI mode is rejected with an error notification", async () => {
		const env = makeEnv(async () => ({ code: 0, stdout: SMALL_DIFF, stderr: "" }));
		env.ctx.mode = "agent";
		diffinator(env.pi);
		await env.run("HEAD");
		expect(env.execCalls).toEqual([]);
		expect(env.notifyCalls.some(([, severity]) => severity === "error")).toBe(true);
	});

	// ── Failing (pre-fix): a bad base ref silently fell back to plain
	//    `git diff`, reviewing a different change set than requested.
	test("invalid base ref surfaces the git error instead of falling back", async () => {
		const env = makeEnv(async args =>
			args[1] === "mian" ? { code: 1, stdout: "", stderr: "fatal: ambiguous argument 'mian'" } : { code: 0, stdout: "", stderr: "" },
		);
		diffinator(env.pi);
		await env.run("mian");
		expect(env.execCalls).toEqual([["diff", "mian"]]);
		expect(env.notifyCalls.some(([, severity]) => severity === "error")).toBe(true);
		expect(env.notifyCalls.some(([message]) => message.includes("mian"))).toBe(true);
	});

	test("no-commits-yet HEAD still falls back to plain `git diff`", async () => {
		const env = makeEnv(async args => (args[1] === "HEAD" ? { code: 1, stdout: "", stderr: "fatal: bad revision 'HEAD'" } : { code: 0, stdout: SMALL_DIFF, stderr: "" }));
		diffinator(env.pi);
		await env.run("HEAD");
		expect(env.execCalls).toEqual([["diff", "HEAD"], ["diff"]]);
		expect(env.customCalls.length).toBe(1);
		expect(env.notifyCalls.some(([, severity]) => severity === "error")).toBe(false);
	});

	// ── Failing (pre-fix): option-like args were passed to git verbatim
	//    (`/diffinator -z` → NUL-terminated output, `--output=` wrote files).
	test("option-like base refs are rejected before touching git", async () => {
		const env = makeEnv(async () => ({ code: 0, stdout: "", stderr: "" }));
		diffinator(env.pi);
		await env.run("-z");
		expect(env.execCalls).toEqual([]);
		expect(env.notifyCalls.some(([, severity]) => severity === "error")).toBe(true);
	});

	test("base ref with whitespace is rejected before touching git", async () => {
		const env = makeEnv(async () => ({ code: 0, stdout: "", stderr: "" }));
		diffinator(env.pi);
		await env.run("main HEAD");
		expect(env.execCalls).toEqual([]);
		expect(env.notifyCalls.some(([, severity]) => severity === "error")).toBe(true);
	});
});
