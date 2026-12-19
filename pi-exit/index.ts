import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function register(pi: ExtensionAPI) {
  pi.registerCommand("exit", {
    description: "退出 Pi（保留 /quit）",
    async handler(args, ctx) {
      if (args.trim()) return ctx.ui.notify("用法 /exit", "warning");
      ctx.shutdown();
    },
  });
}
