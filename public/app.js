const form = document.querySelector('#configForm')
const resultsEl = document.querySelector('#results')
const runStateEl = document.querySelector('#runState')
const scheduleStateEl = document.querySelector('#scheduleState')
const catalogStateEl = document.querySelector('#catalogState')
const sortModeEl = document.querySelector('#sortMode')
const groupModeEl = document.querySelector('#groupMode')
const runBtn = document.querySelector('#runBtn')
const startBtn = document.querySelector('#startBtn')
const stopBtn = document.querySelector('#stopBtn')
const fetchModelsBtn = document.querySelector('#fetchModelsBtn')
const heartbeatBtn = document.querySelector('#heartbeatBtn')
const notifyBtn = document.querySelector('#notifyBtn')
const heartbeatListEl = document.querySelector('#heartbeatList')

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
  return data
}

function formToConfig() {
  const data = new FormData(form)
  return {
    apiBaseUrl: data.get('apiBaseUrl'),
    apiKey: data.get('apiKey'),
    buildCatalogUrl: data.get('buildCatalogUrl'),
    models: data.get('models'),
    excludePatterns: data.get('excludePatterns'),
    preferCatalogOrder: data.get('preferCatalogOrder') === 'on',
    prompt: data.get('prompt'),
    expectedText: data.get('expectedText'),
    intervalSeconds: Number(data.get('intervalSeconds')),
    timeoutSeconds: Number(data.get('timeoutSeconds')),
    maxTokens: Number(data.get('maxTokens')),
    consecutiveFailureThreshold: Number(data.get('consecutiveFailureThreshold')),
    notifyOnFailure: data.get('notifyOnFailure') === 'on',
    notifyOnRecovery: data.get('notifyOnRecovery') === 'on',
    notifyOnEveryFailure: data.get('notifyOnEveryFailure') === 'on'
  }
}

function setConfig(config) {
  form.apiBaseUrl.value = config.apiBaseUrl || ''
  form.apiKey.value = config.apiKey || ''
  form.buildCatalogUrl.value = config.buildCatalogUrl || ''
  form.models.value = (config.models || []).join('\n')
  form.excludePatterns.value = config.excludePatterns || ''
  form.preferCatalogOrder.checked = Boolean(config.preferCatalogOrder)
  form.prompt.value = config.prompt || ''
  form.expectedText.value = config.expectedText || ''
  form.intervalSeconds.value = config.intervalSeconds || 300
  form.timeoutSeconds.value = config.timeoutSeconds || 30
  form.maxTokens.value = config.maxTokens || 64
  form.consecutiveFailureThreshold.value = config.consecutiveFailureThreshold || 1
  form.notifyOnFailure.checked = Boolean(config.notifyOnFailure)
  form.notifyOnRecovery.checked = Boolean(config.notifyOnRecovery)
  form.notifyOnEveryFailure.checked = Boolean(config.notifyOnEveryFailure)
}

function formatTime(value) {
  if (!value) return '-'
  return new Date(value).toLocaleString()
}

function renderStatus(status) {
  runStateEl.textContent = status.checking ? '检测中' : status.running ? '定时运行中' : '未运行'
  scheduleStateEl.textContent = status.nextRunAt ? `下次: ${formatTime(status.nextRunAt)}` : ''
  renderHeartbeatList(status.heartbeatResults || [])

  const results = sortResults(status.results || [])
  if (!results.length) {
    resultsEl.innerHTML = '<p>暂无检测结果。</p>'
    return
  }

  const groups = groupResults(results)
  resultsEl.innerHTML = groups
    .map((group) => {
      const title = group.title ? `<div class="group-title">${escapeHtml(group.title)} <span>${group.items.length}</span></div>` : ''
      return `${title}${group.items.map(renderResultCard).join('')}`
    })
    .join('')
}

function getFormModels() {
  return String(form.models.value || '')
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function renderHeartbeatList(heartbeatResults) {
  const models = getFormModels()
  if (!models.length) {
    heartbeatListEl.innerHTML = ''
    return
  }

  const map = new Map((heartbeatResults || []).map((item) => [item.model, item]))
  heartbeatListEl.innerHTML = models
    .map((model) => {
      const item = map.get(model)
      const cls = item?.blocked ? 'blocked' : item?.ok ? 'passed' : item ? 'warning' : 'unknown'
      const text = item?.blocked
        ? `心跳不通过，正式检测将跳过（连续失败 ${item.consecutiveFailures || 2} 次）`
        : item?.ok
          ? `心跳通过，${item.latencyMs}ms`
          : item
            ? `心跳失败 ${item.consecutiveFailures || 1}/2，0.5 秒后重试：${item.failureType || item.error || '未知失败'}`
            : '未进行心跳检测'
      return `
        <div class="model-status ${cls}">
          <span>${escapeHtml(model)}</span>
          <strong>${escapeHtml(text)}</strong>
        </div>
      `
    })
    .join('')
}

function sortResults(results) {
  const mode = sortModeEl?.value || 'best'
  return [...results].sort((a, b) => {
    if (mode === 'name') return a.model.localeCompare(b.model)
    if (mode === 'time') return new Date(b.checkedAt || 0) - new Date(a.checkedAt || 0)
    if (mode === 'latency') return latencyValue(a) - latencyValue(b) || a.model.localeCompare(b.model)
    if (mode === 'worst') return worstScore(b) - worstScore(a) || a.model.localeCompare(b.model)
    return bestScore(b) - bestScore(a) || a.model.localeCompare(b.model)
  })
}

function latencyValue(item) {
  return item.ok ? item.latencyMs || Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER
}

function bestScore(item) {
  if (item.ok) return 1000000 - Math.min(item.latencyMs || 999999, 999999)
  if (item.skipped) return -200000
  return -100000 - (item.consecutiveFailures || 1) * 100 - (item.statusCode || 0)
}

function worstScore(item) {
  if (item.skipped) return 200000
  if (item.ok) return -Math.min(item.latencyMs || 999999, 999999)
  return 100000 + (item.consecutiveFailures || 1) * 1000 + (item.statusCode || 0)
}

function groupResults(results) {
  const mode = groupModeEl?.value || 'status'
  if (mode === 'none') return [{ title: '', items: results }]

  const map = new Map()
  for (const item of results) {
    const key = getGroupKey(item, mode)
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(item)
  }

  return [...map.entries()].map(([title, items]) => ({ title, items }))
}

function getGroupKey(item, mode) {
  if (mode === 'publisher') return item.model.includes('/') ? item.model.split('/')[0] : '未分类'
  if (mode === 'failure') return item.ok ? '可用' : item.failureType || '未知失败'
  return item.ok ? '可用' : '失败'
}

function renderResultCard(item) {
  const cls = item.ok ? 'ok' : 'fail'
  const statusText = item.ok ? '可用' : item.skipped ? '已跳过' : `失败 ${item.consecutiveFailures || 1} 次`
  const codeText = item.statusCode ? `HTTP ${item.statusCode}${item.statusText ? ` ${item.statusText}` : ''}` : '无 HTTP 状态码'
  const detail = item.ok
    ? `<pre>${escapeHtml(item.reply || '(空回复)')}</pre>`
    : `
      <div class="failure-detail">
        <div><strong>状态码</strong><span>${escapeHtml(codeText)}</span></div>
        <div><strong>失败类型</strong><span>${escapeHtml(item.failureType || '未知失败')}</span></div>
        <div><strong>具体说明</strong><span>${escapeHtml(item.explanation || item.error || '无说明')}</span></div>
        <div><strong>处理建议</strong><span>${escapeHtml(item.suggestion || '查看原始错误并检查配置。')}</span></div>
      </div>
      <pre>${escapeHtml(item.rawError || item.error || '无原始错误')}</pre>
    `

  return `
    <article class="result ${cls}">
      <div class="result-head">
        <div class="model">${escapeHtml(item.model)}</div>
        <span class="pill">${escapeHtml(statusText)}</span>
      </div>
      <div class="meta">${item.latencyMs}ms - ${formatTime(item.checkedAt)}</div>
      ${detail}
    </article>
  `
}

function renderCatalogMeta(meta, count) {
  if (!meta) {
    catalogStateEl.textContent = ''
    return
  }
  const warnings = meta.warnings?.length ? `；${meta.warnings.join('；')}` : ''
  catalogStateEl.textContent = `模型: ${count}；API: ${meta.apiCount}；Build 目录: ${meta.catalogCount}；已排除: ${meta.excludedCount}${warnings}`
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

async function refresh() {
  renderStatus(await api('/api/status'))
}

async function withButton(button, work) {
  button.disabled = true
  try {
    await work()
  } catch (error) {
    alert(error.message || String(error))
  } finally {
    button.disabled = false
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault()
  withButton(form.querySelector('button[type="submit"]'), async () => {
    const config = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify(formToConfig())
    })
    setConfig(config)
    await refresh()
  })
})

fetchModelsBtn.addEventListener('click', () => {
  withButton(fetchModelsBtn, async () => {
    const { models, meta } = await api('/api/models', {
      method: 'POST',
      body: JSON.stringify(formToConfig())
    })
    form.models.value = models.join('\n')
    renderCatalogMeta(meta, models.length)
  })
})

heartbeatBtn.addEventListener('click', () => {
  withButton(heartbeatBtn, async () => {
    renderStatus(await api('/api/heartbeat', { method: 'POST', body: JSON.stringify(formToConfig()) }))
  })
})

runBtn.addEventListener('click', () => {
  withButton(runBtn, async () => {
    renderStatus(await api('/api/run', { method: 'POST', body: JSON.stringify(formToConfig()) }))
  })
})

startBtn.addEventListener('click', () => {
  withButton(startBtn, async () => {
    renderStatus(await api('/api/start', { method: 'POST', body: JSON.stringify(formToConfig()) }))
  })
})

stopBtn.addEventListener('click', () => {
  withButton(stopBtn, async () => {
    renderStatus(await api('/api/stop', { method: 'POST' }))
  })
})

sortModeEl.addEventListener('change', refresh)
groupModeEl.addEventListener('change', refresh)

notifyBtn.addEventListener('click', async () => {
  if (!('Notification' in window)) {
    alert('当前浏览器不支持通知。')
    return
  }
  const permission = await Notification.requestPermission()
  notifyBtn.textContent = permission === 'granted' ? '浏览器通知已启用' : '启用浏览器通知'
})

const events = new EventSource('/api/events')
events.addEventListener('model-result', refresh)
events.addEventListener('heartbeat-result', refresh)
events.addEventListener('run-start', refresh)
events.addEventListener('run-complete', refresh)
events.addEventListener('heartbeat-start', refresh)
events.addEventListener('heartbeat-complete', refresh)
events.addEventListener('notify', (event) => {
  const data = JSON.parse(event.data)
  const payload = data.payload || {}
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification(payload.title || 'NIM 检测通知', { body: payload.message || '' })
  }
  refresh()
})
events.addEventListener('error', refresh)

setConfig(await api('/api/config'))
await refresh()
