// Страница управления nakama-server. Без сборки и зависимостей; данные с сервера
// выводятся только через textContent. Изменяющие запросы несут X-Nakama-Admin: 1.
"use strict"

const STRINGS = {
  en: {
    loading: "Loading…",
    logout: "Sign out",
    cancel: "Cancel",
    actions: "Actions",
    "setup.title": "Set the administrator password",
    "setup.text": "This page manages the sync server: invite codes for new devices and the list of connected ones. Set a password to protect it.",
    "setup.password": "Password (at least 8 characters)",
    "setup.repeat": "Repeat the password",
    "setup.submit": "Set password",
    "setup.reset": "Forgot the password later? Reset it on the server and set a new one here:",
    "setup.short": "The password must be at least 8 characters.",
    "setup.mismatch": "The passwords do not match.",
    "login.title": "Sign in",
    "login.password": "Administrator password",
    "login.submit": "Sign in",
    "login.forgot": "Forgot the password? Reset it on the server:",
    "invite.title": "Connect a device",
    "invite.text": "In nakama: folder menu → Sync…, server address {url}, then enter the code. The code works once.",
    "invite.create": "Create code",
    "invite.again": "New code",
    "invite.copy": "Copy",
    "invite.copied": "Copied",
    "invite.expires": "valid for {time}",
    "invite.expired": "The code has expired. Create a new one",
    "invite.used": "“{name}” is connected",
    "devices.title": "Devices",
    "devices.count": "{n} connected",
    "devices.name": "Name",
    "devices.created": "Connected",
    "devices.lastSeen": "Last seen",
    "devices.never": "never",
    "devices.rename": "Rename",
    "devices.save": "Save",
    "devices.revoke": "Disconnect",
    "devices.revokeTitle": "Disconnect “{name}”?",
    "devices.revokeText": "The device stops syncing at once. Its files stay on it; to connect it again, create a new code.",
    "devices.empty": "No devices yet. Create a code and connect the first one.",
    "vaults.title": "Vaults",
    "vaults.total": "{size} on the server",
    "vaults.name": "Vault",
    "vaults.files": "Files",
    "vaults.size": "Size",
    "vaults.stored": "With history",
    "vaults.lastChange": "Last change",
    "vaults.encrypted": "encrypted",
    "vaults.history": "history {n} d",
    "vaults.historyOff": "no history",
    "vaults.empty": "No vaults yet: they appear when a device syncs a folder.",
    "vaults.note": "The server shows only counts and sizes: file names and contents are not visible here.",
    "error.network": "No connection to the server.",
    "error.wrongPassword": "Wrong password.",
    "error.rateLimited": "Too many attempts. Try again in a few minutes.",
    "error.alreadySet": "The password has already been set. Reload the page.",
  },
  ru: {
    loading: "Загрузка…",
    logout: "Выйти",
    cancel: "Отмена",
    actions: "Действия",
    "setup.title": "Задайте пароль администратора",
    "setup.text": "На этой странице управление сервером синхронизации: коды для новых устройств и список подключённых. Задайте пароль, чтобы закрыть её.",
    "setup.password": "Пароль (не короче 8 символов)",
    "setup.repeat": "Повторите пароль",
    "setup.submit": "Задать пароль",
    "setup.reset": "Если пароль забудется, сбросьте его на сервере и задайте новый здесь же:",
    "setup.short": "Пароль должен быть не короче 8 символов.",
    "setup.mismatch": "Пароли не совпадают.",
    "login.title": "Вход",
    "login.password": "Пароль администратора",
    "login.submit": "Войти",
    "login.forgot": "Забыли пароль? Сбросьте его на сервере:",
    "invite.title": "Подключить устройство",
    "invite.text": "В nakama: меню папки → «Синхронизация…», адрес сервера {url}, затем код. Код действует один раз.",
    "invite.create": "Создать код",
    "invite.again": "Новый код",
    "invite.copy": "Скопировать",
    "invite.copied": "Скопировано",
    "invite.expires": "действует ещё {time}",
    "invite.expired": "Срок кода истёк. Создайте новый",
    "invite.used": "«{name}» подключено",
    "devices.title": "Устройства",
    "devices.count": "подключено: {n}",
    "devices.name": "Имя",
    "devices.created": "Подключено",
    "devices.lastSeen": "На связи",
    "devices.never": "ещё не было",
    "devices.rename": "Переименовать",
    "devices.save": "Сохранить",
    "devices.revoke": "Отключить",
    "devices.revokeTitle": "Отключить «{name}»?",
    "devices.revokeText": "Устройство сразу перестанет синхронизироваться. Файлы на нём останутся; чтобы подключить его снова, нужен новый код.",
    "devices.empty": "Устройств пока нет. Создайте код и подключите первое.",
    "vaults.title": "Хранилища",
    "vaults.total": "на сервере {size}",
    "vaults.name": "Хранилище",
    "vaults.files": "Файлов",
    "vaults.size": "Размер",
    "vaults.stored": "С историей",
    "vaults.lastChange": "Последнее изменение",
    "vaults.encrypted": "шифрование",
    "vaults.history": "история {n} дн.",
    "vaults.historyOff": "без истории",
    "vaults.empty": "Хранилищ пока нет: они появляются, когда устройство синхронизирует папку.",
    "vaults.note": "Сервер показывает только количество и размер: имена файлов и содержимое здесь не видны.",
    "error.network": "Нет связи с сервером.",
    "error.wrongPassword": "Неверный пароль.",
    "error.rateLimited": "Слишком много попыток. Повторите через несколько минут.",
    "error.alreadySet": "Пароль уже задан. Обновите страницу.",
  },
}

const lang = (navigator.languages || [navigator.language]).some((l) => String(l).toLowerCase().startsWith("ru")) ? "ru" : "en"
const t = (key, vars = {}) =>
  (STRINGS[lang][key] ?? STRINGS.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""))
const $ = (id) => document.getElementById(id)

/** Ошибка запроса с HTTP-статусом и кодом сервера. */
class RequestError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

async function request(method, path, body) {
  const headers = { "X-Nakama-Admin": "1" }
  if (body !== undefined) headers["Content-Type"] = "application/json"
  let res
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
    })
  } catch {
    throw new RequestError(0, "network", t("error.network"))
  }
  const text = await res.text()
  const data = text ? JSON.parse(text) : null
  if (!res.ok) throw new RequestError(res.status, data?.code ?? "", data?.message ?? res.statusText)
  return data
}

// ---- Форматирование ----

const dateFmt = new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short" })
const relFmt = new Intl.RelativeTimeFormat(lang, { numeric: "auto" })

function formatWhen(ms) {
  if (!ms) return t("devices.never")
  const diff = (ms - Date.now()) / 1000
  const abs = Math.abs(diff)
  if (abs < 60) return relFmt.format(0, "second")
  if (abs < 3600) return relFmt.format(Math.round(diff / 60), "minute")
  if (abs < 86400) return relFmt.format(Math.round(diff / 3600), "hour")
  if (abs < 7 * 86400) return relFmt.format(Math.round(diff / 86400), "day")
  return dateFmt.format(ms)
}

function formatSize(bytes) {
  const units = lang === "ru" ? ["Б", "КБ", "МБ", "ГБ", "ТБ"] : ["B", "KB", "MB", "GB", "TB"]
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  const n = new Intl.NumberFormat(lang, { maximumFractionDigits: v < 10 && i > 0 ? 1 : 0 }).format(v)
  return `${n} ${units[i]}`
}

const formatCount = (n) => new Intl.NumberFormat(lang).format(n)

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k === "text") node.textContent = v
    else if (k === "class") node.className = v
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v)
    else node.setAttribute(k, v)
  }
  for (const c of children) node.append(c)
  return node
}

function showError(id, error) {
  const node = $(id)
  if (!error) {
    node.hidden = true
    return
  }
  node.textContent = typeof error === "string" ? error : error.message
  node.hidden = false
}

// ---- Экраны ----

function translate() {
  document.documentElement.lang = lang
  for (const node of document.querySelectorAll("[data-i18n]")) node.textContent = t(node.dataset.i18n)
  $("invite-text").textContent = t("invite.text", { url: location.origin })
}

function show(screen) {
  $("loading").hidden = true
  for (const id of ["setup", "login", "panel"]) $(id).hidden = id !== screen
  $("logout").hidden = screen !== "panel"
  if (screen === "setup") $("setup-password").focus()
  if (screen === "login") $("login-password").focus()
  if (screen === "panel") refresh()
}

async function start() {
  translate()
  try {
    const s = await request("GET", "/admin/api/state")
    $("version").textContent = s.version
    show(s.setup ? "setup" : s.authed ? "panel" : "login")
  } catch (e) {
    $("loading").textContent = e.message
  }
}

/** Сессия кончилась (истекла, пароль сброшен): на вход. */
function handleAuth(e) {
  if (e instanceof RequestError && e.status === 401) {
    stopTimers()
    start()
    return true
  }
  return false
}

$("setup-form").addEventListener("submit", async (ev) => {
  ev.preventDefault()
  const password = $("setup-password").value
  if (password.length < 8) return showError("setup-error", t("setup.short"))
  if (password !== $("setup-repeat").value) return showError("setup-error", t("setup.mismatch"))
  const button = ev.submitter
  button.disabled = true
  try {
    await request("POST", "/admin/api/setup", { password })
    showError("setup-error", null)
    show("panel")
  } catch (e) {
    showError("setup-error", e.status === 409 ? t("error.alreadySet") : e)
  } finally {
    button.disabled = false
  }
})

$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault()
  const button = ev.submitter
  button.disabled = true
  try {
    await request("POST", "/admin/api/login", { password: $("login-password").value })
    $("login-password").value = ""
    showError("login-error", null)
    show("panel")
  } catch (e) {
    showError(
      "login-error",
      e.status === 401 ? t("error.wrongPassword") : e.status === 429 ? t("error.rateLimited") : e,
    )
    $("login-password").select()
  } finally {
    button.disabled = false
  }
})

$("logout").addEventListener("click", async () => {
  try {
    await request("POST", "/admin/api/logout")
  } finally {
    stopTimers()
    $("invite").hidden = true
    start()
  }
})

// ---- Приглашение ----

let inviteTimer = 0
/** Время создания действующего кода: новое устройство после него подключилось по коду. */
let inviteSince = 0

function finishInvite(text) {
  clearInterval(inviteTimer)
  inviteSince = 0
  $("invite-code").hidden = true
  $("invite-copy").hidden = true
  $("invite-expires").textContent = text
}

$("invite-create").addEventListener("click", async (ev) => {
  const button = ev.currentTarget
  button.disabled = true
  try {
    const invite = await request("POST", "/admin/api/invites")
    $("invite-code").textContent = invite.code
    $("invite-code").hidden = false
    $("invite-copy").hidden = false
    $("invite-copy").textContent = t("invite.copy")
    $("invite").hidden = false
    button.textContent = t("invite.again")
    showError("invite-error", null)
    clearInterval(inviteTimer)
    inviteSince = Date.now() - 60_000
    const tick = () => {
      const left = Math.max(0, Math.round((invite.expires - Date.now()) / 1000))
      if (left === 0) {
        finishInvite(t("invite.expired"))
        refreshDevices()
        return
      }
      // Пока код действует, чаще смотреть, не подключилось ли устройство.
      if (left % 3 === 0 && document.visibilityState === "visible") refreshDevices()
      const m = Math.floor(left / 60)
      const s = String(left % 60).padStart(2, "0")
      $("invite-expires").textContent = t("invite.expires", { time: `${m}:${s}` })
    }
    tick()
    inviteTimer = setInterval(tick, 1000)
  } catch (e) {
    if (!handleAuth(e)) showError("invite-error", e)
  } finally {
    button.disabled = false
  }
})

$("invite-copy").addEventListener("click", async () => {
  const code = $("invite-code").textContent
  try {
    await navigator.clipboard.writeText(code)
  } catch {
    getSelection().selectAllChildren($("invite-code"))
    document.execCommand?.("copy")
  }
  $("invite-copy").textContent = t("invite.copied")
  setTimeout(() => ($("invite-copy").textContent = t("invite.copy")), 1500)
})

// ---- Подтверждение ----

function confirmDialog(title, text, okLabel) {
  const dialog = $("confirm")
  $("confirm-title").textContent = title
  $("confirm-text").textContent = text
  $("confirm-ok").textContent = okLabel
  dialog.returnValue = ""
  dialog.showModal()
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true })
  })
}

// ---- Устройства ----

let editing = null
/** Самое позднее подключение в прошлом списке: новое после него только что подключено. */
let lastKnown = null

function deviceRow(d) {
  const nameCell = el("td", { class: "name" })
  const actions = el("td", { class: "actions" })
  const renderName = () => {
    nameCell.replaceChildren(el("div", { class: "name-cell" }, [el("span", { text: d.name })]))
    actions.replaceChildren(
      el("button", { class: "btn small", text: t("devices.rename"), onclick: startRename }),
      el("button", { class: "btn small", text: t("devices.revoke"), onclick: revoke }),
    )
  }
  const startRename = () => {
    editing = d.id
    const input = el("input", { value: d.name, maxlength: "200", "aria-label": t("devices.name") })
    const save = async () => {
      const name = input.value.trim()
      if (!name || name === d.name) {
        editing = null
        return renderName()
      }
      try {
        await request("PATCH", `/admin/api/devices/${encodeURIComponent(d.id)}`, { name })
        d.name = name
        editing = null
        renderName()
        showError("devices-error", null)
      } catch (e) {
        if (!handleAuth(e)) showError("devices-error", e)
      }
    }
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") save()
      if (ev.key === "Escape") {
        editing = null
        renderName()
      }
    })
    nameCell.replaceChildren(el("div", { class: "name-cell" }, [input]))
    actions.replaceChildren(el("button", { class: "btn small", text: t("devices.save"), onclick: save }))
    input.focus()
    input.select()
  }
  const revoke = async () => {
    const ok = await confirmDialog(t("devices.revokeTitle", { name: d.name }), t("devices.revokeText"), t("devices.revoke"))
    if (!ok) return
    try {
      await request("DELETE", `/admin/api/devices/${encodeURIComponent(d.id)}`)
      showError("devices-error", null)
      refreshDevices()
    } catch (e) {
      if (!handleAuth(e)) showError("devices-error", e)
    }
  }
  renderName()
  return el("tr", { "data-device": d.id }, [
    nameCell,
    el("td", { class: "when", text: formatWhen(d.created), title: dateFmt.format(d.created), "data-label": t("devices.created") }),
    el("td", {
      class: "when",
      text: d.lastSeen ? formatWhen(d.lastSeen) : t("devices.never"),
      title: d.lastSeen ? dateFmt.format(d.lastSeen) : "",
      "data-label": t("devices.lastSeen"),
    }),
    actions,
  ])
}

async function refreshDevices() {
  if (editing) return
  try {
    const list = await request("GET", "/admin/api/devices")
    const joined = inviteSince && list.find((d) => d.created >= inviteSince && d.created > (lastKnown ?? 0))
    if (joined) finishInvite(t("invite.used", { name: joined.name }))
    lastKnown = Math.max(0, ...list.map((d) => d.created))
    $("devices").replaceChildren(...list.map(deviceRow))
    $("devices-table").hidden = list.length === 0
    $("devices-empty").hidden = list.length > 0
    $("devices-count").textContent = list.length ? t("devices.count", { n: list.length }) : ""
    showError("devices-error", null)
  } catch (e) {
    if (!handleAuth(e)) showError("devices-error", e)
  }
}

// ---- Хранилища ----

function vaultRow(v) {
  const badges = [el("span", { class: "badge", text: v.historyDays ? t("vaults.history", { n: v.historyDays }) : t("vaults.historyOff") })]
  if (v.encrypted) badges.unshift(el("span", { class: "badge", text: t("vaults.encrypted") }))
  return el("tr", { "data-vault": v.id }, [
    el("td", { class: "name" }, [el("div", { class: "name-cell" }, [el("span", { text: v.name }), ...badges])]),
    el("td", { class: "num", text: formatCount(v.files), "data-label": t("vaults.files") }),
    el("td", { class: "num", text: formatSize(v.size), "data-label": t("vaults.size") }),
    el("td", { class: "num", text: formatSize(v.stored), "data-label": t("vaults.stored") }),
    el("td", {
      class: "when",
      text: formatWhen(v.lastChange),
      title: v.lastChange ? dateFmt.format(v.lastChange) : "",
      "data-label": t("vaults.lastChange"),
    }),
  ])
}

async function refreshVaults() {
  try {
    const list = await request("GET", "/admin/api/vaults")
    $("vaults").replaceChildren(...list.map(vaultRow))
    $("vaults-table").hidden = list.length === 0
    $("vaults-empty").hidden = list.length > 0
    const total = list.reduce((s, v) => s + v.stored, 0)
    $("vaults-total").textContent = list.length ? t("vaults.total", { size: formatSize(total) }) : ""
    showError("vaults-error", null)
  } catch (e) {
    if (!handleAuth(e)) showError("vaults-error", e)
  }
}

// ---- Обновление ----

let refreshTimer = 0

function refresh() {
  refreshDevices()
  refreshVaults()
  clearInterval(refreshTimer)
  refreshTimer = setInterval(() => document.visibilityState === "visible" && refresh(), 30_000)
}

function stopTimers() {
  clearInterval(refreshTimer)
  clearInterval(inviteTimer)
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !$("panel").hidden) refresh()
})

start()
