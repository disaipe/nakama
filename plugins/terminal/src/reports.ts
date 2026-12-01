/**
 * Ответы терминала на запросы программы (то, что xterm.js сам пишет в `onData`, а не человек):
 * DA1 `ESC[?1;2c`, DA2 `ESC[>0;276;0c`, положение курсора `ESC[12;5R`, состояние `ESC[0n`,
 * режимы DECRQM `ESC[?2004;2$y`, цвета OSC 10/11/4/12 `ESC]11;rgb:…`, версия XTVERSION
 * `ESC P>|xterm.js(…) ESC \`, размеры `ESC[8;24;80t`.
 *
 * Нужно для повтора последнего вывода новому xterm (перезагрузка окна, переустановка плагина):
 * запросы в нём уже получили ответ от прежнего xterm, повторный ответ программа (tmux) не ждёт
 * и отдаёт оболочке, и в строке ввода появляется `1;2c0;276;0c`.
 */
const REPORT = new RegExp(
  [
    String.raw`\x1b\[[?>]?[\d;]*c`, // DA1, DA2
    String.raw`\x1b\[\??[\d;]*[Rn]`, // положение курсора, состояние
    String.raw`\x1b\[\??[\d;]*\$y`, // DECRQM
    String.raw`\x1b\[[\d;]*t`, // размеры окна
    String.raw`\x1b\][\d;]*rgb:[\da-fA-F/]+(?:\x07|\x1b\\)`, // цвета
    String.raw`\x1bP[>!]?\|[^\x1b]*\x1b\\`, // XTVERSION, DECRQSS
    String.raw`\x1bP[01]\$r[^\x1b]*\x1b\\`,
  ]
    .map((p) => `(?:${p})`)
    .join("|"),
)
const REPORTS_ONLY = new RegExp(`^(?:${REPORT.source})+$`)

/** Строка из `onData` целиком состоит из ответов терминала (нажатий клавиш в ней нет). */
export const isTerminalReport = (data: string) => data.length > 0 && REPORTS_ONLY.test(data)
