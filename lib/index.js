import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { SessionId } from '@deepseek-ai/dsh-session'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import { defineTool } from '@deepseek-ai/dsh-tools'

// ─── constants ────────────────────────────────────────────────────────────
const name = 'task-orchestrator'
const inject = ['agents', 'sessions', 'tools', 'sessionPersistence', 'agentDefaultModel', 'webServer']
const SETTINGS_NS = settingsNamespace('task-orchestrator')
const MAX_TIMER_DELAY_MS = 2_147_483_647 // setTimeout ceiling
const DEFAULT_EVERY_MINUTES = 5
const RUNS_LIMIT = 50

const CRON_ALIASES = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
}

// ─── small helpers ────────────────────────────────────────────────────────
function renderThrown(error) {
  return error instanceof Error ? error.message : String(error)
}

function defaultSystemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function canonicalizeTimeZone(value) {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0) return null
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone
  } catch {
    return null
  }
}

function zonedParts(ts, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const parts = {}
  for (const part of fmt.formatToParts(new Date(ts))) parts[part.type] = part.value
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  }
}

function localToUtc(year, month, day, hour, minute, timeZone) {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0)
  let guess = targetAsUtc
  let offset = 0
  for (let i = 0; i < 8; i++) {
    const p = zonedParts(guess, timeZone)
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0)
    offset = localAsUtc - guess
    const next = targetAsUtc - offset
    if (next === guess) break
    guess = next
  }
  return guess
}

function weekdayOf(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay()
}

// ─── cron parsing ─────────────────────────────────────────────────────────
function parseEverySpec(expr) {
  const match = /^@every\s+(\d+)\s*(m|h|d)?$/i.exec(expr.trim())
  if (!match) return null
  const value = Number(match[1])
  const unit = (match[2] || 'm').toLowerCase()
  const multiplier = unit === 'm' ? 1 : unit === 'h' ? 60 : unit === 'd' ? 1440 : 0
  const everyMinutes = value * multiplier
  if (!Number.isSafeInteger(everyMinutes) || everyMinutes <= 0) return null
  return everyMinutes
}

function parseField(field, min, max) {
  const normalized = field.trim()
  if (normalized === '*') return { any: true, set: new Set() }
  const values = new Set()
  for (const piece of normalized.split(',')) {
    const slash = piece.indexOf('/')
    const rangePart = slash === -1 ? piece : piece.slice(0, slash)
    const stepPart = slash === -1 ? '1' : piece.slice(slash + 1)
    const step = Number(stepPart)
    if (!Number.isInteger(step) || step <= 0) throw new Error(`invalid cron field "${field}"`)
    let lo
    let hi
    if (rangePart === '*') {
      lo = min
      hi = max
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-')
      lo = Number(a)
      hi = Number(b)
    } else {
      lo = Number(rangePart)
      hi = lo
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
      throw new Error(`invalid cron field "${field}"`)
    }
    for (let value = lo; value <= hi; value += step) values.add(value)
  }
  if (values.size === 0) throw new Error(`invalid cron field "${field}"`)
  return { any: false, set: values }
}

function parseCronFields(expr) {
  const aliased = CRON_ALIASES[expr.trim()] ?? expr.trim()
  const fields = aliased.trim().split(/\s+/)
  if (fields.length !== 5) throw new Error('cron must be a 5-field expression (minute hour day-of-month month day-of-week) or @hourly/@daily/@weekly/@monthly')
  const minute = parseField(fields[0], 0, 59)
  const hour = parseField(fields[1], 0, 23)
  const dom = parseField(fields[2], 1, 31)
  const month = parseField(fields[3], 1, 12)
  const dow = parseField(fields[4], 0, 7)
  if (!dow.any && dow.set.has(7)) {
    dow.set.delete(7)
    dow.set.add(0)
  }
  return { minute, hour, dom, month, dow }
}

function parseCronSpec(expr) {
  const trimmed = expr.trim()
  const everyMinutes = parseEverySpec(trimmed)
  if (everyMinutes !== null) return { kind: 'every', everyMinutes }
  parseCronFields(trimmed) // throws when malformed
  return { kind: 'cron', cron: trimmed }
}

function dayMatches(domAny, domSet, dowAny, dowSet, day, dow) {
  if (domAny && dowAny) return true
  if (domAny) return dowSet.has(dow)
  if (dowAny) return domSet.has(day)
  return domSet.has(day) || dowSet.has(dow)
}

const CRON_LOOKAHEAD_DAYS = 1830 // 5 years + 1 day; covers Feb 29 and annual rules
const HOURS_0_23 = Array.from({ length: 24 }, (_, index) => index)

function firstAtLeast(list, value) {
  if (list === null) return value
  for (const item of list) {
    if (item >= value) return item
  }
  return null
}

function nextCronInstant(cronExpr, timeZone, afterMs) {
  const fields = parseCronFields(cronExpr)
  const after = Math.floor(afterMs / 60000) * 60000
  const max = after + CRON_LOOKAHEAD_DAYS * 24 * 60 * 60 * 1000

  // Fast path: a fully wildcard cron fires every minute, regardless of zone.
  if (fields.minute.any && fields.hour.any && fields.dom.any && fields.month.any && fields.dow.any) {
    return after + 60000
  }

  const minuteList = fields.minute.any ? null : [...fields.minute.set].sort((a, b) => a - b)
  const hourList = fields.hour.any ? null : [...fields.hour.set].sort((a, b) => a - b)
  const start = zonedParts(after, timeZone)

  // The first local minute that can possibly be a candidate must be strictly
  // after `after`; later days start at 00:00 local time.
  let firstHour = start.hour
  let firstMinute = start.minute + 1
  if (firstMinute === 60) {
    firstMinute = 0
    firstHour += 1
  }

  let dayCursor = start
  for (let dayIndex = 0; dayIndex < CRON_LOOKAHEAD_DAYS; dayIndex++) {
    const { year, month, day } = dayCursor
    if (fields.month.any || fields.month.set.has(month)) {
      const dow = weekdayOf(year, month, day)
      if (dayMatches(fields.dom.any, fields.dom.set, fields.dow.any, fields.dow.set, day, dow)) {
        const hourStart = dayIndex === 0 ? firstHour : 0
        const hours = hourList === null ? HOURS_0_23 : hourList
        for (const hour of hours) {
          if (hour < hourStart) continue
          const minuteStart = hour === hourStart && dayIndex === 0 ? firstMinute : 0
          const minute = firstAtLeast(minuteList, minuteStart)
          if (minute === null || minute > 59) continue
          const candidate = localToUtc(year, month, day, hour, minute, timeZone)
          if (candidate <= after || candidate >= max) continue
          const q = zonedParts(candidate, timeZone)
          if (q.year === year && q.month === month && q.day === day && q.hour === hour && q.minute === minute) {
            return candidate
          }
        }
      }
    }
    const noon = localToUtc(year, month, day, 12, 0, timeZone)
    dayCursor = zonedParts(noon + 24 * 60 * 60 * 1000, timeZone)
  }
  return null
}

function nextEveryInstant(everyMinutes, anchorMs, afterMs) {
  const interval = everyMinutes * 60 * 1000
  const anchor = Number.isFinite(anchorMs) ? anchorMs : afterMs
  if (afterMs < anchor) return anchor
  const k = Math.floor((afterMs - anchor) / interval) + 1
  return anchor + k * interval
}

function nextTaskRunAt(task, now = Date.now()) {
  if (task.enabled !== true) return null
  if (task.schedule.kind === 'every') {
    return nextEveryInstant(task.schedule.everyMinutes, task.createdAt, now)
  }
  return nextCronInstant(task.schedule.cron, task.schedule.timeZone, now)
}

// ─── task store ───────────────────────────────────────────────────────────
function taskFilePath() {
  return dshHomePath('storages', 'dsh-task-orchestrator', 'tasks.json')
}

class TaskStore {
  constructor(filePath = taskFilePath()) {
    this.filePath = filePath
    this.data = { version: 1, tasks: [], runs: [] }
    this.load()
  }

  load() {
    if (!existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (parsed && typeof parsed === 'object') {
        this.data = {
          version: 1,
          tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
          runs: Array.isArray(parsed.runs) ? parsed.runs : [],
        }
      }
    } catch (error) {
      // A corrupt store must never take the plugin down; keep the in-memory
      // empty store and let the next save overwrite the bad file.
      console.warn(`[dsh-task-orchestrator] could not read task store: ${renderThrown(error)}`)
      this.data = { version: 1, tasks: [], runs: [] }
    }
  }

  save() {
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true })
    const tmp = join(dir, `tasks.json.${process.pid}.${Date.now()}.tmp`)
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8')
    renameSync(tmp, this.filePath)
  }

  listTasks() {
    return this.data.tasks.map((task) => ({ ...task, schedule: { ...task.schedule } }))
  }

  getTask(id) {
    const task = this.data.tasks.find((candidate) => candidate.id === id)
    return task ? { ...task, schedule: { ...task.schedule } } : null
  }

  createTask(task) {
    this.data.tasks.push(task)
    this.save()
    return { ...task, schedule: { ...task.schedule } }
  }

  updateTask(id, patch) {
    const index = this.data.tasks.findIndex((candidate) => candidate.id === id)
    if (index === -1) return null
    const next = { ...this.data.tasks[index], ...patch, schedule: { ...this.data.tasks[index].schedule, ...(patch.schedule ?? {}) } }
    this.data.tasks[index] = next
    this.save()
    return { ...next, schedule: { ...next.schedule } }
  }

  deleteTask(id) {
    const index = this.data.tasks.findIndex((candidate) => candidate.id === id)
    if (index === -1) return false
    this.data.tasks.splice(index, 1)
    this.data.runs = this.data.runs.filter((run) => run.taskId !== id)
    this.save()
    return true
  }

  appendRun(run) {
    this.data.runs.push(run)
    if (this.data.runs.length > RUNS_LIMIT * 4) this.data.runs = this.data.runs.slice(-RUNS_LIMIT * 4)
    this.save()
  }

  updateRun(id, patch) {
    const index = this.data.runs.findIndex((candidate) => candidate.id === id)
    if (index === -1) return null
    this.data.runs[index] = { ...this.data.runs[index], ...patch }
    this.save()
    return this.data.runs[index]
  }

  listRuns(taskId) {
    const runs = taskId === undefined
      ? this.data.runs
      : this.data.runs.filter((run) => run.taskId === taskId)
    return runs.slice(-RUNS_LIMIT).reverse().map((run) => ({ ...run }))
  }
}

// ─── task validation ──────────────────────────────────────────────────────
function validateEveryMinutes(value) {
  if (!Number.isSafeInteger(value) || value < DEFAULT_EVERY_MINUTES) {
    return `every_minutes must be a safe integer >= ${DEFAULT_EVERY_MINUTES}`
  }
  return null
}

function normalizeTaskInput(input, defaults = {}) {
  const errors = []
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  if (name.length === 0) errors.push('name is required and must be non-empty after trimming')
  if (prompt.length === 0) errors.push('prompt is required and must be non-empty after trimming')

  const hasCron = typeof input.cron === 'string' && input.cron.trim() !== ''
  const hasEvery = input.every_minutes !== undefined && input.every_minutes !== null
  if (hasCron && hasEvery) {
    errors.push('cron and every_minutes are mutually exclusive; provide exactly one')
  } else if (!hasCron && !hasEvery) {
    errors.push('exactly one of cron or every_minutes is required')
  }

  let schedule = null
  if (hasCron) {
    try {
      schedule = parseCronSpec(input.cron)
      if (schedule.kind === 'every') {
        const everyError = validateEveryMinutes(schedule.everyMinutes)
        if (everyError) errors.push(everyError)
      }
    } catch (error) {
      errors.push(renderThrown(error))
    }
  }
  if (hasEvery) {
    const everyError = validateEveryMinutes(input.every_minutes)
    if (everyError) errors.push(everyError)
    else schedule = { kind: 'every', everyMinutes: input.every_minutes }
  }

  const timeZone = canonicalizeTimeZone(typeof input.time_zone === 'string' && input.time_zone !== '' ? input.time_zone : defaults.timeZone || defaultSystemTimeZone())
  if (timeZone === null) errors.push('time_zone must be a valid IANA time zone (e.g. Asia/Shanghai, UTC)')

  const rawCwd = typeof input.cwd === 'string' && input.cwd.trim() !== '' ? input.cwd.trim() : defaults.cwd || ''
  let cwd = rawCwd
  if (cwd !== '') {
    if (!isAbsolute(cwd)) {
      errors.push('cwd must be an absolute path')
    } else {
      try {
        if (!existsSync(cwd) || !statSync(cwd).isDirectory()) errors.push(`cwd is not an existing directory: ${cwd}`)
      } catch {
        errors.push(`cwd is not an existing directory: ${cwd}`)
      }
    }
  }

  const enabled = input.enabled === undefined ? true : input.enabled
  if (typeof enabled !== 'boolean') errors.push('enabled must be a boolean')

  const provider = input.provider === undefined || input.provider === null ? '' : input.provider
  const model = input.model === undefined || input.model === null ? '' : input.model
  if (typeof provider !== 'string') errors.push('provider must be a string')
  if (typeof model !== 'string') errors.push('model must be a string')

  if (errors.length > 0) return { ok: false, code: 'invalid_input', message: errors.join('; ') }

  return {
    ok: true,
    value: {
      name,
      prompt,
      schedule: schedule.kind === 'cron' ? { kind: 'cron', cron: schedule.cron, timeZone } : { kind: 'every', everyMinutes: schedule.everyMinutes, timeZone },
      cwd,
      provider: provider.trim(),
      model: model.trim(),
      enabled,
    },
  }
}

function taskView(task, now = Date.now()) {
  return {
    id: task.id,
    name: task.name,
    prompt: task.prompt,
    schedule: task.schedule,
    cwd: task.cwd,
    provider: task.provider,
    model: task.model,
    enabled: task.enabled,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    lastRunAt: task.lastRunAt ?? null,
    lastRunId: task.lastRunId ?? null,
    lastStatus: task.lastStatus ?? null,
    lastError: task.lastError ?? null,
    nextRunAt: nextTaskRunAt(task, now),
  }
}

// ─── run summary ──────────────────────────────────────────────────────────
function statusOfReason(reason) {
  if (!reason) return 'completed'
  switch (reason.kind) {
    case 'completed': return 'completed'
    case 'error': return 'error'
    case 'aborted': return 'aborted'
    case 'blocked': return 'blocked'
    case 'max-tokens': return 'max_tokens'
    case 'interrupted': return 'interrupted'
    default: return String(reason.kind)
  }
}

function summarizeRun(agent, firstSeq) {
  let text = ''
  let reason = null
  for (const event of agent.session.events) {
    if (event.seq < firstSeq) continue
    if (event.type === 'assistant/message') {
      const joined = event.data.message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('')
      if (joined !== '') text = joined
    }
    if (event.type === 'turn/end') reason = event.data.reason
  }
  return { text: text.slice(0, 2000), reason }
}

// ─── scheduler ────────────────────────────────────────────────────────────
class TaskScheduler {
  constructor(ctx, store, getSettings) {
    this.ctx = ctx
    this.store = store
    this.getSettings = getSettings
    this.timer = null
    this.running = new Map()
    this.handles = new Map()
    this.disposed = false
  }

  start() {
    this.requestReschedule()
  }

  isRunning(taskId) {
    return this.running.has(taskId)
  }

  computeNextRun() {
    let best = null
    for (const task of this.store.listTasks()) {
      if (task.enabled !== true) continue
      const next = nextTaskRunAt(task, Date.now())
      if (next !== null && (best === null || next < best)) best = next
    }
    return best
  }

  requestReschedule() {
    if (this.disposed) return
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const next = this.computeNextRun()
    if (next === null) return
    const delay = Math.max(0, next - Date.now())
    this.timer = setTimeout(() => {
      this.timer = null
      this.tick()
    }, Math.min(delay, MAX_TIMER_DELAY_MS))
  }

  tick() {
    if (this.disposed) return
    const now = Date.now()
    for (const task of this.store.listTasks()) {
      if (task.enabled !== true || this.isRunning(task.id)) continue
      const next = nextTaskRunAt(task, now)
      if (next !== null && next <= now) void this.runTask(task, 'schedule')
    }
    this.requestReschedule()
  }

  async runTask(task, source) {
    if (this.disposed) return
    if (this.isRunning(task.id)) return
    const runId = `run-${randomUUID()}`
    this.running.set(task.id, runId)
    const run = {
      id: runId,
      taskId: task.id,
      source,
      status: 'running',
      createdAt: Date.now(),
      startedAt: Date.now(),
      finishedAt: null,
      sessionId: null,
      summary: '',
      error: null,
    }
    let handle = null
    try {
      this.store.appendRun(run)
      const settings = this.getSettings()
      const defaultSelection = this.ctx.agentDefaultModel.currentSelection()
      const provider = task.provider || defaultSelection.provider
      const model = task.model || defaultSelection.model
      const cwd = task.cwd || settings.defaultCwd || process.cwd()
      const selection = { provider, model }
      handle = await this.ctx.agents.create({
        sessionId: SessionId(`task-${randomUUID()}`),
        meta: { cwd },
        agentOptions: { provider, model },
        setup: (agentCtx) => {
          installModelSelection(agentCtx, { current: selection, assembled: undefined })
        },
      })
      this.handles.set(task.id, handle)
      const { agent } = handle
      this.store.updateRun(runId, { sessionId: agent.id })
      await agent.whenIdle()
      const firstSeq = agent.session.seq
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: task.prompt }],
        source: { kind: 'plugin', plugin: 'task-orchestrator' },
      }))
      await agent.whenIdle()
      await this.ctx.sessions.flush(agent.session)
      const { text, reason } = summarizeRun(agent, firstSeq)
      const status = statusOfReason(reason)
      const error = reason?.kind === 'error' ? `${reason.error.code}: ${reason.error.message}` : reason?.kind === 'aborted' ? `aborted: ${reason.reason.kind}` : null
      this.store.updateRun(runId, { status, summary: text, error, finishedAt: Date.now() })
      const fresh = this.store.getTask(task.id)
      if (fresh) {
        this.store.updateTask(task.id, {
          lastRunAt: Date.now(),
          lastRunId: runId,
          lastStatus: status,
          lastError: error,
        })
      }
    } catch (error) {
      const message = renderThrown(error)
      try {
        this.store.updateRun(runId, { status: 'error', error: message, finishedAt: Date.now() })
      } catch {
        // If the run record itself could not be persisted, keep the failure
        // in the log only; the task-level record below is best-effort too.
      }
      try {
        const fresh = this.store.getTask(task.id)
        if (fresh) {
          this.store.updateTask(task.id, {
            lastRunAt: Date.now(),
            lastRunId: runId,
            lastStatus: 'error',
            lastError: message,
          })
        }
      } catch {
        // best effort
      }
      this.ctx.logger?.warn?.(`[dsh-task-orchestrator] task "${task.name}" run failed: ${message}`)
    } finally {
      this.running.delete(task.id)
      this.handles.delete(task.id)
      if (handle !== null) {
        try {
          await handle.dispose()
        } catch {
          // The run has already been recorded; disposal failure is non-fatal.
        }
      }
      this.requestReschedule()
    }
  }

  async dispose() {
    this.disposed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    for (const handle of this.handles.values()) {
      try {
        await handle.dispose()
      } catch {
        // already gone
      }
    }
    this.handles.clear()
    this.running.clear()
  }
}

// ─── update helper ────────────────────────────────────────────────────────
function buildUpdateInput(existing, body) {
  const cronProvided = typeof body.cron === 'string' && body.cron.trim() !== ''
  const everyProvided = body.every_minutes !== undefined && body.every_minutes !== null
  if (cronProvided && everyProvided) {
    return { error: 'cron and every_minutes are mutually exclusive; provide exactly one' }
  }
  const input = {
    name: body.name ?? existing.name,
    prompt: body.prompt ?? existing.prompt,
    time_zone: body.time_zone ?? existing.schedule.timeZone,
    cwd: body.cwd ?? existing.cwd,
    provider: body.provider ?? existing.provider,
    model: body.model ?? existing.model,
    enabled: body.enabled ?? existing.enabled,
  }
  if (cronProvided) input.cron = body.cron
  else if (everyProvided) input.every_minutes = body.every_minutes
  else if (existing.schedule.kind === 'cron') input.cron = existing.schedule.cron
  else input.every_minutes = existing.schedule.everyMinutes
  return { input }
}

// ─── tool helpers ─────────────────────────────────────────────────────────
function renderValue(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function registerTools(ctx, store, scheduler, getSettings) {
  const disposers = []
  try {
    disposers.push(ctx.tools.register(defineTool({
      name: 'task_orchestrator_create',
      description: '创建一个定时自动任务。设置好名称、提示词和调度规则后，插件会在到期时新建一个 DSH 会话并让 agent 执行该提示词。cron 与 every_minutes 二选一。',
      parameters: {
        name: { type: 'string', required: true, description: '任务名称' },
        prompt: { type: 'string', required: true, description: '任务提示词；到期时会作为新会话的第一条用户消息执行' },
        cron: { type: 'string', description: '5 字段 cron 表达式（分 时 日 月 周）或 @hourly / @daily / @weekly / @monthly；也支持 @every 5m / @every 1h / @every 1d。与 every_minutes 二选一' },
        every_minutes: { type: 'integer', description: '固定间隔分钟数，至少 5；与 cron 二选一' },
        time_zone: { type: 'string', description: 'IANA 时区，如 Asia/Shanghai、UTC。默认继承插件设置或系统时区' },
        cwd: { type: 'string', description: '任务运行目录的绝对路径；默认当前会话工作目录' },
        provider: { type: 'string', description: '模型 provider；默认使用系统默认模型' },
        model: { type: 'string', description: '模型名；默认使用系统默认模型' },
        enabled: { type: 'boolean', description: '是否启用；默认 true' },
      },
      output: { schema: { type: 'json' }, render: renderValue },
      async execute(args, exec) {
        const defaults = {
          cwd: exec.agent?.session.header.cwd || getSettings().defaultCwd || process.cwd(),
          timeZone: getSettings().defaultTimeZone || defaultSystemTimeZone(),
        }
        const normalized = normalizeTaskInput(args, defaults)
        if (!normalized.ok) return { ok: false, code: normalized.code, message: normalized.message }
        const now = Date.now()
        const task = store.createTask({
          id: `task-${randomUUID()}`,
          ...normalized.value,
          createdAt: now,
          updatedAt: now,
          lastRunAt: null,
          lastRunId: null,
          lastStatus: null,
          lastError: null,
        })
        scheduler.requestReschedule()
        return { ok: true, task: taskView(task, now) }
      },
    })))

    disposers.push(ctx.tools.register(defineTool({
      name: 'task_orchestrator_list',
      description: '列出所有已创建的自动任务及其调度状态、最近一次运行结果和下一次运行时间。',
      parameters: {},
      output: { schema: { type: 'json' }, render: renderValue },
      async execute() {
        const now = Date.now()
        return {
          ok: true,
          tasks: store.listTasks().map((task) => taskView(task, now)),
        }
      },
    })))

    disposers.push(ctx.tools.register(defineTool({
      name: 'task_orchestrator_update',
      description: '更新一个已存在的自动任务。只传需要修改的字段；cron 与 every_minutes 同时传会报错，传其中一个即可切换调度方式。',
      parameters: {
        id: { type: 'string', required: true, description: '任务 id' },
        name: { type: 'string', description: '新的任务名称' },
        prompt: { type: 'string', description: '新的任务提示词' },
        cron: { type: 'string', description: '新的 cron 表达式或 @every 写法' },
        every_minutes: { type: 'integer', description: '新的固定间隔分钟数，至少 5' },
        time_zone: { type: 'string', description: '新的 IANA 时区' },
        cwd: { type: 'string', description: '新的运行目录绝对路径' },
        provider: { type: 'string', description: '新的模型 provider' },
        model: { type: 'string', description: '新的模型名' },
        enabled: { type: 'boolean', description: '是否启用' },
      },
      output: { schema: { type: 'json' }, render: renderValue },
      async execute(args) {
        const existing = store.getTask(args.id)
        if (!existing) return { ok: false, code: 'task_not_found', message: `unknown task id: ${args.id}` }
        const built = buildUpdateInput(existing, args)
        if (built.error) return { ok: false, code: 'invalid_input', message: built.error }
        const normalized = normalizeTaskInput(built.input, { cwd: existing.cwd, timeZone: existing.schedule.timeZone })
        if (!normalized.ok) return { ok: false, code: normalized.code, message: normalized.message }
        const updated = store.updateTask(existing.id, {
          ...normalized.value,
          updatedAt: Date.now(),
        })
        scheduler.requestReschedule()
        return { ok: true, task: taskView(updated, Date.now()) }
      },
    })))

    disposers.push(ctx.tools.register(defineTool({
      name: 'task_orchestrator_delete',
      description: '删除一个自动任务及其运行记录。',
      parameters: {
        id: { type: 'string', required: true, description: '任务 id' },
      },
      output: { schema: { type: 'json' }, render: renderValue },
      async execute(args) {
        const deleted = store.deleteTask(args.id)
        scheduler.requestReschedule()
        return deleted
          ? { ok: true, id: args.id, deleted: true }
          : { ok: false, code: 'task_not_found', message: `unknown task id: ${args.id}`, deleted: false }
      },
    })))

    disposers.push(ctx.tools.register(defineTool({
      name: 'task_orchestrator_run',
      description: '立即运行一次指定任务（不等调度时间）。任务已在运行时返回 task_running。',
      parameters: {
        id: { type: 'string', required: true, description: '任务 id' },
      },
      output: { schema: { type: 'json' }, render: renderValue },
      async execute(args) {
        const task = store.getTask(args.id)
        if (!task) return { ok: false, code: 'task_not_found', message: `unknown task id: ${args.id}` }
        if (scheduler.isRunning(task.id)) return { ok: false, code: 'task_running', message: `task "${task.name}" is already running` }
        void scheduler.runTask(task, 'manual')
        return { ok: true, id: task.id, message: `task "${task.name}" started` }
      },
    })))

    disposers.push(ctx.tools.register(defineTool({
      name: 'task_orchestrator_runs',
      description: '查看任务的最近运行记录（不传 task_id 时返回全部任务的最近记录）。',
      parameters: {
        task_id: { type: 'string', description: '可选，任务 id' },
      },
      output: { schema: { type: 'json' }, render: renderValue },
      async execute(args) {
        const runs = store.listRuns(args.task_id)
        return { ok: true, runs }
      },
    })))
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose()
    throw error
  }
  let active = true
  return () => {
    if (!active) return
    active = false
    for (const dispose of disposers.reverse()) dispose()
  }
}

// ─── http api ─────────────────────────────────────────────────────────────
function writeJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > 1024 * 1024) {
        reject(new Error('request body too large'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (body === '') return resolve({})
      try {
        resolve(JSON.parse(body))
      } catch {
        reject(new Error('request body must be valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function isTrustedRequest(req) {
  const host = req.headers.host ?? ''
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false
  const origin = req.headers.origin
  if (origin) {
    try {
      const url = new URL(origin)
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return false
    } catch {
      return false
    }
  }
  const fetchSite = req.headers['sec-fetch-site']
  if (fetchSite === 'cross-site') return false
  return true
}

function registerApi(ctx, store, scheduler) {
  return ctx.webServer.register({
    kind: 'prefix',
    path: '/api/task-orchestrator',
    handler: async (req, res) => {
      if (!isTrustedRequest(req)) {
        writeJson(res, 403, { ok: false, code: 'forbidden', message: 'forbidden' })
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.internal')
        const pathname = url.pathname
        const method = req.method ?? 'GET'
        const prefix = '/api/task-orchestrator'

        if (method === 'GET' && pathname === `${prefix}/tasks`) {
          writeJson(res, 200, { ok: true, tasks: store.listTasks().map((task) => taskView(task, Date.now())) })
          return
        }
        if (method === 'GET' && pathname === `${prefix}/runs`) {
          writeJson(res, 200, { ok: true, runs: store.listRuns(url.searchParams.get('task_id') ?? undefined) })
          return
        }
        if (method === 'POST' && pathname === `${prefix}/tasks`) {
          const body = await readJsonBody(req)
          const normalized = normalizeTaskInput(body, {
            cwd: getSettingsFromScheduler()?.defaultCwd || process.cwd(),
            timeZone: getSettingsFromScheduler()?.defaultTimeZone || defaultSystemTimeZone(),
          })
          if (!normalized.ok) {
            writeJson(res, 400, { ok: false, code: normalized.code, message: normalized.message })
            return
          }
          const now = Date.now()
          const task = store.createTask({
            id: `task-${randomUUID()}`,
            ...normalized.value,
            createdAt: now,
            updatedAt: now,
            lastRunAt: null,
            lastRunId: null,
            lastStatus: null,
            lastError: null,
          })
          scheduler.requestReschedule()
          writeJson(res, 201, { ok: true, task: taskView(task, now) })
          return
        }
        const taskMatch = pathname.match(new RegExp(`^${prefix}/tasks/([^/]+)$`))
        if (taskMatch) {
          const taskId = decodeURIComponent(taskMatch[1])
          if (method === 'PATCH') {
            const body = await readJsonBody(req)
            const existing = store.getTask(taskId)
            if (!existing) {
              writeJson(res, 404, { ok: false, code: 'task_not_found', message: `unknown task id: ${taskId}` })
              return
            }
            const built = buildUpdateInput(existing, body)
            if (built.error) {
              writeJson(res, 400, { ok: false, code: 'invalid_input', message: built.error })
              return
            }
            const normalized = normalizeTaskInput(built.input, { cwd: existing.cwd, timeZone: existing.schedule.timeZone })
            if (!normalized.ok) {
              writeJson(res, 400, { ok: false, code: normalized.code, message: normalized.message })
              return
            }
            const updated = store.updateTask(taskId, { ...normalized.value, updatedAt: Date.now() })
            scheduler.requestReschedule()
            writeJson(res, 200, { ok: true, task: taskView(updated, Date.now()) })
            return
          }
          if (method === 'DELETE') {
            const deleted = store.deleteTask(taskId)
            scheduler.requestReschedule()
            writeJson(res, deleted ? 200 : 404, deleted
              ? { ok: true, id: taskId, deleted: true }
              : { ok: false, code: 'task_not_found', message: `unknown task id: ${taskId}`, deleted: false })
            return
          }
        }
        const runMatch = pathname.match(new RegExp(`^${prefix}/tasks/([^/]+)/run$`))
        if (runMatch && method === 'POST') {
          const taskId = decodeURIComponent(runMatch[1])
          const task = store.getTask(taskId)
          if (!task) {
            writeJson(res, 404, { ok: false, code: 'task_not_found', message: `unknown task id: ${taskId}` })
            return
          }
          if (scheduler.isRunning(task.id)) {
            writeJson(res, 409, { ok: false, code: 'task_running', message: `task "${task.name}" is already running` })
            return
          }
          void scheduler.runTask(task, 'manual')
          writeJson(res, 202, { ok: true, id: task.id, message: `task "${task.name}" started` })
          return
        }
        writeJson(res, 404, { ok: false, code: 'not_found', message: `unknown route: ${method} ${pathname}` })
      } catch (error) {
        writeJson(res, 400, { ok: false, code: 'bad_request', message: renderThrown(error) })
      }
    },
  })
}

// In the API route we need a settings accessor. It is assigned in apply() and
// kept in this module-level variable for the lifetime of one plugin instance.
let getSettingsFromScheduler = () => ({ defaultCwd: '', defaultTimeZone: defaultSystemTimeZone() })

// ─── plugin entry ─────────────────────────────────────────────────────────
function apply(ctx) {
  const store = new TaskStore()

  let settingsScope = null
  ctx.inject(['settings'], (sctx) => {
    const scope = sctx.settings.register(SETTINGS_NS, z.object({
      defaultTimeZone: z.string().default(defaultSystemTimeZone()),
      defaultCwd: z.string().default(''),
      minEveryMinutes: z.number().step(1).min(DEFAULT_EVERY_MINUTES).default(DEFAULT_EVERY_MINUTES),
    }), {
      base: {
        defaultTimeZone: defaultSystemTimeZone(),
        defaultCwd: '',
        minEveryMinutes: DEFAULT_EVERY_MINUTES,
      },
    })
    settingsScope = scope
  })

  const getSettings = () => settingsScope?.get() ?? { defaultTimeZone: defaultSystemTimeZone(), defaultCwd: '', minEveryMinutes: DEFAULT_EVERY_MINUTES }
  getSettingsFromScheduler = getSettings

  const scheduler = new TaskScheduler(ctx, store, getSettings)
  const disposeTools = registerTools(ctx, store, scheduler, getSettings)
  const disposeApi = registerApi(ctx, store, scheduler)
  scheduler.start()

  ctx.effect(() => {
    return async () => {
      disposeApi()
      disposeTools()
      await scheduler.dispose()
    }
  }, 'dsh-task-orchestrator: lifecycle')
}

export { apply, inject, name, TaskStore, TaskScheduler, normalizeTaskInput, nextTaskRunAt, taskView, parseCronSpec, parseCronFields, canonicalizeTimeZone }
