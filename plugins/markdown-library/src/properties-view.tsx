/** Свойства документа в просмотре: общая таблица приложения со ссылками и тегами библиотеки. */
import { useT, useViewState, type PluginContext } from "@nakama/plugin-api"
import { PropertiesTable } from "@nakama/plugin-api/properties"

import type { FileRef } from "./document"
import type { Library } from "./library"
import { linkInfo, type Properties } from "./properties"
import { PROPS_COLLAPSED } from "./settings"

export function createPropertiesView(ctx: PluginContext, library: Library) {
  return function PropertiesView({ model, file, wiki }: { model: Properties; file: FileRef; wiki: boolean }) {
    const t = useT(ctx)
    const [closed, setClosed] = useViewState<boolean>(ctx, PROPS_COLLAPSED, false)
    return (
      <PropertiesTable
        model={model}
        title={t("code.properties")}
        closed={closed}
        onToggle={() => setClosed(!closed)}
        wiki={wiki}
        link={(link, text) => (
          <button
            type="button"
            className="ml-props-link"
            title={link.url}
            data-ml-props-link={link.url}
            onClick={(e) => void library.openLink(file, linkInfo(link), e.ctrlKey)}
          >
            {text}
          </button>
        )}
        tag={(tag) => (
          <button type="button" title={t("props.findTag")} data-ml-tag={tag} onClick={() => library.searchTag(tag)}>
            {tag}
          </button>
        )}
      />
    )
  }
}
