import { useState } from "react"
import { useT, useViewState, type PluginContext } from "@nakama/plugin-api"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"

export function createHelloPage(ctx: PluginContext) {
  return function HelloPage() {
    const t = useT(ctx)
    // Счётчик: состояние вида (localStorage), не настройка.
    const [count, setCount] = useViewState(ctx, "count", 0)
    const [greeting, setGreeting] = useState("")

    return (
      <Card className="mx-auto w-full max-w-3xl">
        <CardHeader>
          <CardTitle>{t("cardTitle")}</CardTitle>
          <CardDescription>
            {t("cardDescription", { name: ctx.manifest.name, version: ctx.manifest.version })}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-sm">
          <p>
            {t("counter")} <strong data-testid="hello-count">{count}</strong>
          </p>
          {greeting && <p data-testid="hello-greeting">{greeting}</p>}
        </CardContent>
        <CardFooter className="gap-2">
          <Button data-testid="hello-increment" onClick={() => setCount(count + 1)}>
            {t("increment")}
          </Button>
          <Button
            variant="outline"
            data-testid="hello-greet"
            onClick={async () => setGreeting(await ctx.commands.execute<string>("hello.greet", "nakama"))}
          >
            {t("runCommand")}
          </Button>
        </CardFooter>
      </Card>
    )
  }
}
