import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

const PORT = Number(process.env.PORT || 3099)
const ROOT = process.cwd()
const PUBLIC_DIR = join(ROOT, 'public')
const DATA_DIR = join(ROOT, 'data')
const CONFIG_PATH = join(DATA_DIR, 'config.json')
const HEARTBEAT_MAX_ATTEMPTS = 2
const HEARTBEAT_RETRY_DELAY_MS = 500

const DEFAULT_CONFIG = {
  apiBaseUrl: 'https://integrate.api.nvidia.com/v1',
  apiKey: '',
  buildCatalogUrl: 'https://build.nvidia.com/models?filters=publisher%3Amistralai&orderBy=dateCreated%3ADESC',
  models: [],
  excludePatterns: '',
  preferCatalogOrder: true,
  prompt: '请只回复 PONG，用于模型可访问性检测。',
  expectedText: '',
  intervalSeconds: 300,
  timeoutSeconds: 30,
  temperature: 0,
  maxTokens: 64,
  notifyOnFailure: true,
  notifyOnRecovery: true,
  notifyOnEveryFailure: false,
  consecutiveFailureThreshold: 1
}

const state = {
  config: { ...DEFAULT_CONFIG },
  running: false,
  timer: null,
  checking: false,
  lastRunAt: null,
  nextRunAt: null,
  results: {},
  heartbeatResults: {},
  events: [],
  clients: new Set()
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
}

function json(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body)
  })
  res.end(body)
}

function text(res, status, data, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store' })
  res.end(data)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function splitModelText(value) {
  return String(value || '')
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function normalizeConfig(input) {
  const next = { ...DEFAULT_CONFIG, ...input }
  next.apiBaseUrl = String(next.apiBaseUrl || '').trim().replace(/\/+$/, '')
  next.apiKey = String(next.apiKey || '').trim()
  next.buildCatalogUrl = String(next.buildCatalogUrl || '').trim()
  next.models = Array.isArray(next.models) ? next.models.map((m) => String(m).trim()).filter(Boolean) : splitModelText(next.models)
  next.excludePatterns = String(next.excludePatterns || '')
  next.preferCatalogOrder = Boolean(next.preferCatalogOrder)
  next.prompt = String(next.prompt || DEFAULT_CONFIG.prompt)
  next.expectedText = String(next.expectedText || '').trim()
  next.intervalSeconds = Math.max(15, Number(next.intervalSeconds) || DEFAULT_CONFIG.intervalSeconds)
  next.timeoutSeconds = Math.max(5, Number(next.timeoutSeconds) || DEFAULT_CONFIG.timeoutSeconds)
  next.temperature = Number(next.temperature) || 0
  next.maxTokens = Math.max(1, Number(next.maxTokens) || DEFAULT_CONFIG.maxTokens)
  next.consecutiveFailureThreshold = Math.max(1, Number(next.consecutiveFailureThreshold) || 1)
  next.notifyOnFailure = Boolean(next.notifyOnFailure)
  next.notifyOnRecovery = Boolean(next.notifyOnRecovery)
  next.notifyOnEveryFailure = Boolean(next.notifyOnEveryFailure)
  return next
}

async function loadConfig() {
  if (!existsSync(CONFIG_PATH)) return
  const raw = await readFile(CONFIG_PATH, 'utf8')
  state.config = normalizeConfig(JSON.parse(raw))
}

async function saveConfig(config) {
  await mkdir(DATA_DIR, { recursive: true })
  state.config = normalizeConfig(config)
  await writeFile(CONFIG_PATH, JSON.stringify(state.config, null, 2), 'utf8')
  return state.config
}

function apiUrl(path) {
  return `${state.config.apiBaseUrl}${path}`
}

function authHeaders() {
  if (!state.config.apiKey) return {}
  return { authorization: `Bearer ${state.config.apiKey}` }
}

function publicStatus() {
  return {
    running: state.running,
    checking: state.checking,
    lastRunAt: state.lastRunAt,
    nextRunAt: state.nextRunAt,
    results: Object.values(state.results),
    heartbeatResults: Object.values(state.heartbeatResults),
    events: state.events.slice(-100)
  }
}

function publish(type, payload) {
  const event = { id: Date.now(), time: new Date().toISOString(), type, payload }
  state.events.push(event)
  state.events = state.events.slice(-200)
  for (const client of state.clients) {
    client.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`)
  }
}

function escapePsSingleQuoted(value) {
  return String(value).replaceAll("'", "''")
}

function notifyDesktop(title, message) {
  if (process.platform !== 'win32') return
  const ps = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Information
$n.BalloonTipTitle = '${escapePsSingleQuoted(title)}'
$n.BalloonTipText = '${escapePsSingleQuoted(message)}'
$n.Visible = $true
$n.ShowBalloonTip(5000)
Start-Sleep -Milliseconds 5500
$n.Dispose()
`
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
    windowsHide: true,
    stdio: 'ignore'
  })
  child.unref()
}

function shouldNotifyFailure(previous, current) {
  if (!state.config.notifyOnFailure) return false
  if (current.consecutiveFailures < state.config.consecutiveFailureThreshold) return false
  if (state.config.notifyOnEveryFailure) return true
  return !previous || previous.ok === true || previous.consecutiveFailures < state.config.consecutiveFailureThreshold
}

function shouldNotifyRecovery(previous, current) {
  return state.config.notifyOnRecovery && current.ok && previous && previous.ok === false
}

function getApiErrorMessage(data, raw) {
  return (
    data?.error?.message ||
    data?.error?.code ||
    data?.message ||
    data?.detail ||
    String(raw || '').trim() ||
    ''
  )
}

function safeSnippet(value, maxLength = 1000) {
  const text = String(value || '').trim()
  if (text.length <= maxLength) return text
  return `${text.slice(0, maxLength)}...`
}

function explainHttpStatus(status, scope) {
  const target = scope === 'models' ? '模型列表接口' : '模型回复接口'
  if (status === 400) {
    return {
      failureType: '请求参数错误',
      explanation: `${target}拒绝了请求。常见原因是请求体格式、模型 ID、max_tokens、temperature 或消息格式不符合 NIM 要求。`,
      suggestion: '检查 API 地址、模型 ID、检测语句和请求参数；如果是非聊天模型，不要用 chat/completions 检测。'
    }
  }
  if (status === 401) {
    return {
      failureType: '认证失败',
      explanation: 'API 密钥缺失、无效、过期，或 Authorization 头没有被服务端接受。',
      suggestion: '重新填写 NVIDIA API Key，并确认密钥前后没有空格。'
    }
  }
  if (status === 403) {
    return {
      failureType: '权限不足',
      explanation: '密钥有效，但当前账号或密钥没有权限访问这个模型、区域、端点或服务条款未满足。',
      suggestion: '在 NVIDIA Build 页面确认该模型是否可用、是否需要登录/申请权限，或换一个 Free Endpoint 模型测试。'
    }
  }
  if (status === 404) {
    return {
      failureType: '地址或模型不存在',
      explanation: 'API 路径或模型 ID 没有被 NIM 识别。常见原因是 API 地址写错，或模型列表和当前 endpoint 不匹配。',
      suggestion: '确认 API 地址是 https://integrate.api.nvidia.com/v1，并重新获取模型列表。'
    }
  }
  if (status === 408) {
    return {
      failureType: '请求超时',
      explanation: '服务端在限定时间内没有完成请求。',
      suggestion: '增大超时秒数，或稍后重试。'
    }
  }
  if (status === 413) {
    return {
      failureType: '请求过大',
      explanation: '检测语句或请求体超过服务端限制。',
      suggestion: '缩短检测语句，降低 max_tokens。'
    }
  }
  if (status === 415) {
    return {
      failureType: '内容类型不支持',
      explanation: '服务端不接受当前请求的 Content-Type 或请求格式。',
      suggestion: '保持默认 JSON 请求格式；如果接入了代理，确认代理没有改写请求头。'
    }
  }
  if (status === 422) {
    return {
      failureType: '模型能力或参数不匹配',
      explanation: '请求格式看起来合法，但模型无法处理当前参数或输入类型。常见于 embedding、rerank、ASR、TTS、视觉等非纯聊天模型。',
      suggestion: '从模型列表中排除 embed、rerank、asr、tts、vision-only 等非聊天模型，或为不同模型类型实现专用检测。'
    }
  }
  if (status === 429) {
    return {
      failureType: '限流或额度不足',
      explanation: '请求频率过高、并发过多、试用额度不足，或账号触发速率限制。',
      suggestion: '调大检测间隔，减少模型数量，或等待额度/限流恢复。'
    }
  }
  if (status === 500) {
    return {
      failureType: 'NIM 服务内部错误',
      explanation: 'NIM 服务端处理请求时发生内部错误。',
      suggestion: '稍后重试；如果持续出现，只保留该模型结果并降低检测频率。'
    }
  }
  if (status === 502) {
    return {
      failureType: '上游网关错误',
      explanation: 'NIM 网关没有从后端模型服务拿到有效响应。',
      suggestion: '稍后重试，或切换到其他模型确认是否为单模型故障。'
    }
  }
  if (status === 503) {
    return {
      failureType: '服务不可用或模型繁忙',
      explanation: '模型服务暂时不可用、正在扩缩容、过载，或该免费端点临时关闭。',
      suggestion: '稍后重试，调大检测间隔；如果长期失败，先从监控列表中排除。'
    }
  }
  if (status === 504) {
    return {
      failureType: '网关超时',
      explanation: 'NIM 网关等待后端模型响应超时。',
      suggestion: '增大超时秒数，降低 max_tokens，或稍后重试。'
    }
  }
  if (status >= 400 && status < 500) {
    return {
      failureType: '客户端请求失败',
      explanation: `${target}返回了 HTTP ${status}。通常是配置、权限、模型 ID 或请求参数问题。`,
      suggestion: '优先检查 API 地址、密钥、模型 ID 和排除规则。'
    }
  }
  if (status >= 500) {
    return {
      failureType: '服务端失败',
      explanation: `${target}返回了 HTTP ${status}。通常是 NIM 服务端、网关或模型后端暂时异常。`,
      suggestion: '稍后重试；如果只有某个模型失败，可以临时排除该模型。'
    }
  }
  return {
    failureType: '未知 HTTP 失败',
    explanation: `${target}返回了 HTTP ${status}。`,
    suggestion: '查看原始错误，并对照 NVIDIA Build 页面确认模型状态。'
  }
}

function makeHttpError(response, data, raw, scope) {
  const detail = explainHttpStatus(response.status, scope)
  const message = getApiErrorMessage(data, raw) || `HTTP ${response.status}`
  const error = new Error(message)
  error.statusCode = response.status
  error.statusText = response.statusText || ''
  error.failureType = detail.failureType
  error.explanation = detail.explanation
  error.suggestion = detail.suggestion
  error.rawError = safeSnippet(raw)
  return error
}

function normalizeFailure(error) {
  if (error?.statusCode) {
    return {
      statusCode: error.statusCode,
      statusText: error.statusText || '',
      failureType: error.failureType || 'HTTP 请求失败',
      explanation: error.explanation || error.message || '',
      suggestion: error.suggestion || '',
      rawError: error.rawError || '',
      message: error.message || ''
    }
  }

  if (error?.name === 'AbortError') {
    return {
      statusCode: null,
      statusText: '',
      failureType: '本地请求超时',
      explanation: '本地检测器在超时秒数内没有等到 NIM 响应。',
      suggestion: '增大超时秒数，检查网络，或降低检测频率。',
      rawError: '',
      message: '请求超时'
    }
  }

  return {
    statusCode: null,
    statusText: '',
    failureType: error?.failureType || '网络或本地连接失败',
    explanation:
      error?.explanation || '请求没有拿到 HTTP 状态码，通常是 DNS、代理、TLS、网络断开，或 API 地址无法连接。',
    suggestion: error?.suggestion || '检查 API 地址、系统代理、防火墙和网络连接。',
    rawError: error?.rawError || '',
    message: error?.message || String(error)
  }
}

function getBuildRules(rawUrl) {
  const rules = {
    publishers: [],
    query: '',
    orderBy: ''
  }
  if (!rawUrl) return rules

  let url
  try {
    url = new URL(rawUrl)
  } catch {
    return rules
  }

  const filters = url.searchParams.getAll('filters').join(',')
  for (const match of filters.matchAll(/publisher:([^,;]+)/gi)) {
    const publisher = normalizePublisher(match[1])
    if (publisher) rules.publishers.push(publisher)
  }

  const pathParts = url.pathname.split('/').filter(Boolean)
  if (pathParts.length === 1 && pathParts[0] !== 'models') {
    const publisher = normalizePublisher(pathParts[0])
    if (publisher) rules.publishers.push(publisher)
  }

  rules.publishers = [...new Set(rules.publishers)]
  rules.query = String(url.searchParams.get('q') || '').trim().toLowerCase()
  rules.orderBy = String(url.searchParams.get('orderBy') || '').trim()
  return rules
}

function normalizePublisher(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replaceAll('%20', '')
    .replace(/\s+/g, '')
    .replace(/[^a-z0-9-]/g, '')
}

function compileExcludeRules(value) {
  const rules = []
  for (const rawLine of String(value || '').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue

    const regexMatch = line.match(/^\/(.+)\/([a-z]*)$/i)
    if (regexMatch) {
      try {
        rules.push({ type: 'regex', value: new RegExp(regexMatch[1], regexMatch[2]) })
        continue
      } catch {
        rules.push({ type: 'text', value: line.toLowerCase() })
        continue
      }
    }

    if (line.includes('*')) {
      const escaped = line
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*')
      rules.push({ type: 'regex', value: new RegExp(`^${escaped}$`, 'i') })
      continue
    }

    rules.push({ type: 'text', value: line.toLowerCase() })
  }
  return rules
}

function isExcluded(model, rules) {
  const lower = model.toLowerCase()
  return rules.some((rule) => {
    if (rule.type === 'regex') return rule.value.test(model)
    return lower.includes(rule.value)
  })
}

function filterByBuildRules(models, rules) {
  return models.filter((model) => {
    const lower = model.toLowerCase()
    if (rules.publishers.length && !rules.publishers.some((publisher) => lower.startsWith(`${publisher}/`))) {
      return false
    }
    if (rules.query && !lower.includes(rules.query)) {
      return false
    }
    return true
  })
}

function dedupe(items) {
  return [...new Set(items.filter(Boolean))]
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchApiModels() {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), state.config.timeoutSeconds * 1000)
  try {
    const response = await fetch(apiUrl('/models'), {
      headers: {
        accept: 'application/json',
        ...authHeaders()
      },
      signal: controller.signal
    })
    const raw = await response.text()
    let data = {}
    try {
      data = raw ? JSON.parse(raw) : {}
    } catch {
      data = { raw }
    }
    if (!response.ok) {
      throw makeHttpError(response, data, raw, 'models')
    }
    return Array.isArray(data.data) ? data.data.map((m) => m.id).filter(Boolean) : []
  } finally {
    clearTimeout(timer)
  }
}

async function fetchBuildCatalogModels(rawUrl) {
  if (!rawUrl) return []

  let url
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('NVIDIA Build 地址无效')
  }
  if (url.protocol !== 'https:' || url.hostname !== 'build.nvidia.com') {
    throw new Error('只支持 https://build.nvidia.com 地址')
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), state.config.timeoutSeconds * 1000)
  try {
    const response = await fetch(url, {
      headers: {
        accept: 'text/html,application/xhtml+xml,application/json',
        'user-agent': 'NVIDIANIM/0.1 local model monitor'
      },
      signal: controller.signal
    })
    if (!response.ok) throw new Error(`NVIDIA Build HTTP ${response.status}`)
    const html = await response.text()
    const rules = getBuildRules(rawUrl)
    const found = []

    for (const match of html.matchAll(/\b([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9._-]{2,})\b/gi)) {
      const publisher = normalizePublisher(match[1])
      const name = match[2].toLowerCase()
      if (!publisher || !name) continue
      if (['models', 'modelcard', 'nim', 'api', 'deploy', 'experience'].includes(name)) continue
      if (rules.publishers.length && !rules.publishers.includes(publisher)) continue
      found.push(`${publisher}/${name}`)
    }

    return dedupe(found)
  } finally {
    clearTimeout(timer)
  }
}

function mergeCatalogAndApi(apiModels, catalogModels) {
  if (!catalogModels.length) return apiModels
  const apiSet = new Set(apiModels)
  const ordered = catalogModels.filter((model) => apiSet.has(model))
  if (ordered.length) return ordered
  return catalogModels
}

async function buildModelList() {
  const rules = getBuildRules(state.config.buildCatalogUrl)
  const excludeRules = compileExcludeRules(state.config.excludePatterns)
  const meta = {
    source: 'api',
    apiCount: 0,
    catalogCount: 0,
    beforeExcludeCount: 0,
    excludedCount: 0,
    warnings: [],
    buildRules: rules
  }

  let apiModels = []
  let catalogModels = []

  try {
    apiModels = await fetchApiModels()
    meta.apiCount = apiModels.length
  } catch (error) {
    meta.warnings.push(`NIM API 模型列表获取失败: ${error.message || String(error)}`)
  }

  if (state.config.buildCatalogUrl) {
    try {
      catalogModels = await fetchBuildCatalogModels(state.config.buildCatalogUrl)
      meta.catalogCount = catalogModels.length
    } catch (error) {
      meta.warnings.push(`NVIDIA Build 目录获取失败: ${error.message || String(error)}`)
    }
  }

  let models = apiModels.length ? apiModels : catalogModels
  models = filterByBuildRules(models, rules)

  if (state.config.preferCatalogOrder && catalogModels.length && apiModels.length) {
    models = mergeCatalogAndApi(models, catalogModels)
  }

  meta.beforeExcludeCount = models.length
  models = models.filter((model) => !isExcluded(model, excludeRules))
  meta.excludedCount = meta.beforeExcludeCount - models.length
  meta.source = catalogModels.length ? 'api+catalog' : 'api'

  return {
    models: dedupe(models),
    meta
  }
}

function extractReply(data) {
  const choice = data?.choices?.[0]
  if (typeof choice?.message?.content === 'string') return choice.message.content
  if (Array.isArray(choice?.message?.content)) {
    return choice.message.content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('')
      .trim()
  }
  if (typeof choice?.text === 'string') return choice.text
  return ''
}

async function checkModel(model, options = {}) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), state.config.timeoutSeconds * 1000)
  const prompt = options.prompt ?? state.config.prompt
  const maxTokens = options.maxTokens ?? state.config.maxTokens
  const expectedText = options.expectedText ?? state.config.expectedText

  try {
    const response = await fetch(apiUrl('/chat/completions'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...authHeaders()
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: state.config.temperature,
        max_tokens: maxTokens,
        stream: false
      }),
      signal: controller.signal
    })
    const raw = await response.text()
    let data = {}
    try {
      data = raw ? JSON.parse(raw) : {}
    } catch {
      data = { raw }
    }

    if (!response.ok) throw makeHttpError(response, data, raw, 'chat')

    const reply = extractReply(data)
    const expected = expectedText
    const matched = expected ? reply.includes(expected) : Boolean(reply)
    if (!matched) {
      const message = expected ? `回复未包含期望文本: ${expected}` : '模型返回了空回复'
      const error = new Error(message)
      error.failureType = '回复校验失败'
      error.explanation = 'NIM 请求成功返回，但模型回复没有满足检测条件。'
      error.suggestion = '检查检测语句和期望包含文本；建议让模型只回复一个固定短词，例如 PONG。'
      throw error
    }

    return {
      model,
      ok: true,
      statusCode: response.status,
      statusText: response.statusText || '',
      failureType: '',
      explanation: '',
      suggestion: '',
      rawError: '',
      latencyMs: Date.now() - started,
      reply,
      error: '',
      checkedAt: new Date().toISOString()
    }
  } catch (error) {
    const failure = normalizeFailure(error)
    return {
      model,
      ok: false,
      statusCode: failure.statusCode,
      statusText: failure.statusText,
      failureType: failure.failureType,
      explanation: failure.explanation,
      suggestion: failure.suggestion,
      rawError: failure.rawError,
      latencyMs: Date.now() - started,
      reply: '',
      error: failure.message,
      checkedAt: new Date().toISOString()
    }
  } finally {
    clearTimeout(timer)
  }
}

async function runHeartbeatChecks() {
  if (state.checking) return publicStatus()
  if (!state.config.apiBaseUrl) throw new Error('请先填写 API 地址')
  if (!state.config.models.length) throw new Error('请先填写或获取模型列表')

  state.checking = true
  publish('heartbeat-start', publicStatus())

  for (const model of state.config.models) {
    let failureCount = 0
    let finalResult = null

    for (let attempt = 1; attempt <= HEARTBEAT_MAX_ATTEMPTS; attempt++) {
      const result = await checkModel(model, {
        prompt: '请只回复 PONG。',
        maxTokens: Math.min(state.config.maxTokens, 16),
        expectedText: ''
      })

      failureCount = result.ok ? 0 : failureCount + 1
      finalResult = {
        ...result,
        attempt,
        maxAttempts: HEARTBEAT_MAX_ATTEMPTS,
        retryDelayMs: HEARTBEAT_RETRY_DELAY_MS,
        consecutiveFailures: failureCount,
        blocked: failureCount >= HEARTBEAT_MAX_ATTEMPTS,
        heartbeatCheckedAt: new Date().toISOString()
      }

      state.heartbeatResults[model] = finalResult
      publish('heartbeat-result', finalResult)

      if (result.ok || finalResult.blocked) break
      await sleep(HEARTBEAT_RETRY_DELAY_MS)
    }
  }

  state.checking = false
  publish('heartbeat-complete', publicStatus())
  return publicStatus()
}

async function runChecks() {
  if (state.checking) return publicStatus()
  if (!state.config.apiBaseUrl) throw new Error('请先填写 API 地址')
  if (!state.config.models.length) throw new Error('请先填写或获取模型列表')

  state.checking = true
  state.lastRunAt = new Date().toISOString()
  publish('run-start', publicStatus())

  const blockedModels = state.config.models.filter((model) => state.heartbeatResults[model]?.blocked)
  const activeModels = state.config.models.filter((model) => !state.heartbeatResults[model]?.blocked)

  for (const model of blockedModels) {
    const previous = state.results[model]
    const current = {
      model,
      ok: false,
      skipped: true,
      statusCode: null,
      statusText: '',
      failureType: '心跳不通过',
      explanation: '该模型连续 2 次心跳检测失败，已跳过正式检测。',
      suggestion: '重新运行心跳检测；如果心跳恢复通过，该模型会重新参与正式检测。',
      rawError: state.heartbeatResults[model]?.error || '',
      latencyMs: 0,
      reply: '',
      error: '心跳不通过，已跳过正式检测',
      checkedAt: new Date().toISOString(),
      previousOk: previous?.ok ?? null,
      consecutiveFailures: previous?.consecutiveFailures || 0
    }
    state.results[model] = current
    publish('model-result', current)
  }

  for (const model of activeModels) {
    const previous = state.results[model]
    const result = await checkModel(model)
    const consecutiveFailures = result.ok ? 0 : (previous?.consecutiveFailures || 0) + 1
    const current = {
      ...result,
      previousOk: previous?.ok ?? null,
      consecutiveFailures
    }
    state.results[model] = current

    if (shouldNotifyFailure(previous, current)) {
      const code = current.statusCode ? `HTTP ${current.statusCode} ` : ''
      const msg = `${model}: ${code}${current.failureType || current.error}`
      notifyDesktop('NIM 模型检测失败', msg)
      publish('notify', { title: 'NIM 模型检测失败', message: msg, result: current })
    } else if (shouldNotifyRecovery(previous, current)) {
      const msg = `${model}: 已恢复，${current.latencyMs}ms`
      notifyDesktop('NIM 模型恢复可用', msg)
      publish('notify', { title: 'NIM 模型恢复可用', message: msg, result: current })
    }

    publish('model-result', current)
  }

  state.checking = false
  scheduleNext()
  publish('run-complete', publicStatus())
  return publicStatus()
}

function scheduleNext() {
  if (state.timer) clearTimeout(state.timer)
  state.timer = null
  state.nextRunAt = null
  if (!state.running) return
  state.nextRunAt = new Date(Date.now() + state.config.intervalSeconds * 1000).toISOString()
  state.timer = setTimeout(() => {
    runChecks().catch((error) => publish('error', { message: error.message || String(error) }))
  }, state.config.intervalSeconds * 1000)
}

async function serveStatic(req, res) {
  const url = new URL(req.url, 'http://localhost')
  const requested = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)
  const filePath = resolve(PUBLIC_DIR, `.${requested}`)
  if (!filePath.startsWith(PUBLIC_DIR)) {
    text(res, 403, 'Forbidden')
    return
  }
  try {
    const body = await readFile(filePath)
    text(res, 200, body, MIME[extname(filePath)] || 'application/octet-stream')
  } catch {
    text(res, 404, 'Not found')
  }
}

async function handleApi(req, res) {
  const url = new URL(req.url, 'http://localhost')

  if (req.method === 'GET' && url.pathname === '/api/config') {
    json(res, 200, state.config)
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/config') {
    const body = await readBody(req)
    const config = await saveConfig(body)
    scheduleNext()
    json(res, 200, config)
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/status') {
    json(res, 200, publicStatus())
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/models') {
    const body = await readBody(req)
    if (Object.keys(body).length) await saveConfig({ ...state.config, ...body })
    json(res, 200, await buildModelList())
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/run') {
    const body = await readBody(req)
    if (Object.keys(body).length) await saveConfig({ ...state.config, ...body })
    json(res, 200, await runChecks())
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/heartbeat') {
    const body = await readBody(req)
    if (Object.keys(body).length) await saveConfig({ ...state.config, ...body })
    json(res, 200, await runHeartbeatChecks())
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/start') {
    const body = await readBody(req)
    if (Object.keys(body).length) await saveConfig({ ...state.config, ...body })
    state.running = true
    scheduleNext()
    runChecks().catch((error) => publish('error', { message: error.message || String(error) }))
    json(res, 200, publicStatus())
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/stop') {
    state.running = false
    scheduleNext()
    json(res, 200, publicStatus())
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive'
    })
    res.write('\n')
    state.clients.add(res)
    req.on('close', () => state.clients.delete(res))
    return
  }

  json(res, 404, { error: 'Not found' })
}

const server = createServer((req, res) => {
  handle(req, res).catch((error) => {
    json(res, 500, { error: error.message || String(error) })
  })
})

async function handle(req, res) {
  if (req.url.startsWith('/api/')) {
    await handleApi(req, res)
  } else {
    await serveStatic(req, res)
  }
}

await loadConfig()
server.listen(PORT, '127.0.0.1', () => {
  console.log(`NIM monitor running at http://127.0.0.1:${PORT}`)
})
