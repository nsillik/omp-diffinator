import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function diffinator(pi: ExtensionAPI) {
  pi.registerCommand("diffinator", {
    description: "Print 'Hello, World'. Usage: /diffinator",
    handler: async (_args, ctx) => {
      ctx.ui.notify("Hello, World", "info");
    },
  });
}
