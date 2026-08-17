window.__ModuleLoader__.load({
  id: 'dsh-task-orchestrator',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const react = require('react')
    const { createElement: h, Fragment, useState, useEffect, useMemo } = react

    const API_PREFIX = '/api/task-orchestrator'

    // ─── DSH 桌面主题 tokens（跟随 DSH 浅色/深色主题变量） ──────────────
    const C = {
      page: 'transparent',
      panel: 'var(--dsw-alias-bg-layer-1)',
      panelHover: 'var(--dsw-alias-interactive-bg-hover)',
      input: 'var(--dsw-specific-selector)',
      menu: 'var(--dsw-specific-menu)',
      tab: 'var(--dsw-alias-button-ghost-active-fill)',
      border: 'var(--dsw-alias-border-l2)',
      borderStrong: 'var(--dsw-alias-border-l4)',
      text: 'var(--dsw-alias-label-primary)',
      dim: 'var(--dsw-alias-label-secondary)',
      faint: 'var(--dsw-alias-label-tertiary)',
      accent: 'var(--dsw-alias-state-business-primary)',
      danger: 'var(--dsw-alias-state-error-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-label)',
      lightBtn: 'var(--dsw-alias-button-primary-fill)',
      lightBtnText: 'var(--dsw-alias-label-primary-foreground)',
      elevated: 'var(--dsw-alias-button-elevated-fill)',
      elevatedHover: 'var(--dsw-alias-button-floating-hover)',
    }

    const WEEKDAY_NAMES = { 0: '星期日', 1: '星期一', 2: '星期二', 3: '星期三', 4: '星期四', 5: '星期五', 6: '星期六' }
    const STATUS_LABELS = {
      running: '运行中',
      completed: '已完成',
      error: '失败',
      aborted: '已中止',
      blocked: '已阻塞',
      max_tokens: '超长截断',
      interrupted: '已中断',
    }
    const STATUS_COLORS = {
      running: 'var(--dsw-alias-state-warn-primary)',
      completed: 'var(--dsw-alias-state-success-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      aborted: 'var(--dsw-alias-label-tertiary)',
      blocked: 'var(--dsw-alias-label-tertiary)',
      max_tokens: 'var(--dsw-alias-state-warn-label)',
      interrupted: 'var(--dsw-alias-label-tertiary)',
    }

    function pad2(value) {
      return String(value).padStart(2, '0')
    }

    function systemTimeZone() {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      } catch {
        return 'UTC'
      }
    }

    // ─── 表单状态与调度构建 ───────────────────────────────────────────────
    function emptyForm() {
      return {
        name: '',
        prompt: '',
        mode: 'daily', // daily | workdays | weekly | custom-cron | interval | hourly
        time: '09:00',
        weekday: '1',
        cron: '0 9 * * *',
        every_minutes: 30,
        time_zone: systemTimeZone(),
        cwd: '',
        provider: '',
        model: '',
        enabled: true,
      }
    }

    function formFromTask(task) {
      const form = emptyForm()
      form.name = task.name || ''
      form.prompt = task.prompt || ''
      form.time_zone = task.schedule?.timeZone || systemTimeZone()
      form.cwd = task.cwd || ''
      form.provider = task.provider || ''
      form.model = task.model || ''
      form.enabled = task.enabled !== false

      const schedule = task.schedule || {}
      if (schedule.kind === 'every') {
        if (schedule.everyMinutes === 60) {
          form.mode = 'hourly'
        } else {
          form.mode = 'interval'
          form.every_minutes = schedule.everyMinutes
        }
        return form
      }

      const cron = schedule.cron || ''
      let match = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(cron)
      if (match) {
        form.mode = 'daily'
        form.time = `${pad2(Number(match[2]))}:${pad2(Number(match[1]))}`
        form.cron = cron
        return form
      }
      match = /^(\d{1,2}) (\d{1,2}) \* \* 1-5$/.exec(cron)
      if (match) {
        form.mode = 'workdays'
        form.time = `${pad2(Number(match[2]))}:${pad2(Number(match[1]))}`
        form.cron = cron
        return form
      }
      match = /^(\d{1,2}) (\d{1,2}) \* \* ([0-7])$/.exec(cron)
      if (match) {
        form.mode = 'weekly'
        form.time = `${pad2(Number(match[2]))}:${pad2(Number(match[1]))}`
        form.weekday = match[3]
        form.cron = cron
        return form
      }
      form.mode = 'custom-cron'
      form.cron = cron
      return form
    }

    function buildScheduleBody(form) {
      if (form.mode === 'interval') return { every_minutes: Number(form.every_minutes) }
      if (form.mode === 'hourly') return { every_minutes: 60 }
      if (form.mode === 'custom-cron') return { cron: form.cron.trim() }

      const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(form.time || '')
      const hour = timeMatch ? Number(timeMatch[1]) : 9
      const minute = timeMatch ? Number(timeMatch[2]) : 0
      if (form.mode === 'daily') return { cron: `${minute} ${hour} * * *` }
      if (form.mode === 'workdays') return { cron: `${minute} ${hour} * * 1-5` }
      return { cron: `${minute} ${hour} * * ${form.weekday || '1'}` } // weekly
    }

    function buildTaskBody(form) {
      return {
        name: form.name.trim(),
        prompt: form.prompt.trim(),
        time_zone: form.time_zone,
        cwd: form.cwd.trim(),
        provider: form.provider.trim(),
        model: form.model.trim(),
        enabled: form.enabled,
        ...buildScheduleBody(form),
      }
    }

    // ─── 展示格式化 ───────────────────────────────────────────────────────
    function humanSchedule(task) {
      const schedule = task.schedule || {}
      if (schedule.kind === 'every') {
        const minutes = schedule.everyMinutes
        if (minutes % 1440 === 0) return `每 ${minutes / 1440} 天`
        if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`
        return `每 ${minutes} 分钟`
      }

      const cron = schedule.cron || ''
      if (cron === '@hourly') return '每小时'
      if (cron === '@daily' || cron === '@midnight') return '每天 0:00'
      if (cron === '@weekly') return '每周 0:00'
      if (cron === '@monthly') return '每月 0:00'

      let match = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(cron)
      if (match) return `每天 ${pad2(Number(match[2]))}:${pad2(Number(match[1]))}`

      match = /^(\d{1,2}) (\d{1,2}) \* \* 1-5$/.exec(cron)
      if (match) return `工作日 ${pad2(Number(match[2]))}:${pad2(Number(match[1]))}`

      match = /^(\d{1,2}) (\d{1,2}) \* \* ([0-7])$/.exec(cron)
      if (match) return `${WEEKDAY_NAMES[match[3]] || '每周'}（时间：${pad2(Number(match[2]))}:${pad2(Number(match[1]))}）`

      return `cron ${cron}`
    }

    function repeatLabel(task) {
      const schedule = task.schedule || {}
      if (schedule.kind === 'every') {
        return `每 ${schedule.everyMinutes} 分钟`
      }
      const cron = schedule.cron || ''
      let match = /^(\d{1,2}) (\d{1,2}) \* \* ([0-7])$/.exec(cron)
      if (match) return WEEKDAY_NAMES[match[3]] || '每周'
      match = /^(\d{1,2}) (\d{1,2}) \* \* 1-5$/.exec(cron)
      if (match) return '每个工作日'
      if (/^(\d{1,2}) (\d{1,2}) \* \* \*$/.test(cron)) return '每天'
      return '自定义'
    }

    function nextRunText(value) {
      if (!value) return '—'
      const diff = value - Date.now()
      if (diff <= 0) return '即将运行'
      const minutes = Math.ceil(diff / 60000)
      if (minutes < 60) return `${minutes} 分钟后`
      const hours = Math.ceil(diff / 3600000)
      if (hours < 24) return `${hours} 小时后`
      const days = Math.ceil(diff / 86400000)
      return `${days} 天后`
    }

    function scheduleLine(task) {
      return `${humanSchedule(task)} · 下次运行 ${nextRunText(task.nextRunAt)}`
    }

    function formatTime(value) {
      if (!value) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      return date.toLocaleString()
    }

    function formatTimeAgo(value) {
      if (!value) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      const diff = Date.now() - date.getTime()
      if (diff < 60000) return '刚刚'
      const minutes = Math.floor(diff / 60000)
      if (minutes < 60) return `${minutes} 分钟前`
      const hours = Math.floor(diff / 3600000)
      if (hours < 24) return `${hours} 小时前`
      const days = Math.floor(diff / 86400000)
      if (days < 30) return `${days} 天前`
      return date.toLocaleString()
    }

    function statusBadge(status) {
      return { color: STATUS_COLORS[status] || C.faint, text: STATUS_LABELS[status] || status || '—' }
    }

    function projectName(task) {
      if (!task.cwd) return '—'
      const parts = task.cwd.split('/').filter(Boolean)
      return parts[parts.length - 1] || task.cwd
    }

    function modelLabel(task) {
      if (task.provider && task.model) return `${task.provider} / ${task.model}`
      if (task.model) return task.model
      if (task.provider) return task.provider
      return '系统默认模型'
    }

    async function api(path, options = {}) {
      const response = await fetch(`${API_PREFIX}${path}`, {
        headers: { 'content-type': 'application/json' },
        ...options,
      })
      let payload
      try {
        payload = await response.json()
      } catch {
        payload = { ok: false, code: 'bad_response', message: `HTTP ${response.status}` }
      }
      if (!response.ok || payload.ok === false) {
        throw new Error(payload.message || payload.code || `HTTP ${response.status}`)
      }
      return payload
    }

    // ─── 基础样式（浅色，跟随 DSH 主题变量） ─────────────────────────────
    const inputStyle = {
      boxSizing: 'border-box',
      width: '100%',
      padding: '8px 10px',
      borderRadius: '8px',
      border: `1px solid ${C.border}`,
      background: C.input,
      color: C.text,
      font: 'inherit',
      outline: 'none',
    }
    const labelStyle = { display: 'block', marginBottom: '4px', fontSize: '12px', color: C.dim }
    const btnBase = {
      padding: '7px 12px',
      borderRadius: '8px',
      border: '1px solid transparent',
      background: 'transparent',
      color: C.text,
      cursor: 'pointer',
      font: 'inherit',
      fontSize: '12px',
    }

    function Btn({ children, onClick, kind = 'default', disabled = false, title = '' }) {
      const style = { ...btnBase }
      let baseBackground = 'transparent'
      let hoverBackground = C.panelHover
      if (kind === 'primary') {
        style.borderColor = C.accent
        style.color = C.accent
        hoverBackground = 'var(--dsw-alias-button-ghost-active-fill)'
      } else if (kind === 'light') {
        style.background = C.lightBtn
        style.color = C.lightBtnText
        style.borderColor = C.lightBtn
        baseBackground = C.lightBtn
        hoverBackground = 'var(--dsw-alias-button-primary-hover)'
      } else if (kind === 'danger') {
        style.borderColor = C.danger
        style.color = C.danger
        hoverBackground = 'var(--dsw-alias-interactive-bg-hover-danger)'
      } else if (kind === 'ghost') {
        style.borderColor = C.border
        style.color = C.dim
        hoverBackground = C.panelHover
      } else {
        style.background = C.elevated
        style.borderColor = C.border
        style.color = C.text
        baseBackground = C.elevated
        hoverBackground = C.elevatedHover
      }
      if (disabled) {
        style.opacity = 0.45
        style.cursor = 'default'
      }
      return h('button', {
        type: 'button',
        onClick,
        style,
        disabled,
        title,
        onMouseEnter: disabled ? undefined : (event) => { event.currentTarget.style.background = hoverBackground },
        onMouseLeave: disabled ? undefined : (event) => { event.currentTarget.style.background = baseBackground },
      }, children)
    }

    function StatusDot({ enabled }) {
      return h('span', {
        style: {
          width: 8,
          height: 8,
          borderRadius: 4,
          flex: '0 0 auto',
          background: enabled ? 'var(--dsw-alias-label-tertiary)' : 'transparent',
          border: '1px solid var(--dsw-alias-label-tertiary)',
          display: 'inline-block',
        },
      })
    }

    function DetailRow({ label, value }) {
      return h('div', {
        style: {
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: '12px',
          padding: '9px 0',
          borderBottom: `1px solid ${C.border}`,
          fontSize: '12px',
        },
      },
        h('span', { style: { color: C.dim, flex: '0 0 auto' } }, label),
        h('span', { style: { color: C.text, textAlign: 'right', wordBreak: 'break-all' } }, value),
      )
    }

    function Field({ label, children }) {
      return h('div', null,
        h('label', { style: labelStyle }, label),
        children,
      )
    }

    // ─── 任务行 ───────────────────────────────────────────────────────────
    function TaskRow({ task, selected, onSelect, onRun, onToggle, onDelete }) {
      const paused = task.enabled === false
      const [menuOpen, setMenuOpen] = useState(false)

      const closeMenu = () => setMenuOpen(false)
      const menuAction = (handler) => (event) => {
        event.stopPropagation()
        closeMenu()
        handler(task)
      }

      return h('div', {
        onClick: () => onSelect(task),
        style: {
          position: 'relative',
          padding: '10px 12px',
          borderRadius: '10px',
          cursor: 'pointer',
          marginBottom: '2px',
          background: selected ? C.panelHover : 'transparent',
          border: `1px solid ${selected ? C.border : 'transparent'}`,
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h(StatusDot, { enabled: !paused }),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              h('strong', { style: { fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, task.name),
              paused ? h('span', { style: { flex: '0 0 auto', fontSize: '11px', color: C.warn } }, '已暂停') : null,
            ),
            h('div', { style: { fontSize: '12px', color: C.dim, marginTop: '4px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              scheduleLine(task),
            ),
          ),
          h('button', {
            type: 'button',
            title: '任务操作',
            style: {
              flex: '0 0 auto',
              width: 26,
              height: 26,
              borderRadius: 6,
              border: 'none',
              background: 'transparent',
              color: C.dim,
              cursor: 'pointer',
              font: 'inherit',
              fontSize: '16px',
              lineHeight: '22px',
              textAlign: 'center',
              padding: 0,
            },
            onClick: (event) => {
              event.stopPropagation()
              setMenuOpen((open) => !open)
            },
          }, '⋯'),
        ),

        menuOpen ? h('div', {
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 20,
            background: 'transparent',
          },
          onClick: (event) => {
            event.stopPropagation()
            closeMenu()
          },
        }) : null,

        menuOpen ? h('div', {
          style: {
            position: 'absolute',
            top: '30px',
            right: '8px',
            zIndex: 21,
            minWidth: '104px',
            padding: '4px',
            borderRadius: '10px',
            border: `1px solid ${C.border}`,
            background: C.menu,
            boxShadow: 'var(--dsw-shadow-lv3)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'stretch',
            gap: '2px',
          },
          onClick: (event) => event.stopPropagation(),
        },
          h('button', {
            type: 'button',
            style: {
              border: 'none',
              background: 'transparent',
              color: C.accent,
              cursor: 'pointer',
              font: 'inherit',
              fontSize: '12px',
              textAlign: 'left',
              padding: '7px 10px',
              borderRadius: '7px',
            },
            onMouseEnter: (event) => { event.currentTarget.style.background = C.panelHover },
            onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
            onClick: menuAction(onRun),
          }, '立即运行'),
          h('button', {
            type: 'button',
            style: {
              border: 'none',
              background: 'transparent',
              color: paused ? C.ok : C.dim,
              cursor: 'pointer',
              font: 'inherit',
              fontSize: '12px',
              textAlign: 'left',
              padding: '7px 10px',
              borderRadius: '7px',
            },
            onMouseEnter: (event) => { event.currentTarget.style.background = C.panelHover },
            onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
            onClick: menuAction(onToggle),
          }, paused ? '启用' : '暂停'),
          h('button', {
            type: 'button',
            style: {
              border: 'none',
              background: 'transparent',
              color: C.danger,
              cursor: 'pointer',
              font: 'inherit',
              fontSize: '12px',
              textAlign: 'left',
              padding: '7px 10px',
              borderRadius: '7px',
            },
            onMouseEnter: (event) => { event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover-danger)' },
            onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
            onClick: menuAction(onDelete),
          }, '删除'),
        ) : null,
      )
    }

    // ─── 建议任务（仿 Codex 建议区） ──────────────────────────────────────
    const PRESETS = [
      {
        icon: '日',
        title: '每日简报',
        meta: '工作日 8:00',
        description: '以代码仓库动态和优先事项摘要开启每个工作日',
        fill: {
          name: '每日简报',
          prompt: '生成今日简报：总结当前仓库最近的提交、待办和风险，并列出今天的优先事项。',
          mode: 'workdays',
          time: '08:00',
        },
      },
      {
        icon: '周',
        title: '每周回顾',
        meta: '星期五（时间：16:00）',
        description: '每周五将你最近的工作整理成简明的状态更新',
        fill: {
          name: '每周回顾',
          prompt: '整理本周的工作进展，输出简明的状态更新，包含已完成事项、进行中事项和下周计划。',
          mode: 'weekly',
          time: '16:00',
          weekday: '5',
        },
      },
      {
        icon: '跟',
        title: '跟进监控',
        meta: '工作日 9:00',
        description: '检查项目状态，并标记需要你关注的事项',
        fill: {
          name: '跟进监控',
          prompt: '检查当前项目的监控与告警状态，标记需要关注的事项并给出处理建议。',
          mode: 'workdays',
          time: '09:00',
        },
      },
    ]

    function PresetRow({ preset, onPick }) {
      return h('div', {
        onClick: onPick,
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: '10px',
          padding: '10px 12px',
          borderRadius: '10px',
          cursor: 'pointer',
          background: 'transparent',
          border: '1px solid transparent',
        },
        onMouseEnter: (event) => { event.currentTarget.style.background = C.panelHover },
        onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
      },
        h('div', {
          style: {
            width: 28,
            height: 28,
            borderRadius: 8,
            background: C.input,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: 12,
            color: C.dim,
            flex: '0 0 auto',
          },
        }, preset.icon),
        h('div', { style: { minWidth: 0 } },
          h('div', { style: { fontSize: '13px' } },
            preset.title,
            h('span', { style: { color: C.dim, fontSize: '12px' } }, `  ${preset.meta}`),
          ),
          h('div', { style: { fontSize: '12px', color: C.dim, marginTop: '2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, preset.description),
        ),
      )
    }

    // ─── 删除确认弹窗 ────────────────────────────────────────────────────
    function ConfirmDialog({ task, busy, onCancel, onConfirm }) {
      return h('div', {
        style: {
          position: 'fixed',
          inset: 0,
          background: 'var(--dsw-alias-bg-mask-3)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 10001,
          padding: '16px',
        },
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) onCancel()
        },
      },
        h('div', {
          style: {
            background: C.panel,
            border: `1px solid ${C.borderStrong}`,
            borderRadius: '16px',
            padding: '18px',
            width: '100%',
            maxWidth: '420px',
            color: C.text,
            boxShadow: 'var(--dsw-shadow-lv3)',
          },
        },
          h('h3', { style: { margin: '0 0 10px', fontSize: '16px' } }, '删除任务'),
          h('p', { style: { margin: '0 0 18px', fontSize: '13px', color: C.dim, lineHeight: '1.6' } },
            `确定删除任务「${task.name}」及其运行记录吗？该操作不可撤销。`,
          ),
          h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } },
            h(Btn, { kind: 'ghost', onClick: onCancel, disabled: busy }, '取消'),
            h(Btn, { kind: 'danger', onClick: onConfirm, disabled: busy }, '删除'),
          ),
        ),
      )
    }

    // ─── 创建/编辑弹窗 ────────────────────────────────────────────────────
    function TaskFormModal({ form, setForm, editingId, busy, error, onSubmit, onClose, modelGroups = [], modelLoading = false, modelError = '' }) {
      const setField = (key) => (event) => {
        const value = event.target.type === 'checkbox' ? event.target.checked : event.target.value
        setForm((prev) => ({ ...prev, [key]: value }))
      }

      const modeOptions = [
        { value: 'daily', label: '每天' },
        { value: 'workdays', label: '工作日' },
        { value: 'weekly', label: '每周' },
        { value: 'interval', label: '固定间隔' },
        { value: 'hourly', label: '每小时' },
        { value: 'custom-cron', label: '自定义 Cron' },
      ]

      const activeProvider = form.provider !== '' ? form.provider : (modelGroups[0]?.id || '')
      const currentProviderGroup = modelGroups.find((group) => group.id === activeProvider)
      const providerHasCurrent = activeProvider === '' || modelGroups.some((group) => group.id === activeProvider)
      const modelOptions = currentProviderGroup?.models || []
      const activeModel = form.model !== '' ? form.model : (modelOptions[0]?.id || '')
      const modelHasCurrent = activeModel === '' || modelOptions.some((model) => model.id === activeModel)

      return h('div', {
        style: {
          position: 'fixed',
          inset: 0,
          background: 'var(--dsw-alias-bg-mask-3)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 10000,
          padding: '16px',
        },
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) onClose()
        },
      },
        h('div', {
          style: {
            background: C.panel,
            border: `1px solid ${C.borderStrong}`,
            borderRadius: '16px',
            padding: '18px',
            width: '100%',
            maxWidth: '640px',
            maxHeight: '82vh',
            overflow: 'auto',
            color: C.text,
            boxShadow: 'var(--dsw-shadow-lv3)',
          },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' } },
            h('h3', { style: { margin: 0, fontSize: '16px' } }, editingId ? '编辑任务' : '创建任务'),
            h(Btn, { kind: 'ghost', onClick: onClose }, '关闭'),
          ),
          error ? h('div', { style: { color: C.danger, marginBottom: '10px', whiteSpace: 'pre-wrap', fontSize: '12px' } }, error) : null,
          h('form', {
            onSubmit: (event) => {
              event.preventDefault()
              onSubmit()
            },
            style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' },
          },
            h('div', { style: { gridColumn: '1 / -1' } },
              h(Field, { label: '任务名称' },
                h('input', { style: inputStyle, value: form.name, onInput: setField('name'), placeholder: '例如：每日测试' }),
              ),
            ),
            h('div', { style: { gridColumn: '1 / -1' } },
              h(Field, { label: '任务提示词' },
                h('textarea', { style: { ...inputStyle, minHeight: '96px', resize: 'vertical' }, value: form.prompt, onInput: setField('prompt'), placeholder: '例如：运行 pnpm test，并把失败原因汇总成报告' }),
              ),
            ),
            h('div', null,
              h(Field, { label: '频率' },
                h('select', { style: inputStyle, value: form.mode, onChange: setField('mode') },
                  modeOptions.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
                ),
              ),
            ),
            h('div', null,
              h(Field, { label: '时区（IANA）' },
                h('input', { style: inputStyle, value: form.time_zone, onInput: setField('time_zone'), placeholder: 'Asia/Shanghai' }),
              ),
            ),
            (form.mode === 'daily' || form.mode === 'workdays' || form.mode === 'weekly') ? h('div', null,
              h(Field, { label: '时间（HH:MM）' },
                h('input', { style: inputStyle, value: form.time, onInput: setField('time'), placeholder: '09:00' }),
              ),
            ) : null,
            form.mode === 'weekly' ? h('div', null,
              h(Field, { label: '星期' },
                h('select', { style: inputStyle, value: form.weekday, onChange: setField('weekday') },
                  Object.entries(WEEKDAY_NAMES).map(([value, label]) => h('option', { key: value, value }, label)),
                ),
              ),
            ) : null,
            form.mode === 'interval' ? h('div', null,
              h(Field, { label: '间隔分钟数（≥5）' },
                h('input', { style: inputStyle, type: 'number', min: 5, step: 1, value: form.every_minutes, onInput: setField('every_minutes') }),
              ),
            ) : null,
            form.mode === 'custom-cron' ? h('div', null,
              h(Field, { label: 'Cron 表达式（5 字段）或 @every 5m / @every 1h' },
                h('input', { style: inputStyle, value: form.cron, onInput: setField('cron'), placeholder: '0 9 * * *' }),
              ),
            ) : null,
            h('div', null,
              h(Field, { label: '运行目录（可选，绝对路径）' },
                h('input', { style: inputStyle, value: form.cwd, onInput: setField('cwd'), placeholder: '/Users/me/project' }),
              ),
            ),
            h('div', null,
              h(Field, { label: '启用' },
                h('div', { style: { display: 'flex', alignItems: 'center', height: '34px' } },
                  h('input', { type: 'checkbox', checked: form.enabled, onChange: setField('enabled') }),
                ),
              ),
            ),
            h('div', { style: { gridColumn: '1 / -1' } },
              h(Field, { label: '模型（可选，默认使用系统模型）' },
                modelGroups.length > 0
                  ? h(Fragment, null,
                      h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' } },
                        h('select', {
                          style: inputStyle,
                          value: activeProvider,
                          onChange: (event) => {
                            const provider = event.target.value
                            const group = modelGroups.find((candidate) => candidate.id === provider)
                            const firstModel = group?.models?.[0]?.id || ''
                            setForm((prev) => ({ ...prev, provider, model: firstModel }))
                          },
                        },
                          providerHasCurrent ? null : h('option', { key: `current:${activeProvider}`, value: activeProvider }, activeProvider),
                          modelGroups.map((group) => h('option', { key: group.id, value: group.id }, group.name || group.id)),
                        ),
                        h('select', {
                          style: inputStyle,
                          value: activeModel,
                          onChange: setField('model'),
                        },
                          modelHasCurrent ? null : h('option', { key: `current:${activeModel}`, value: activeModel }, activeModel),
                          modelOptions.map((model) => h('option', { key: model.id, value: model.id }, model.name || model.id)),
                        ),
                      ),
                      modelOptions.length === 0 ? h('p', { style: { margin: '6px 0 0', fontSize: '12px', color: C.dim } }, '当前 provider 没有可用模型，可切换 provider 或手动输入。') : null,
                    )
                  : h(Fragment, null,
                      modelLoading ? h('p', { style: { margin: '0 0 6px', fontSize: '12px', color: C.dim } }, '正在读取模型目录…') : null,
                      modelError ? h('p', { style: { margin: '0 0 6px', fontSize: '12px', color: C.danger } }, modelError) : null,
                      !modelLoading && !modelError ? h('p', { style: { margin: '0 0 6px', fontSize: '12px', color: C.dim } }, '未获取到可用模型，可手动输入。') : null,
                      h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' } },
                        h('input', { style: inputStyle, value: form.provider, onInput: setField('provider'), placeholder: 'provider' }),
                        h('input', { style: inputStyle, value: form.model, onInput: setField('model'), placeholder: 'model' }),
                      ),
                    ),
              ),
            ),
            h('div', { style: { gridColumn: '1 / -1', display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '4px' } },
              h(Btn, { kind: 'ghost', onClick: onClose }, '取消'),
              h('button', {
                type: 'submit',
                style: { ...btnBase, background: C.lightBtn, color: C.lightBtnText, borderColor: C.lightBtn },
                disabled: busy,
              }, editingId ? '保存修改' : '创建任务'),
            ),
          ),
        ),
      )
    }

    // ─── 主界面 ───────────────────────────────────────────────────────────
    function TaskSection({ loadModels = null } = {}) {
      const [tasks, setTasks] = useState([])
      const [runs, setRuns] = useState([])
      const [selectedId, setSelectedId] = useState(null)
      const [query, setQuery] = useState('')
      const [tab, setTab] = useState('all') // all | enabled | disabled
      const [form, setForm] = useState(emptyForm())
      const [formOpen, setFormOpen] = useState(false)
      const [editingId, setEditingId] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [confirmTask, setConfirmTask] = useState(null)
      const [modelGroups, setModelGroups] = useState([])
      const [modelLoading, setModelLoading] = useState(false)
      const [modelError, setModelError] = useState('')

      const refresh = async () => {
        try {
          const [taskPayload, runPayload] = await Promise.all([
            api('/tasks'),
            api('/runs'),
          ])
          setTasks(taskPayload.tasks || [])
          setRuns(runPayload.runs || [])
        } catch (err) {
          setError(err.message || String(err))
        }
      }

      useEffect(() => {
        void refresh()
      }, [])

      // 拉取当前 desktop 会话可用的模型目录（provider/model 下拉用）
      useEffect(() => {
        if (typeof loadModels !== 'function') return
        let alive = true
        setModelLoading(true)
        setModelError('')
        loadModels()
          .then((value) => {
            if (!alive) return
            const groups = Array.isArray(value?.groups) ? value.groups : []
            setModelGroups(groups)
            const firstGroup = groups[0]
            if (firstGroup?.models?.length > 0) {
              setForm((prev) => {
                if (prev.provider !== '' || prev.model !== '') return prev
                return { ...prev, provider: firstGroup.id, model: firstGroup.models[0].id }
              })
            }
          })
          .catch((err) => {
            if (!alive) return
            setModelError(err.message || String(err))
          })
          .finally(() => {
            if (alive) setModelLoading(false)
          })
        return () => {
          alive = false
        }
      }, [loadModels])

      const selected = useMemo(
        () => tasks.find((task) => task.id === selectedId) || null,
        [tasks, selectedId],
      )

      const enabledCount = useMemo(() => tasks.filter((task) => task.enabled !== false).length, [tasks])
      const disabledCount = tasks.length - enabledCount

      const filtered = useMemo(() => {
        const needle = query.trim().toLowerCase()
        return tasks.filter((task) => {
          if (tab === 'enabled' && task.enabled === false) return false
          if (tab === 'disabled' && task.enabled !== false) return false
          if (needle !== '') {
            const haystack = `${task.name || ''} ${task.prompt || ''}`.toLowerCase()
            if (!haystack.includes(needle)) return false
          }
          return true
        })
      }, [tasks, tab, query])

      const runsForSelected = useMemo(
        () => (selected ? runs.filter((run) => run.taskId === selected.id).slice(0, 12) : []),
        [runs, selected],
      )

      const openCreate = () => {
        setEditingId(null)
        setForm(emptyForm())
        setError('')
        setFormOpen(true)
      }

      const openEdit = (task) => {
        setEditingId(task.id)
        setForm(formFromTask(task))
        setError('')
        setFormOpen(true)
      }

      const openPreset = (preset) => {
        setEditingId(null)
        setForm({ ...emptyForm(), ...preset.fill })
        setError('')
        setFormOpen(true)
      }

      const submit = async () => {
        if (form.name.trim() === '' || form.prompt.trim() === '') {
          setError('任务名称和任务提示词不能为空。')
          return
        }
        setBusy(true)
        setError('')
        try {
          if (editingId) {
            await api(`/tasks/${encodeURIComponent(editingId)}`, {
              method: 'PATCH',
              body: JSON.stringify(buildTaskBody(form)),
            })
          } else {
            await api('/tasks', {
              method: 'POST',
              body: JSON.stringify(buildTaskBody(form)),
            })
          }
          setFormOpen(false)
          setEditingId(null)
          await refresh()
        } catch (err) {
          setError(err.message || String(err))
        } finally {
          setBusy(false)
        }
      }

      const runTask = async (task) => {
        setError('')
        try {
          await api(`/tasks/${encodeURIComponent(task.id)}/run`, { method: 'POST' })
          await refresh()
        } catch (err) {
          setError(err.message || String(err))
        }
      }

      const toggleTask = async (task) => {
        setError('')
        try {
          await api(`/tasks/${encodeURIComponent(task.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !task.enabled }),
          })
          await refresh()
        } catch (err) {
          setError(err.message || String(err))
        }
      }

      const deleteTask = async (task) => {
        setError('')
        try {
          await api(`/tasks/${encodeURIComponent(task.id)}`, { method: 'DELETE' })
          if (selectedId === task.id) setSelectedId(null)
          if (editingId === task.id) {
            setEditingId(null)
            setFormOpen(false)
          }
          setConfirmTask(null)
          await refresh()
        } catch (err) {
          setConfirmTask(null)
          setError(err.message || String(err))
        }
      }

      const tabButton = (value, label, count) => h('button', {
        type: 'button',
        onClick: () => setTab(value),
        style: {
          ...btnBase,
          background: tab === value ? C.tab : 'transparent',
          borderColor: tab === value ? C.border : 'transparent',
          color: tab === value ? C.text : C.dim,
        },
      }, `${label} ${count}`)

      return h(Fragment, null,
        h('div', {
          style: {
            background: C.page,
            color: C.text,
            border: 'none',
            borderRadius: 0,
            padding: '10px 2px',
          },
        },
          // 头部
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px', marginBottom: '14px' } },
            h('div', null,
              h('h3', { style: { margin: 0, fontSize: '18px' } }, '已安排的任务'),
              h('p', { style: { margin: '4px 0 0', fontSize: '13px', color: C.dim } }, '让 DSH 安排任务：到期自动新建会话并执行任务提示词。'),
            ),
            h(Btn, { kind: 'light', onClick: openCreate }, '创建'),
          ),

          // 搜索
          h('input', {
            style: { ...inputStyle, marginBottom: '10px' },
            value: query,
            onInput: (event) => setQuery(event.target.value),
            placeholder: '搜索已安排任务',
          }),

          // 筛选 tabs
          h('div', { style: { display: 'flex', gap: '6px', marginBottom: '12px' } },
            tabButton('all', '全部', tasks.length),
            tabButton('enabled', '已开启', enabledCount),
            tabButton('disabled', '已暂停', disabledCount),
          ),

          error ? h('div', { style: { color: C.danger, marginBottom: '10px', whiteSpace: 'pre-wrap', fontSize: '12px' } }, error) : null,

          // 主体：左列表 + 右详情
          h('div', { style: { display: 'flex', gap: '16px', alignItems: 'flex-start', flexWrap: 'wrap' } },
            h('div', { style: { flex: '1 1 360px', minWidth: 280 } },
              filtered.length === 0
                ? h('p', { style: { color: C.dim, fontSize: '13px', padding: '12px 4px' } },
                    tasks.length === 0 ? '还没有任务。点击右上角「创建」安排第一个自动任务，之后每行右侧会出现「⋯」操作按钮。' : '没有匹配的任务。')
                : filtered.map((task) => h(TaskRow, {
                    key: task.id,
                    task,
                    selected: selected?.id === task.id,
                    onSelect: (t) => setSelectedId(t.id),
                    onRun: (t) => { void runTask(t) },
                    onToggle: (t) => { void toggleTask(t) },
                    onDelete: (t) => setConfirmTask(t),
                  })),
              h('div', { style: { marginTop: '18px' } },
                h('h4', { style: { margin: '0 0 4px', fontSize: '13px', color: C.dim } }, '建议'),
                PRESETS.map((preset) => h(PresetRow, { key: preset.title, preset, onPick: () => openPreset(preset) })),
              ),
            ),

            h('div', { style: { flex: '1 1 420px', minWidth: 320 } },
              selected
                ? h('div', { style: { background: C.panel, border: `1px solid ${C.border}`, borderRadius: '12px', padding: '14px' } },
                    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
                      h('strong', { style: { fontSize: '15px' } }, selected.name),
                      h('span', { style: { fontSize: '12px', color: selected.enabled === false ? C.warn : C.ok } }, selected.enabled === false ? '已暂停' : '活跃'),
                    ),
                    h('div', { style: { fontSize: '12px', color: C.dim, marginTop: '8px', whiteSpace: 'pre-wrap', lineHeight: '1.6' } }, selected.prompt),
                    h('h4', { style: { margin: '16px 0 2px', fontSize: '13px', color: C.dim } }, '详情'),
                    h('div', { style: { marginTop: '4px' } },
                      h(DetailRow, { label: '运行于', value: '新会话' }),
                      h(DetailRow, { label: '项目', value: projectName(selected) }),
                      h(DetailRow, { label: '模型', value: modelLabel(selected) }),
                      h(DetailRow, { label: '频率', value: humanSchedule(selected) }),
                      h(DetailRow, { label: '重复', value: repeatLabel(selected) }),
                      h(DetailRow, { label: '下次运行', value: formatTime(selected.nextRunAt) }),
                      h(DetailRow, { label: '最近状态', value: statusBadge(selected.lastStatus).text }),
                    ),
                    h('div', { style: { display: 'flex', gap: '8px', marginTop: '14px', flexWrap: 'wrap' } },
                      h(Btn, { kind: 'primary', onClick: () => runTask(selected) }, '立即运行'),
                      h(Btn, { onClick: () => toggleTask(selected) }, selected.enabled === false ? '启用' : '暂停'),
                      h(Btn, { kind: 'ghost', onClick: () => openEdit(selected) }, '编辑'),
                      h(Btn, { kind: 'danger', onClick: () => deleteTask(selected) }, '删除'),
                    ),
                    h('h4', { style: { margin: '18px 0 6px', fontSize: '13px', color: C.dim } }, '运行历史记录'),
                    runsForSelected.length === 0
                      ? h('p', { style: { color: C.faint, fontSize: '12px' } }, '暂无运行记录。')
                      : runsForSelected.map((run) => {
                          const badge = statusBadge(run.status)
                          return h('div', { key: run.id, style: { padding: '8px 0', borderBottom: `1px solid ${C.border}`, fontSize: '12px' } },
                            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' } },
                              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, selected.name),
                              h('span', { style: { color: badge.color, flex: '0 0 auto' } }, badge.text),
                            ),
                            h('div', { style: { color: C.dim, marginTop: '3px', display: 'flex', justifyContent: 'space-between', gap: '8px' } },
                              h('span', null, formatTimeAgo(run.startedAt)),
                              h('span', null, run.source === 'manual' ? '手动' : '调度'),
                            ),
                            run.summary
                              ? h('div', { style: { color: C.dim, marginTop: '4px', whiteSpace: 'pre-wrap', maxHeight: '60px', overflow: 'hidden' } }, run.summary)
                              : null,
                          )
                        }),
                  )
                : h('div', { style: { background: C.panel, border: `1px solid ${C.border}`, borderRadius: '12px', padding: '26px 16px', textAlign: 'center', color: C.faint, fontSize: '13px' } },
                    '选择左侧任务查看详情与运行历史记录。',
                  ),
            ),
          ),
        ),

        formOpen ? h(TaskFormModal, {
          form,
          setForm,
          editingId,
          busy,
          error,
          modelGroups,
          modelLoading,
          modelError,
          onSubmit: submit,
          onClose: () => {
            setFormOpen(false)
            setEditingId(null)
            setError('')
          },
        }) : null,

        confirmTask ? h(ConfirmDialog, {
          task: confirmTask,
          busy,
          onCancel: () => setConfirmTask(null),
          onConfirm: () => { void deleteTask(confirmTask) },
        }) : null,
      )
    }

    function apply(ctx) {
      // 读取当前 desktop 可读的模型目录（与会话无关的 llm.models 目录），
      // 供创建/编辑弹窗的 provider/model 下拉选择。
      const loadModels = async () => {
        const connection = ctx.connection
        if (!connection) throw new Error('connection service unavailable')
        const { result } = await connection.api.llm.models({})
        if (!result?.ok) throw new Error(result?.error?.message || result?.error?.code || 'llm.models failed')
        return result.value
      }

      // 设置页里的「任务编排」区块（保留，方便从设置入口进入）
      try {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'task-orchestrator',
          order: 250,
          label: () => '任务编排',
          inject: () => ({ loadModels }),
        }, TaskSection))
      } catch (error) {
        console.error('[dsh-task-orchestrator] settings section load error:', error)
      }

      // 仿 Codex：在会话视图顶部固定一个「已安排」视图入口（对话/轨迹旁），
      // 点击后直接进入任务编辑、查看与编排。
      try {
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'task-orchestrator-tasks',
          order: 20,
          label: () => '已安排',
          inject: () => ({ loadModels }),
        }, TaskSection))
      } catch (error) {
        console.error('[dsh-task-orchestrator] conversation view load error:', error)
      }
    }

    exports.apply = apply
    exports.inject = ['slots', 'connection']
    return module.exports
  },
})
