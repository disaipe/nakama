/**
 * Чужой HTML в песочнице (`iframe sandbox="allow-scripts" srcDoc`, без `allow-same-origin`):
 * у такого документа нет своего источника, и обращение к `localStorage`/`sessionStorage`
 * выбрасывает `SecurityError`. Страница, читающая их в начале скрипта (макеты, сохраняющие
 * выбранный вариант), обрывается и остаётся пустой. Перед скриптами страницы ставится
 * хранилище в памяти: страница работает, песочница прежняя, между показами ничего не сохраняется.
 *
 * Пользуются ядро (страница «Файл») и плагины (HTML-превью агента).
 */

/**
 * Скрипт: хранилище в памяти вместо недоступных `localStorage` и `sessionStorage`
 * (с интерфейсом `Storage`: `getItem`, `setItem`, `removeItem`, `clear`, `key`, `length`).
 * Доступное хранилище не трогается.
 */
export const SANDBOX_STORAGE_SCRIPT = `<script>(function(){function mem(){var m=new Map();return{
get length(){return m.size},key:function(i){var k=Array.from(m.keys())[i];return k===undefined?null:k},
getItem:function(k){k=String(k);return m.has(k)?m.get(k):null},setItem:function(k,v){m.set(String(k),String(v))},
removeItem:function(k){m.delete(String(k))},clear:function(){m.clear()}}}
["localStorage","sessionStorage"].forEach(function(n){try{if(window[n])return}catch(e){}
try{Object.defineProperty(window,n,{value:mem(),configurable:true,enumerable:true})}catch(e){}})})()</script>`

/**
 * Вставить `snippet` в начало документа: сразу после `<head>`, иначе после `<html>` или doctype
 * (перед doctype страница ушла бы в quirks mode), иначе в самое начало.
 */
export function prependToHead(html: string, snippet: string): string {
  for (const re of [/<head(\s[^>]*)?>/i, /<html(\s[^>]*)?>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(html)
    if (m) return html.slice(0, m.index + m[0].length) + snippet + html.slice(m.index + m[0].length)
  }
  return snippet + html
}

/** Документ для `srcDoc` песочницы: страница с хранилищем в памяти перед её скриптами. */
export const sandboxDocument = (html: string) => prependToHead(html, SANDBOX_STORAGE_SCRIPT)
