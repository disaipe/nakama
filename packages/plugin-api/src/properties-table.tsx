/**
 * Свойства документа таблицей, только для чтения: просмотр markdown-library, страница «Файл»,
 * файлы агентов. Оформление: `properties.css` (подключить в CSS приложения или плагина).
 */
import { useState, type ReactNode } from "react"

import { segmentsOf, type Properties, type Segment } from "./properties.ts"

type Link = NonNullable<Segment["link"]>

export interface PropertiesTableProps {
  model: Properties
  /** «Свойства» на языке приложения. */
  title: string
  closed: boolean
  onToggle: () => void
  /** Ссылка в значении. */
  link: (link: Link, text: string) => ReactNode
  /** Показывать `[[…]]` ссылками. */
  wiki?: boolean
  /** Тег плашкой; не задано: просто текст. */
  tag?: (tag: string) => ReactNode
}

export function PropertiesTable({ model, title, closed, onToggle, link, wiki = false, tag }: PropertiesTableProps) {
  if (!model.props.length) return null
  const rich = (text: string) => segmentsOf(text, wiki).map((s, i) => <span key={i}>{s.link ? link(s.link, s.text) : s.text}</span>)
  return (
    <div className="ml-props not-prose" data-ml-props="view">
      <div className="ml-props-head">
        <button type="button" className="ml-props-toggle" aria-expanded={!closed} data-ml-props-toggle onClick={onToggle}>
          <span className="ml-props-chevron">▾</span>
          {title}
          {closed && ` · ${model.props.length}`}
        </button>
      </div>
      {!closed &&
        model.props.map((p) => (
          <div key={p.key} className="ml-props-row" data-ml-prop={p.key}>
            <div className="ml-props-key">{p.key}</div>
            <div className="ml-props-value" data-kind={p.kind}>
              {p.kind !== "list"
                ? rich(p.text)
                : p.items.map((item, i) => (
                    <span key={i} className="ml-props-chip">
                      {p.tags && tag ? tag(item) : <span>{rich(item)}</span>}
                    </span>
                  ))}
            </div>
          </div>
        ))}
    </div>
  )
}

/** Свойства файла в просмотре вне библиотеки: таблица, а если YAML с ошибкой, он сам. */
export function FileProperties({ model, yaml, title, link }: { model: Properties; yaml: string; title: string; link: PropertiesTableProps["link"] }) {
  const [closed, setClosed] = useState(false)
  if (!model.error) return <PropertiesTable model={model} title={title} closed={closed} onToggle={() => setClosed(!closed)} link={link} />
  return (
    <div className="ml-props not-prose" data-ml-props="broken">
      <div className="ml-props-title">{title}</div>
      <pre className="ml-props-yaml">{yaml}</pre>
    </div>
  )
}
