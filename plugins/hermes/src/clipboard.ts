import type { PluginContext } from "@nakama/plugin-api"

/** Скопировать текст; итог — уведомлением. */
export async function copyText(ctx: PluginContext, text: string, done = "copied") {
  try {
    await navigator.clipboard.writeText(text)
    ctx.ui.toast(ctx.i18n.t(done), { kind: "success", duration: 2000 })
  } catch (e) {
    ctx.ui.toast(ctx.i18n.t("errors.copy"), { kind: "error", description: e instanceof Error ? e.message : String(e) })
  }
}
