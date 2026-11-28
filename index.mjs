// magpie-newapi: any New API / One API relay site as a magpie provider.
//
// New API (github.com/QuantumNous/new-api, and the One API family it grew
// from) speaks the OpenAI protocol on its relay endpoints and keeps a
// dashboard API that reports a user's wallet balance and subscription amounts.
// This plugin turns the site's relay keys into provider accounts, and reads
// each account's balance / subscription through the site's dashboard.
//
// Three things the rest of magpie needs:
//   - config:  declares the provider (models come from the accounts)
//   - auth:    one sign-in = one instance (base URL + relay key). The account's
//              dashboard login (username/password or an access token) is
//              optional and only feeds balance / subscription.
//   - usage:   the wallet balance and the active subscriptions' remaining amount
//
// Every sign-in pools under the one "newapi" provider, so several instances
// (keys on one site, or keys on several sites) jointly serve the same model
// family and magpie routes across them. If you would rather group keys by
// site, list the sites in the plugin's options; each site then becomes its own
// provider, and the keys signed into it are its accounts.
//
// New API's own public endpoints are used:
//   relay (the account's key):
//     GET  /v1/models
//     POST /v1/chat/completions · /v1/messages · /v1/responses
//   dashboard (username+password login, or a system access token):
//     GET  /api/status
//     GET  /api/user/login/encryption-key
//     POST /api/user/login
//     GET  /api/user/self
//     GET  /api/subscription/self
//     GET  /api/subscription/plans
//     GET  /api/token/           (the account's keys, masked)
//     POST /api/token/:id/key    (a key's full value)
//
// Every function this module exports is called as a plugin by magpie, so only
// the plugins (and the test-only _internal) are exported.

import { createPublicKey, constants as cryptoConstants, publicEncrypt } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const ID = "newapi"
const SLOTS = 6
const CHAT = "@ai-sdk/openai-compatible"
const MESSAGES = "@ai-sdk/anthropic"
const RESPONSES = "@ai-sdk/openai"
const GEMINI = "@ai-sdk/google"
const TIMEOUT = 15_000
const DAY = 24 * 3600

// =============================================================================
// the site
// =============================================================================

// root is the site's address as typed, without a trailing slash and without a
// trailing /v1 that an OpenAI client's base URL would carry.
function root(url) {
  return String(url ?? "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "")
}

function checkURL(value) {
  try {
    const u = new URL(root(value))
    if (u.protocol !== "https:" && u.protocol !== "http:") return "The address starts with https://"
  } catch {
    return "An address such as https://api.example.com"
  }
}

function hostOf(base) {
  try {
    return new URL(base).host
  } catch {
    return base
  }
}

// balanceTokenOf is the optional system access token that only reads the
// dashboard (balance / subscription). The account's serving secret is always
// auth.key, a relay API key.
function balanceTokenOf(auth) {
  const t = auth?.metadata?.balanceToken
  return typeof t === "string" && t.trim() ? t.trim() : ""
}

// label is how magpie names the account: the name given at sign-in, else the
// key's name, else the site's host and the end of the relay key. It never shows
// a password or an access token.
function label(auth, base) {
  const md = auth?.metadata ?? {}
  const given = typeof md.name === "string" ? md.name.trim().slice(0, 60) : ""
  if (given) return given
  const key = typeof auth?.key === "string" ? auth.key : ""
  const tail = key.length >= 8 ? " …" + key.slice(-4) : ""
  return base ? hostOf(base) + tail : tail.trim()
}

// named saves the label on the account, where magpie reads an account's name
// (accountId). magpie's api sign-in keeps only {type, key, metadata}, so the
// name is written the first time the account is used, in its own scope.
async function named(client, id, auth, base) {
  const name = label(auth, base)
  if (!name || auth.accountId === name || typeof client?.auth?.set !== "function") return
  try {
    await client.auth.set({ path: { id }, body: { ...auth, accountId: name } })
  } catch {}
}

// saveAuth writes the account back whole (client.auth.set replaces it), so the
// secret and metadata are always carried over.
async function saveAuth(client, id, auth) {
  if (typeof client?.auth?.set !== "function") return
  try {
    await client.auth.set({ path: { id }, body: auth })
  } catch {}
}

// httpJson is one JSON request. A non-2xx reply becomes an Error carrying the
// site's own message; a 401 that means the credential was refused gets
// signIn = "expired" when markSignIn is set.
async function httpJson(base, path, { token, userId, body, method = "GET", headers = {}, markSignIn = true } = {}) {
  const h = { Accept: "application/json", ...headers }
  if (token) h.Authorization = `Bearer ${token}`
  // some New API builds also want the numeric owner id of the token
  if (userId !== undefined && userId !== null && String(userId).trim() !== "") h["New-Api-User"] = String(userId)
  let payload
  if (body !== undefined) {
    h["Content-Type"] = "application/json"
    payload = JSON.stringify(body)
  }
  const res = await fetch(base + path, { method, headers: h, body: payload, signal: AbortSignal.timeout(TIMEOUT) })
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {}
  if (!res.ok) {
    const why = data?.error?.message ?? data?.message ?? data?.error ?? (text.trim().slice(0, 200) || res.statusText)
    const err = new Error(`${res.status} ${why}`)
    if (markSignIn && res.status === 401) err.signIn = "expired"
    throw err
  }
  if (data === undefined) throw new Error(`${path}: not JSON`)
  // New API's envelope is {success, message, data}; success:false is an error
  // even with a 200 status.
  if (data && data.success === false) {
    const why = data.message || data.error?.message || "request refused"
    const err = new Error(why)
    if (markSignIn && /token|unauthor|expired|login|密码|令牌|登录/i.test(why)) err.signIn = "expired"
    throw err
  }
  return data
}

// =============================================================================
// models
// =============================================================================

// npmOf is the AI SDK package a model id suggests. A reseller id is matched
// on any segment, not only the start: openai/gpt-4o, vendor/claude-3, grok4.
//
// Gemini stays on Chat. magpie 0.1.3850 treats @ai-sdk/google as Code Assist
// and posts to /v1/models/{id}:streamGenerateContent, which a New API relay
// does not serve. The native /v1beta path is not what that package sends.
//
// Grok's server-side prompt cache only exists on the Responses API
// (prompt_cache_key). Chat Completions never reports cached_tokens, so a
// grok id must not fall through to the chat default.
function isGrok(id) {
  const s = String(id).toLowerCase()
  return /(^|[\/:._-])grok(?:$|[\d._-])/.test(s) || s.includes("xai/") || s.includes("x-ai/")
}
function npmOf(id) {
  const s = String(id).toLowerCase()
  if (/(^|[\/:._-])claude(?:$|[\d._-])/.test(s) || s.includes("anthropic/")) return MESSAGES
  if (isGrok(s) || /(^|[\/:._-])(?:gpt-|chatgpt-|codex-)/.test(s) || /(^|[\/:._-])o\d/.test(s)) return RESPONSES
  return CHAT
}

// npmFor is the endpoint a model is spoken to on. An explicit protocols
// override wins, then the name, unless the relay lists exactly one non-chat
// endpoint and not chat — that is the relay saying the name is wrong.
//
// A list of only "openai" does not force chat. magpie's model-chip menu
// appears only when the provider has two or more API addresses. Collapsing
// every model to chat because the relay omitted openai-response hid that menu.
//
// Gemini is not that one non-chat endpoint. Forcing @ai-sdk/google sends the
// request down magpie's Code Assist path, which this relay does not speak.
// A person who still wants it can say so in protocols.
//
// Endpoint names are canonicalised first. Relays also write "responses",
// "messages", "chat", "openai-completions". An unknown-only list (embeddings,
// image generation) is still not a chat model.
const ENDPOINT_CANON = {
  openai: "openai",
  "openai-completions": "openai",
  "chat-completions": "openai",
  chat: "openai",
  "openai-response": "openai-response",
  "openai-responses": "openai-response",
  responses: "openai-response",
  response: "openai-response",
  anthropic: "anthropic",
  messages: "anthropic",
  "anthropic-messages": "anthropic",
  gemini: "gemini",
  "google-gemini": "gemini",
}
const NPM_OF_ENDPOINT = {
  anthropic: MESSAGES,
  "openai-response": RESPONSES,
  gemini: GEMINI,
  openai: CHAT,
}
function canonEndpoints(eps) {
  const out = []
  for (const e of Array.isArray(eps) ? eps : []) {
    const c = ENDPOINT_CANON[String(e).toLowerCase()]
    if (c && !out.includes(c)) out.push(c)
  }
  return out
}
function endpointOf(npm) {
  if (npm === MESSAGES) return "anthropic"
  if (npm === RESPONSES) return "openai-response"
  if (npm === GEMINI) return "gemini"
  return "openai"
}
function npmFor(m, protocols) {
  const forced = protocolOverride(m.id, protocols)
  if (forced) return forced
  const preferred = npmOf(m.id)
  const eps = canonEndpoints(m.endpoints)
  if (!eps.length) return preferred
  const want = endpointOf(preferred)
  if (eps.includes(want)) return preferred
  const specific = eps.filter((e) => e !== "openai")
  if (specific.length === 1 && !eps.includes("openai")) {
    if (specific[0] === "gemini") return CHAT
    return NPM_OF_ENDPOINT[specific[0]]
  }
  return preferred
}

// protocolOverride maps a model id through options.protocols. A pattern is an
// exact id, a trailing-* prefix, or /regex/. The value is an endpoint name
// (openai, openai-response, anthropic, gemini) or an AI SDK package. Unknown
// values are ignored so a typo cannot take a model off a working endpoint.
function protocolOverride(id, protocols) {
  if (!protocols || typeof protocols !== "object" || Array.isArray(protocols)) return
  let hit
  for (const [pat, npm] of Object.entries(protocols)) {
    if (typeof pat !== "string" || !patternHit(pat, id)) continue
    const resolved = resolveNpm(npm)
    if (resolved) hit = resolved
  }
  return hit
}
function resolveNpm(value) {
  if (typeof value !== "string") return
  const v = value.trim()
  if (NPM_OF_ENDPOINT[v]) return NPM_OF_ENDPOINT[v]
  if (ENDPOINT_CANON[v] && NPM_OF_ENDPOINT[ENDPOINT_CANON[v]]) return NPM_OF_ENDPOINT[ENDPOINT_CANON[v]]
  if (v === CHAT || v === MESSAGES || v === RESPONSES || v === GEMINI) return v
}

const isChatModel = (m) => {
  const raw = Array.isArray(m.endpoints) ? m.endpoints : []
  return !raw.length || canonEndpoints(raw).length > 0
}

const LEVELS = ["low", "medium", "high"]
const variantsOf = (levels) => Object.fromEntries(levels.map((l) => [l, {}]))

// thinks is a name guess for models.dev missing the id. The protocol is
// not a guess: gpt-4o on Responses does not think, and a thinking model on
// Chat still does.
function thinks(id) {
  const s = String(id).toLowerCase()
  if (isGrok(s)) return true
  return /think|reason|qwq|(^|[\/:._-])r1(?:$|[\/:._-])|(^|[\/:._-])o[134](?:$|[\/:._-])|gpt-5|claude-(?:opus|3-7|sonnet-4|4(?:[./_-]|$))/.test(s)
}
function seesImage(id) {
  const s = String(id).toLowerCase()
  if (isGrok(s)) return true
  return /vision|(?:^|[\/:._-])vl(?:$|[\/:._-])|(?:^|[\/:._-])(?:gpt-4o|gpt-4\.1|gpt-5|claude|gemini|pixtral|llava)(?:$|[\/:._-])/.test(s)
}
function seesPdf(id) {
  const s = String(id).toLowerCase()
  if (isGrok(s)) return true
  return /(?:^|[\/:._-])(?:claude|gemini|gpt-4o|gpt-4\.1|gpt-5)(?:$|[\/:._-])/.test(s)
}

// priceOf turns a New API pricing row into magpie's USD-per-million cost.
// Ratio billing is tokens * model_ratio, and quota_per_unit quota is one
// dollar (500000 by default, so ratio 1 is $2 / 1M, the old $0.002 / 1K).
// A per-call price (quota_type 1) is not a token price and is left unset.
function priceOf(row, perUnit) {
  if (!row || row.quota_type === 1) return
  const ratio = num(row.model_ratio)
  if (ratio === undefined || ratio < 0) return
  const unit = perUnit > 0 ? perUnit : 500000
  const perM = (r) => Math.round((r * 1_000_000 / unit) * 1e6) / 1e6
  const completion = num(row.completion_ratio)
  const cache = num(row.cache_ratio)
  return {
    input: perM(ratio),
    output: perM(ratio * (completion ?? 1)),
    cache: { read: cache === undefined ? 0 : perM(ratio * cache), write: 0 },
  }
}
function pricingRows(body) {
  const data = body?.data ?? body
  if (Array.isArray(data)) return data
  if (Array.isArray(data?.data)) return data.data
  const ratios = data?.model_ratio
  if (ratios && typeof ratios === "object" && !Array.isArray(ratios)) {
    return Object.entries(ratios).map(([model_name, model_ratio]) => ({
      model_name,
      model_ratio,
      completion_ratio: data.completion_ratio?.[model_name],
      cache_ratio: data.cache_ratio?.[model_name],
    }))
  }
  return []
}

// runtimeModel is magpie's model for one id. Whether it thinks, and its
// reasoning levels, come from models.dev (known) when there is an entry, else
// from the name. Image and PDF follow the name too, not the protocol.
function runtimeModel(m, url, providerID, known, was, npmOverride, price) {
  const npm = npmOverride ?? npmFor(m)
  const kept = was?.variants && typeof was.variants === "object" && Object.keys(was.variants).length ? was.variants : undefined
  const reasoning = known ? known.reasoning : !!kept || thinks(m.id)
  const image = seesImage(m.id)
  const pdf = seesPdf(m.id)
  const levels = known?.levels?.length ? known.levels : undefined
  return {
    id: m.id,
    providerID,
    name: m.name,
    api: { id: m.id, url, npm },
    // other packages this relay can be asked on. magpie 0.1.39+ reads `also`
    // and offers each of them in the model-chip menu; 0.1.3850 ignores the
    // field, which is why protocolAnchor still lists one model per package.
    also: [CHAT, RESPONSES, MESSAGES].filter((x) => x !== npm),
    status: "active",
    headers: {},
    options: {},
    cost: price ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: known ? { ...known.limit } : { context: 0, output: 0 },
    capabilities: {
      temperature: true,
      reasoning,
      attachment: image || pdf,
      toolcall: true,
      input: { text: true, image, audio: false, video: false, pdf },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: typeof known?.interleaved === "object" ? { ...known.interleaved } : (known?.interleaved ?? false),
    },
    release_date: "",
    variants: !reasoning ? {} : levels ? variantsOf(levels) : (kept ?? variantsOf(LEVELS)),
  }
}

// PROTOCOL_ANCHORS keep Chat, Responses and Anthropic on the provider even
// when the account's list is one family. magpie draws 协议 on a model chip
// only when the provider has two or more of those addresses, and on 0.1.3850
// an address exists only when some listed model uses that package.
//
// Each anchor gives audio and nothing else, so pluginTalks leaves it out of
// every chat list (the chips, the agents' pickers). Its package still sets
// the provider's URL. A person never picks the anchor; they right-click a
// real model and choose the protocol, which magpie then sends on that path.
const PROTOCOL_ANCHORS = [
  ["chat", CHAT],
  ["responses", RESPONSES],
  ["anthropic", MESSAGES],
]
const anchorId = (kind) => `.newapi-protocol/${kind}`
const isProtocolAnchor = (id) => String(id).startsWith(".newapi-protocol/")

function protocolAnchor(kind, npm, url, providerID) {
  const id = anchorId(kind)
  return {
    id,
    providerID,
    name: id,
    api: { id, url, npm },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 0, output: 0 },
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: false,
      toolcall: false,
      input: { text: false, image: false, audio: true, video: false, pdf: false },
      output: { text: false, image: false, audio: true, video: false, pdf: false },
    },
    release_date: "",
    variants: {},
  }
}

function withProtocolAnchors(models, url, providerID) {
  const out = { ...models }
  for (const [kind, npm] of PROTOCOL_ANCHORS) {
    const id = anchorId(kind)
    if (!out[id]) out[id] = protocolAnchor(kind, npm, url, providerID)
  }
  return out
}

// MODELS_DEV is models.dev's catalogue, asked at most once a day and kept on
// disk so a magpie restart (as when the plugin's options change) doesn't ask
// again. It is only a help: it never fails or holds up the model list.
const MODELS_DEV = "https://models.dev/api.json"
const KNOWN_TIMEOUT = 5_000
const KNOWN_FOR = DAY * 1000
const KNOWN_RETRY = 10 * 60 * 1000
let asking

function keptFile() {
  const home = homedir()
  const dir = process.env.XDG_CACHE_HOME || (process.platform === "darwin" ? join(home, "Library", "Caches") : join(home, ".cache"))
  return join(dir, "magpie-newapi", "models-dev.json")
}

async function kept() {
  try {
    const k = JSON.parse(await readFile(keptFile(), "utf8"))
    if (Number.isFinite(k?.at) && k.models && typeof k.models === "object") return { at: k.at, ok: k.ok === true, models: k.models }
  } catch {}
  return { at: 0, ok: false, models: {} }
}

async function keep(k) {
  const file = keptFile()
  try {
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(k))
    await rename(tmp, file)
  } catch {}
}

function knownFor(known, id) {
  if (!known || typeof known.get !== "function") return
  if (known.has(id)) return known.get(id)
  const leaf = String(id).split(/[/:]/).filter(Boolean).pop()
  if (leaf && leaf !== id && known.has(leaf)) return known.get(leaf)
}

function knownOf(m) {
  const levels = []
  for (const o of Array.isArray(m.reasoning_options) ? m.reasoning_options : []) {
    if (o?.type !== "effort" || !Array.isArray(o.values)) continue
    for (const v of o.values) if (typeof v === "string" && v.trim() && !levels.includes(v.trim())) levels.push(v.trim())
  }
  const il = m.interleaved
  const size = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0)
  return {
    reasoning: m.reasoning === true,
    levels,
    interleaved: il === true ? true : typeof il?.field === "string" && il.field ? { field: il.field } : false,
    limit: { context: size(m.limit?.context), output: size(m.limit?.output) },
  }
}

// officialOf keeps only a model's official entry (the one whose provider is
// the model's canonical owner), so a reseller's row for the same id is no word
// on it.
function officialOf(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("models.dev: not a catalogue")
  const out = {}
  for (const [pid, p] of Object.entries(body)) {
    const models = p?.models && typeof p.models === "object" ? p.models : {}
    for (const [id, m] of Object.entries(models)) {
      if (Object.hasOwn(out, id) || typeof m?.canonical_model_id !== "string") continue
      if (m.canonical_model_id.split("/")[0] === pid) out[id] = knownOf(m)
    }
  }
  return out
}

async function knownModels() {
  const k = await kept()
  if (Date.now() - k.at < (k.ok ? KNOWN_FOR : KNOWN_RETRY)) return new Map(Object.entries(k.models))
  asking ??= (async () => {
    let next
    try {
      const res = await fetch(MODELS_DEV, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(KNOWN_TIMEOUT) })
      if (!res.ok) throw new Error(`models.dev: ${res.status}`)
      next = { at: Date.now(), ok: true, models: officialOf(await res.json()) }
    } catch {
      next = { ...k, at: Date.now(), ok: false }
    }
    await keep(next)
    return new Map(Object.entries(next.models))
  })().finally(() => {
    asking = undefined
  })
  return asking
}

// fetchModels is what GET /v1/models lists for a relay key. New API answers in
// OpenAI's shape ({data:[{id, …}]}); an Anthropic shape or a bare array is
// accepted too.
async function fetchModels(base, key) {
  const res = await fetch(base + "/v1/models", {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT),
  })
  const text = await res.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {}
  if (!res.ok) {
    const why = body?.error?.message ?? body?.message ?? (text.trim().slice(0, 200) || res.statusText)
    const err = new Error(`${res.status} ${why}`)
    if (res.status === 401) err.signIn = "expired"
    throw err
  }
  const list = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : null
  if (!list) throw new Error("/v1/models: unexpected reply")
  const out = {}
  for (const m of list) {
    const id = typeof m === "string" ? m : m?.id
    if (typeof id !== "string" || !id) continue
    const name = (typeof m === "object" && (m.display_name || m.name)) || id
    const eps = typeof m === "object" && Array.isArray(m.supported_endpoint_types) ? m.supported_endpoint_types.filter((e) => typeof e === "string") : []
    out[id] = { id, name, endpoints: eps }
  }
  return out
}

// =============================================================================
// dashboard: login, balance, subscription, and the account's keys
// =============================================================================

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
// iso accepts Unix seconds (New API's own), Unix milliseconds, or an RFC 3339
// string, and returns an ISO string.
const iso = (v) => {
  if (typeof v === "string" && v) {
    const t = Date.parse(v)
    return Number.isFinite(t) ? new Date(t).toISOString() : undefined
  }
  const n = num(v)
  if (n === undefined || n <= 0) return undefined
  return new Date(n > 1e12 ? n : n * 1000).toISOString()
}
const pct = (used, limit) => (limit > 0 ? (100 * used) / limit : used > 0 ? 100 : 0)

// savedUserId is the user id the account saved at sign-in, if any.
function savedUserId(auth) {
  const v = auth?.metadata?.userId
  return v === undefined || v === null || String(v).trim() === "" ? undefined : v
}

// usageOf builds magpie's usage from the site's own replies.
async function usageOf(client, id, auth, base) {
  const status = (await httpJson(base, "/api/status", { markSignIn: false }))?.data ?? {}
  const perUnit = num(status.quota_per_unit) > 0 ? status.quota_per_unit : 500000
  const rawSymbol = typeof status.custom_currency_symbol === "string" ? status.custom_currency_symbol : ""
  // "¤" is New API's generic placeholder; a plain "$" reads better than it
  const symbol = rawSymbol && rawSymbol !== "¤" ? rawSymbol : "$"
  const money = (units) => symbol + (Math.round((units / perUnit) * 100) / 100).toFixed(2)

  // the optional access token (metadata.balanceToken) reads the dashboard; the
  // relay key (auth.key) only serves models and cannot read the console API
  const token = balanceTokenOf(auth)
  const userId = savedUserId(auth)
  const self = (await httpJson(base, "/api/user/self", { token, userId }))?.data ?? {}
  let active = []
  let all = []
  try {
    const s = (await httpJson(base, "/api/subscription/self", { token, userId }))?.data ?? {}
    if (Array.isArray(s.subscriptions)) active = s.subscriptions
    if (Array.isArray(s.all_subscriptions)) all = s.all_subscriptions
  } catch {}
  let plans = []
  try {
    const p = (await httpJson(base, "/api/subscription/plans", { token, userId }))?.data
    if (Array.isArray(p)) plans = p
  } catch {}

  const planTitle = {}
  for (const p of plans) if (p && p.id !== undefined) planTitle[p.id] = p.title || p.subtitle || ""

  const now = Date.now()
  const isLive = (sub) => {
    if (!sub || sub.status !== "active") return false
    const end = iso(sub.end_time)
    return end === undefined ? true : Date.parse(end) > now
  }
  let subs = active.filter((e) => isLive(e?.subscription ?? e))
  if (!subs.length) subs = all.filter((e) => isLive(e?.subscription ?? e))

  const out = {
    user: self.username || self.display_name || self.email || undefined,
    windows: [],
  }
  if (num(self.quota) !== undefined) out.balance = money(self.quota)

  const titles = []
  let until
  for (const entry of subs) {
    const sub = entry?.subscription ?? entry
    if (!sub) continue
    const total = num(sub.amount_total) ?? 0
    const used = num(sub.amount_used) ?? 0
    const name = planTitle[sub.plan_id] || "Subscription"
    titles.push(name)
    if (total > 0) {
      out.windows.push({
        name,
        used: pct(used, total),
        display: `${money(used)} / ${money(total)}`,
        ...(iso(sub.next_reset_time) ? { resetsAt: iso(sub.next_reset_time) } : {}),
      })
    } else {
      out.windows.push({ name, used: 0, display: "Unlimited" })
    }
    const end = iso(sub.end_time)
    if (end && (!until || Date.parse(end) < Date.parse(until))) until = end
  }
  if (titles.length) out.plan = [...new Set(titles)].join(", ")
  else if (typeof self.group === "string" && self.group) out.plan = self.group
  if (until) out.until = until
  // A wallet has no cap, so it is not a window: magpie would draw it as a
  // "100% left" bar, which a balance-based site never has. Only `balance` is
  // reported then.

  return out
}


// keyUsage reads the relay key's own remaining quota. New API's
// GET /api/usage/token accepts the sk- key; a system access token is not
// required. A site that does not have the route leaves the account unnamed
// beyond the label the caller already has.
async function keyUsage(base, key) {
  const status = (await httpJson(base, "/api/status", { markSignIn: false }))?.data ?? {}
  const perUnit = num(status.quota_per_unit) > 0 ? status.quota_per_unit : 500000
  const rawSymbol = typeof status.custom_currency_symbol === "string" ? status.custom_currency_symbol : ""
  const symbol = rawSymbol && rawSymbol !== "¤" ? rawSymbol : "$"
  const money = (units) => symbol + (Math.round((units / perUnit) * 100) / 100).toFixed(2)
  let data
  try {
    data = await httpJson(base, "/api/usage/token/", { token: key, markSignIn: false })
  } catch {
    data = await httpJson(base, "/api/usage/token", { token: key, markSignIn: false })
  }
  const d = data?.data && typeof data.data === "object" ? data.data : data
  if (!d || typeof d !== "object") return {}
  const out = {}
  if (d.unlimited_quota === true) out.plan = "Unlimited"
  else if (num(d.total_available) !== undefined) out.balance = money(d.total_available)
  if (num(d.expires_at) > 0) out.until = iso(d.expires_at)
  return out
}

// =============================================================================
// the sites in the plugin's options
// =============================================================================

// stringList reads an array of strings (model ids or /regex/) from options.
function stringList(v) {
  return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : []
}

// modelAllowed says whether a model id passes a site's allow/deny lists. A
// pattern written /like-this/ is a regular expression; anything else is an
// exact id or a trailing-* prefix.
// patternHit matches a model id against one pattern: /like-this/ is a regular
// expression, a trailing * is a prefix, anything else is an exact id.
function patternHit(pat, id) {
  if (typeof pat !== "string" || !pat) return false
  if (pat.startsWith("/") && pat.endsWith("/") && pat.length > 2) {
    try {
      return new RegExp(pat.slice(1, -1), "i").test(id)
    } catch {
      return false
    }
  }
  if (pat.endsWith("*")) return id.toLowerCase().startsWith(pat.slice(0, -1).toLowerCase())
  return id === pat
}

function modelAllowed(id, allow, deny) {
  if (deny?.length && deny.some((pat) => patternHit(pat, id))) return false
  if (allow?.length) return allow.some((pat) => patternHit(pat, id))
  return true
}

// protocolsOf keeps only entries whose value names a known endpoint or SDK
// package. A bad entry is dropped rather than applied, and reported once.
function protocolsOf(value, why) {
  if (value == null) return
  if (typeof value !== "object" || Array.isArray(value)) {
    why && why("protocols must be an object of pattern → endpoint")
    return
  }
  const out = {}
  for (const [pat, npm] of Object.entries(value)) {
    if (typeof pat !== "string" || !pat.trim()) continue
    if (!resolveNpm(npm)) {
      why && why(`protocols["${pat}"] is not a known endpoint; left out`)
      continue
    }
    out[pat.trim()] = typeof npm === "string" ? npm.trim() : npm
  }
  return Object.keys(out).length ? out : undefined
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/

function slug(base) {
  return hostOf(base).toLowerCase().replace(/:\d+$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)
}

function sitesOf(options, tell) {
  const list = Array.isArray(options?.sites) ? options.sites : []
  const out = []
  const seen = new Set([ID])
  for (const [i, s] of list.entries()) {
    const why = (m) => tell && console.error(`magpie-newapi: options.sites[${i}] left out: ${m}`)
    // a site may pin its address or leave it to each sign-in; with no address
    // an explicit id is required
    const hasURL = typeof s?.url === "string" && s.url.trim() !== ""
    if (hasURL) {
      const bad = checkURL(s.url)
      if (bad) {
        why(bad)
        continue
      }
    }
    const base = hasURL ? root(s.url) : undefined
    const id = typeof s.id === "string" && s.id.trim() ? s.id.trim() : base ? slug(base) : ""
    if (!id) {
      why("no id, and no url to derive one from")
      continue
    }
    if (!ID_RE.test(id)) {
      why(`id "${id}": lower-case letters, digits, - and _, at most 40`)
      continue
    }
    if (seen.has(id)) {
      why(`id "${id}" is taken`)
      continue
    }
    if (out.length === SLOTS) {
      why(`only ${SLOTS} sites can be providers`)
      continue
    }
    seen.add(id)
    const name = typeof s.name === "string" && s.name.trim() ? s.name.trim() : id
    // optional model filters: a site may expose only a subset (a "model
    // combination"), either an allow list or a deny list
    const models = stringList(s.models)
    const exclude = stringList(s.exclude ?? s.excludeModels)
    // per-site protocol override; falls back to the plugin-wide options.protocols
    const protocols = protocolsOf(s.protocols, why) ?? protocolsOf(options?.protocols, why)
    out.push({ id, name, base, models, exclude, protocols })
  }
  return out
}

// =============================================================================
// the plugin
// =============================================================================

const NAME_PROMPT = {
  type: "text",
  key: "name",
  message: "Instance name (optional; empty uses the site's host and the key's end)",
  placeholder: "",
}

const REGION_PROMPT = (site) =>
  site?.base
    ? []
    : [{ type: "text", key: "baseURL", message: "New API address", placeholder: "https://api.example.com", validate: checkURL }]

// hooks are one provider's: id, with its site fixed (a site from the options)
// or each account's own (the "newapi" provider's, asked at sign-in).
//
// One sign-in is one complete instance: a base URL, a relay API key (auth.key),
// and optionally a system access token that only reads the dashboard so the
// balance / subscription can be shown. Several such instances pool under the
// one provider and jointly serve the same models.
// PLACEHOLDER is the model id config offers before an account has listed any,
// so the map is never empty; provider.models drops it as soon as it has real
// models to give.
const PLACEHOLDER = "newapi-placeholder"

function placeholderModel(base) {
  return { id: PLACEHOLDER, name: PLACEHOLDER, api: { npm: CHAT, url: base ? base + "/v1" : "https://example.com/v1" } }
}


// sitePricing reads the relay's public price table. A miss is cached too, so
// a site without /api/pricing is not asked on every model refresh.
const pricingCache = new Map()
async function sitePricing(base, key) {
  const hit = pricingCache.get(base)
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit
  const empty = { at: Date.now(), models: new Map() }
  try {
    const status = (await httpJson(base, "/api/status", { markSignIn: false }))?.data ?? {}
    const perUnit = num(status.quota_per_unit) > 0 ? status.quota_per_unit : 500000
    let body
    try {
      body = await httpJson(base, "/api/pricing", { markSignIn: false })
    } catch (e) {
      if (!key) throw e
      body = await httpJson(base, "/api/pricing", { token: key, markSignIn: false })
    }
    const models = new Map()
    for (const row of pricingRows(body)) {
      const id = row?.model_name || row?.model || row?.id
      const price = priceOf(row, perUnit)
      if (typeof id === "string" && id && price) models.set(id, price)
    }
    const got = { at: Date.now(), models }
    pricingCache.set(base, got)
    return got
  } catch {
    pricingCache.set(base, empty)
    return empty
  }
}

// GROK_CONV is the header xAI uses to keep a prompt cache on one conversation.
// magpie tells chat.headers the session and strips its own conversation header
// before the request leaves, so the plugin has to put the id back.
const GROK_CONV = "x-grok-conv-id"
function grokSession(input) {
  const session = String(input?.sessionID ?? "").trim()
  const model = input?.model?.id ?? input?.model?.api?.id ?? ""
  if (!session || !isGrok(model)) return ""
  return session.slice(0, 128)
}
function chatHeaders(input, output) {
  const session = grokSession(input)
  if (!session) return
  output.headers ??= {}
  output.headers[GROK_CONV] = session
}
function withGrokCache(bodyText, conv) {
  if (!conv || typeof bodyText !== "string" || !bodyText) return bodyText
  let body
  try {
    body = JSON.parse(bodyText)
  } catch {
    return bodyText
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || !isGrok(body.model) || body.prompt_cache_key) return bodyText
  body.prompt_cache_key = conv
  return JSON.stringify(body)
}
function cacheFetch(inner = globalThis.fetch) {
  return async (url, init = {}) => {
    const headers = new Headers(init?.headers ?? {})
    const conv = headers.get(GROK_CONV)
    let body = init?.body
    if (conv && typeof body === "string" && /\/responses(?:\?|$)/.test(String(url))) body = withGrokCache(body, conv)
    return inner(url, { ...init, body })
  }
}

function hooks(client, id, site) {
  const baseOf = (auth) => site?.base ?? root(auth?.metadata?.baseURL)

  return {
    "chat.headers": chatHeaders,
    // The name the provider row shows. Without this magpie falls back to the
    // provider id, and the row cannot be renamed in the app.
    //
    // magpie's community check also requires a config to carry `npm` and a
    // non-empty `models`, while this plugin's models come from the accounts.
    // So the map repeats whatever the last account listed, and a single
    // placeholder stands in until one has: provider.models then replaces it
    // with the real list on the next refresh.
    async config(config) {
      config.provider ??= {}
      const was = config.provider[id] ?? {}
      const kept = Object.fromEntries(Object.entries(was.models ?? {}).filter(([k]) => k !== PLACEHOLDER && !isProtocolAnchor(k)))
      config.provider[id] = {
        ...was,
        name: site?.name ?? "New API",
        npm: was.npm || CHAT,
        models: Object.keys(kept).length ? kept : { [PLACEHOLDER]: placeholderModel(baseOf) },
      }
    },
    auth: {
      provider: id,
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        const base = baseOf(auth)
        if (!base) return {}
        await named(client, id, auth, base)
        // Bearer for chat / responses, x-api-key for messages: New API's relay
        // accepts either
        return { baseURL: base + "/v1", apiKey: auth.key, fetch: cacheFetch() }
      },
      // One sign-in collects, in this order: base URL, API key, optional
      // system access token (balance only), optional user id.
      //
      // It is an oauth method with an auto callback, not an api method, because
      // an api method always asks its key box *after* the prompts; this way the
      // key is asked in the natural place, and the plugin can validate it and
      // the access token before saving anything.
      methods: [
        {
          type: "oauth",
          label: site ? `${site.name} API key` : "New API API key",
          prompts: [
            ...REGION_PROMPT(site),
            { type: "password", key: "apiKey", message: "API key (sk-…)", placeholder: "sk-…" },
            {
              type: "password",
              key: "accessToken",
              message: "System access token for balance / subscription (optional)",
              placeholder: "nap_… or a legacy token; empty skips balance",
            },
            {
              type: "text",
              key: "userId",
              message: "User id (only needed for a legacy access token)",
              placeholder: "e.g. 42",
              condition: (i) => !!(i?.accessToken && i.accessToken.trim()),
            },
          ],
          async authorize(inputs) {
            return {
              url: "",
              instructions: "",
              method: "auto",
              async callback() {
                const base = site?.base ?? root(inputs?.baseURL)
                if (!base) return { type: "failed", error: "No New API address given" }
                const apiKey = String(inputs?.apiKey ?? "").trim()
                if (!apiKey) return { type: "failed", error: "No API key given" }
                const accessToken = String(inputs?.accessToken ?? "").trim()
                const userId = String(inputs?.userId ?? "").trim() || undefined

                // validate the relay key by listing its models
                let listed
                try {
                  listed = await fetchModels(base, apiKey)
                } catch (e) {
                  return { type: "failed", error: `The API key did not work: ${String(e?.message ?? e).slice(0, 300)}` }
                }
                // validate the optional balance token against the dashboard
                let user
                if (accessToken) {
                  try {
                    user = (await httpJson(base, "/api/user/self", { token: accessToken, userId, markSignIn: false }))?.data
                  } catch (e) {
                    return { type: "failed", error: `The access token did not work: ${String(e?.message ?? e).slice(0, 300)}` }
                  }
                }
                const metadata = {
                  baseURL: site?.base ? undefined : base,
                  balanceToken: accessToken || undefined,
                  userId,
                }
                const name = user?.username || hostOf(base) + " …" + apiKey.slice(-4)
                return { type: "success", key: apiKey, metadata, accountId: name }
              },
            }
          },
        },
      ],
      // magpie's: the wallet balance. A system access token also reads
      // subscriptions; without one, the relay key's own /api/usage/token is used.
      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api") return { error: "not signed in" }
        const base = baseOf(auth)
        if (!base) return { error: "No New API address saved with this key; sign in again" }
        const user = label(auth, base)
        await named(client, id, auth, base)
        if (!balanceTokenOf(auth)) {
          try {
            return { user, ...(await keyUsage(base, auth.key)) }
          } catch {
            return { user }
          }
        }
        try {
          return { user, ...(await usageOf(client, id, auth, base)) }
        } catch (e) {
          return { user, error: String(e?.message ?? e), windows: [], ...(e?.signIn ? { signIn: e.signIn } : {}) }
        }
      },
    },
    provider: {
      id,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "api" || !auth.key) return provider.models
        const base = baseOf(auth)
        if (!base) return provider.models
        await named(client, id, auth, base)
        try {
          const listed = await fetchModels(base, auth.key)
          if (!listed || !Object.keys(listed).length) return provider.models
          const known = await knownModels()
          const priced = await sitePricing(base, auth.key)
          const out = {}
          delete provider?.models?.[PLACEHOLDER]
          for (const m of Object.values(listed)) {
            if (!isChatModel(m)) continue
            if (!modelAllowed(m.id, site?.models, site?.exclude)) continue
            const price = priced.models.get(m.id) ?? priced.models.get(String(m.id).split(/[/:]/).filter(Boolean).pop())
            out[m.id] = runtimeModel(m, base + "/v1", id, knownFor(known, m.id), provider?.models?.[m.id], npmFor(m, site?.protocols), price)
          }
          if (!Object.keys(out).length) return provider.models
          return withProtocolAnchors(out, base + "/v1", id)
        } catch (e) {
          if (e?.signIn) throw e
          return provider.models
        }
      },
    },
  }
}

// The provider a plugin function offers: its own site when the options list
// one at that slot, else the first site, else the ad-hoc "newapi" provider
// (whose sign-ins each carry their own address).
//
// Every exported function must return a provider, because magpie's community
// check requires each one to have an auth hook. An unconfigured slot therefore
// offers the same provider as the first, and magpie merges providers by id, so
// no empty rows appear.
function offered(sites, i) {
  return sites[i] ?? sites[0] ?? null
}

function providerFor(client, sites, i, protocols) {
  const site = offered(sites, i)
  // the default provider has no site of its own; it still honours a plugin-wide
  // protocols map, so a single-provider install can force an endpoint too
  const withProtocols = site ? site : protocols ? { protocols } : null
  return hooks(client, site?.id ?? ID, withProtocols)
}

export async function NewapiPlugin({ client } = {}, options) {
  return providerFor(client, sitesOf(options, false), 0, protocolsOf(options?.protocols))
}

const slot = (i) => async ({ client } = {}, options) => {
  return providerFor(client, sitesOf(options, i === 0), i, protocolsOf(options?.protocols))
}

export const NewapiSite1 = slot(0)
export const NewapiSite2 = slot(1)
export const NewapiSite3 = slot(2)
export const NewapiSite4 = slot(3)
export const NewapiSite5 = slot(4)
export const NewapiSite6 = slot(5)

// _internal is what the tests reach into; it is not a plugin.
export const _internal = {
  ID,
  root,
  checkURL,
  hostOf,
  label,
  npmOf,
  isGrok,
  thinks,
  seesImage,
  seesPdf,
  priceOf,
  withGrokCache,
  knownFor,
  canonEndpoints,
  npmFor,
  protocolOverride,
  isChatModel,
  isProtocolAnchor,
  protocolAnchor,
  withProtocolAnchors,
  runtimeModel,
  fetchModels,
  usageOf,
  balanceTokenOf,
  sitesOf,
  modelAllowed,
}
