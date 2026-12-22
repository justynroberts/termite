import { useEffect, useState, type JSX } from 'react'
import { v4 as uuid } from 'uuid'
import type { Runbook, RunbookStep, RunbookVariable } from '../../../shared/types'
import { useApp } from '../state'
import {
  IconChevronDown, IconChevronUp, IconEdit, IconPlay, IconPlus, IconRunbook, IconSparkle, IconTrash
} from '../icons'

/** The {{placeholders}} actually present in a runbook's commands, in order of first use. */
export function scanVariables(steps: RunbookStep[]): string[] {
  const found: string[] = []
  for (const step of steps) {
    for (const m of step.command.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) {
      if (!found.includes(m[1])) found.push(m[1])
    }
  }
  return found
}

function newStep(): RunbookStep {
  return {
    id: uuid(),
    name: '',
    command: '',
    hostIds: [],
    parallel: true,
    continueOnError: false,
    shell: 'default'
  }
}

export default function RunbooksPanel(): JSX.Element {
  const { runbooks, refreshRunbooks, runRunbook, hosts, toast } = useApp()
  const [editing, setEditing] = useState<Runbook | null>(null)
  const [filling, setFilling] = useState<Runbook | null>(null)

  const run = (rb: Runbook): void => {
    const bad = rb.steps.find((s) => s.hostIds.length === 0 && (s.targetTags?.length ?? 0) === 0)
    if (rb.steps.length === 0 || bad) {
      toast(bad ? `Step "${bad.name || '?'}" has no target hosts or tags` : 'Runbook has no steps', 'warn')
      return
    }
    // a runbook with {{placeholders}} collects their values before anything runs
    if (scanVariables(rb.steps).length > 0) setFilling(rb)
    else runRunbook(rb)
  }

  const remove = async (rb: Runbook): Promise<void> => {
    if (!confirm(`Delete runbook "${rb.name}"?`)) return
    await window.termite.runbooks.delete(rb.id)
    refreshRunbooks()
  }

  return (
    <>
      <div className="sidebar-header">
        <span className="sidebar-title">Runbooks</span>
        <button
          className="icon-btn"
          title="New runbook"
          onClick={() =>
            setEditing({ id: uuid(), name: '', description: '', steps: [newStep()], createdAt: Date.now() })
          }
        >
          <IconPlus size={16} />
        </button>
      </div>
      <div className="sidebar-body">
        {runbooks.length === 0 && (
          <div style={{ padding: '20px 10px', color: 'var(--text-2)', fontSize: 13, textAlign: 'center' }}>
            Orchestrate commands across hosts in ordered steps — updates, deploys, health checks.
            Create one with ＋ or draft it with AI.
          </div>
        )}
        {runbooks.map((rb) => (
          <div key={rb.id} className="panel-list-item" onDoubleClick={() => run(rb)} title="Double-click to run">
            <IconRunbook size={15} />
            <div className="info">
              <div className="name">{rb.name || '(unnamed)'}</div>
              <div className="meta">
                {rb.steps.length} step{rb.steps.length === 1 ? '' : 's'}
                {rb.description ? ` · ${rb.description}` : ''}
              </div>
            </div>
            <div className="actions">
              <button className="icon-btn" title="Run" onClick={() => run(rb)}>
                <IconPlay size={15} />
              </button>
              <button className="icon-btn" title="Edit" onClick={() => setEditing(structuredClone(rb))}>
                <IconEdit size={15} />
              </button>
              <button className="icon-btn danger" title="Delete" onClick={() => remove(rb)}>
                <IconTrash size={15} />
              </button>
            </div>
          </div>
        ))}
      </div>
      {editing && (
        <RunbookEditor
          runbook={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            refreshRunbooks()
          }}
        />
      )}
      {filling && (
        <VariablesForm
          runbook={filling}
          onCancel={() => setFilling(null)}
          onRun={(values) => {
            setFilling(null)
            runRunbook(filling, values)
          }}
        />
      )}
    </>
  )
}

/**
 * Collects a value for every {{placeholder}} the runbook's commands use,
 * prefilled from the runbook's declared defaults. Nothing runs until this
 * submits, and the runner refuses any placeholder left without a value.
 */
function VariablesForm({
  runbook, onCancel, onRun
}: {
  runbook: Runbook
  onCancel: () => void
  onRun: (values: Record<string, string>) => void
}): JSX.Element {
  const names = scanVariables(runbook.steps)
  const meta = new Map((runbook.variables ?? []).map((v) => [v.name, v]))
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(names.map((n) => [n, meta.get(n)?.default ?? '']))
  )
  const missing = names.filter((n) => !values[n]?.trim())

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented) onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  return (
    <div className="modal-backdrop">
      <div className="modal" style={{ width: 460 }}>
        <div className="modal-header">Run {runbook.name}</div>
        <div className="modal-body">
          <div className="form-grid">
            {names.map((n) => (
              <VariableInput
                key={n}
                name={n}
                description={meta.get(n)?.description}
                value={values[n] ?? ''}
                autoFocus={n === names[0]}
                onChange={(v) => setValues((prev) => ({ ...prev, [n]: v }))}
              />
            ))}
          </div>
          <div className="hint" style={{ marginTop: 10 }}>
            Values are inserted into commands exactly as typed.
          </div>
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={onCancel}>Cancel</button>
          <button className="btn primary" disabled={missing.length > 0} onClick={() => onRun(values)}>
            Run
          </button>
        </div>
      </div>
    </div>
  )
}

function VariableMetaRow({
  name, description, defaultValue, onDescription, onDefault
}: {
  name: string
  description: string
  defaultValue: string
  onDescription: (v: string) => void
  onDefault: (v: string) => void
}): JSX.Element {
  return (
    <>
      <label><code className="inline">{`{{${name}}}`}</code></label>
      <div style={{ display: 'flex', gap: 6 }}>
        <input
          type="text"
          placeholder="description"
          value={description}
          onChange={(e) => onDescription(e.target.value)}
        />
        <input
          type="text"
          placeholder="default"
          value={defaultValue}
          onChange={(e) => onDefault(e.target.value)}
        />
      </div>
    </>
  )
}

function VariableInput({
  name, description, value, autoFocus, onChange
}: {
  name: string
  description?: string
  value: string
  autoFocus: boolean
  onChange: (v: string) => void
}): JSX.Element {
  return (
    <>
      <label title={description}>{name}</label>
      <input
        type="text"
        value={value}
        autoFocus={autoFocus}
        placeholder={description ?? ''}
        onChange={(e) => onChange(e.target.value)}
      />
    </>
  )
}

function RunbookEditor({
  runbook, onClose, onSaved
}: {
  runbook: Runbook
  onClose: () => void
  onSaved: () => void
}): JSX.Element {
  const { hosts, toast, settings } = useApp()
  const [form, setForm] = useState<Runbook>(runbook)
  const [aiPrompt, setAiPrompt] = useState('')
  const [aiBusy, setAiBusy] = useState(false)

  // Esc closes, but a drafted runbook is too much work to lose silently
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (JSON.stringify(form) === JSON.stringify(runbook) || confirm('Discard unsaved changes to this runbook?')) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [form, runbook, onClose])

  const setStep = (id: string, patch: Partial<RunbookStep>): void =>
    setForm((f) => ({ ...f, steps: f.steps.map((s) => (s.id === id ? { ...s, ...patch } : s)) }))

  const moveStep = (idx: number, dir: -1 | 1): void =>
    setForm((f) => {
      const steps = [...f.steps]
      const j = idx + dir
      if (j < 0 || j >= steps.length) return f
      ;[steps[idx], steps[j]] = [steps[j], steps[idx]]
      return { ...f, steps }
    })

  const toggleHost = (step: RunbookStep, hostId: string): void =>
    setStep(step.id, {
      hostIds: step.hostIds.includes(hostId)
        ? step.hostIds.filter((h) => h !== hostId)
        : [...step.hostIds, hostId]
    })

  const toggleTag = (step: RunbookStep, tag: string): void => {
    const current = step.targetTags ?? []
    setStep(step.id, {
      targetTags: current.includes(tag) ? current.filter((t) => t !== tag) : [...current, tag]
    })
  }

  /** Every tag in use across the host vault, so the picker offers real ones only. */
  const allTags = [...new Set(hosts.flatMap((h) => h.tags ?? []).map((t) => t.trim()).filter(Boolean))].sort()

  /**
   * What the step will actually hit, counted the way the runner counts it. The
   * point of a tag is that this number can change without the runbook changing,
   * so it is worth showing before anyone presses run.
   */
  const targetSummary = (step: RunbookStep): string => {
    const wanted = new Set((step.targetTags ?? []).map((t) => t.toLowerCase()))
    const matched = new Set(step.hostIds)
    if (wanted.size > 0) {
      for (const h of hosts) {
        if (h.tags?.some((t) => wanted.has(t.trim().toLowerCase()))) matched.add(h.id)
      }
    }
    const n = matched.size
    if (n === 0) return 'No hosts targeted — this step would fail.'
    const named = step.hostIds.length
    const byTag = n - named > 0 ? `, ${n - named} by tag` : ''
    return `${n} host${n === 1 ? '' : 's'} targeted${byTag}. Tags are resolved when the run starts.`
  }

  const draftWithAI = async (): Promise<void> => {
    if (!aiPrompt.trim()) return
    setAiBusy(true)
    try {
      const res = await window.termite.ai.run({ kind: 'draft-runbook', prompt: aiPrompt })
      if (!res.ok || !res.text) throw new Error(res.error ?? 'no response')
      const raw = res.text.replace(/^```\w*\s*/m, '').replace(/```\s*$/m, '').trim()
      interface DraftStep { name?: string; command?: string; parallel?: boolean; continueOnError?: boolean; timeoutSec?: number }
      interface Draft { name?: string; variables?: RunbookVariable[]; steps?: DraftStep[] }
      const parsed = JSON.parse(raw) as Draft | DraftStep[]
      // the model now replies with an object; a bare array of steps is the old shape
      const draft: Draft = Array.isArray(parsed) ? { steps: parsed } : parsed
      const steps = (draft.steps ?? []).filter((p) => typeof p.command === 'string' && p.command.trim())
      if (steps.length === 0) throw new Error('unexpected AI response shape')
      const variables = (draft.variables ?? []).filter(
        (v): v is RunbookVariable => typeof v?.name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v.name)
      )
      const defaultHosts = form.steps[0]?.hostIds ?? []
      setForm((f) => ({
        ...f,
        name: f.name || draft.name || aiPrompt.slice(0, 48),
        variables: variables.length ? variables : f.variables,
        steps: steps.map((p) => ({
          id: uuid(),
          name: p.name ?? '',
          command: p.command ?? '',
          hostIds: defaultHosts,
          parallel: p.parallel ?? true,
          continueOnError: p.continueOnError ?? false,
          timeoutSec: typeof p.timeoutSec === 'number' && p.timeoutSec > 0 ? Math.min(p.timeoutSec, 86_400) : undefined,
          shell: 'default' as const
        }))
      }))
      toast(`AI drafted ${steps.length} steps — review commands and assign hosts`)
    } catch (err) {
      toast(`AI draft failed: ${err instanceof Error ? err.message : err}`, 'error')
    } finally {
      setAiBusy(false)
    }
  }

  const save = async (): Promise<void> => {
    if (!form.name.trim()) {
      toast('Give the runbook a name', 'warn')
      return
    }
    await window.termite.runbooks.save(form)
    onSaved()
  }

  return (
    <div className="modal-backdrop">
      <div className="modal modal-wide">
        <div className="modal-header">{runbook.name ? `Edit ${runbook.name}` : 'New runbook'}</div>
        <div className="modal-body">
          <div className="form-grid">
            <label>Name</label>
            <input type="text" value={form.name} autoFocus onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <label>Description</label>
            <input
              type="text"
              value={form.description ?? ''}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </div>

          {settings.aiEnabled && (
            <div className="ai-draft-row">
              <IconSparkle size={15} />
              <input
                type="text"
                placeholder='Describe the job, e.g. "update all Debian servers with a reboot check"…'
                value={aiPrompt}
                onChange={(e) => setAiPrompt(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && draftWithAI()}
              />
              <button className="btn" disabled={aiBusy} onClick={draftWithAI}>
                {aiBusy ? 'Drafting…' : 'Draft steps'}
              </button>
            </div>
          )}

          {form.steps.map((step, idx) => (
            <div key={step.id} className="step-card">
              <div className="step-card-header">
                <span className="step-number">{idx + 1}</span>
                <input
                  type="text"
                  placeholder="Step name"
                  value={step.name}
                  onChange={(e) => setStep(step.id, { name: e.target.value })}
                />
                <button className="icon-btn" title="Move up" onClick={() => moveStep(idx, -1)}>
                  <IconChevronUp size={14} />
                </button>
                <button className="icon-btn" title="Move down" onClick={() => moveStep(idx, 1)}>
                  <IconChevronDown size={14} />
                </button>
                <button
                  className="icon-btn danger"
                  title="Remove step"
                  onClick={() => setForm((f) => ({ ...f, steps: f.steps.filter((s) => s.id !== step.id) }))}
                >
                  <IconTrash size={14} />
                </button>
              </div>
              <textarea
                className="step-command"
                placeholder={'commands to run, e.g.\nsudo DEBIAN_FRONTEND=noninteractive apt-get update -y'}
                value={step.command}
                rows={3}
                spellCheck={false}
                onChange={(e) => setStep(step.id, { command: e.target.value })}
              />
              <div className="step-hosts">
                {hosts.map((h) => (
                  <label key={h.id} className={`host-chip ${step.hostIds.includes(h.id) ? 'on' : ''}`}>
                    <input
                      type="checkbox"
                      checked={step.hostIds.includes(h.id)}
                      onChange={() => toggleHost(step, h.id)}
                    />
                    {h.label}
                  </label>
                ))}
                {hosts.length === 0 && <span className="hint">No hosts yet — add some in the Hosts panel.</span>}
              </div>
              {allTags.length > 0 && (
                <div className="step-hosts step-tags">
                  <span className="hint step-tags-label">or by tag</span>
                  {allTags.map((tag) => {
                    const on = (step.targetTags ?? []).includes(tag)
                    return (
                      <label key={tag} className={`host-chip tag-chip ${on ? 'on' : ''}`}>
                        <input type="checkbox" checked={on} onChange={() => toggleTag(step, tag)} />
                        {tag}
                      </label>
                    )
                  })}
                </div>
              )}
              <div className="hint step-target-count">{targetSummary(step)}</div>
              <div className="step-opts">
                <label>
                  <input
                    type="checkbox"
                    checked={step.parallel}
                    onChange={(e) => setStep(step.id, { parallel: e.target.checked })}
                  />
                  hosts in parallel
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={step.continueOnError}
                    onChange={(e) => setStep(step.id, { continueOnError: e.target.checked })}
                  />
                  continue on error
                </label>
                <label>
                  shell
                  <select
                    value={step.shell ?? 'default'}
                    onChange={(e) => setStep(step.id, { shell: e.target.value as RunbookStep['shell'] })}
                  >
                    <option value="default">default (login shell)</option>
                    <option value="bash">bash</option>
                    <option value="powershell">PowerShell</option>
                  </select>
                </label>
                <label>
                  timeout&nbsp;
                  <input
                    type="number"
                    className="timeout-input"
                    min={0}
                    placeholder="∞"
                    value={step.timeoutSec || ''}
                    onChange={(e) => setStep(step.id, { timeoutSec: parseInt(e.target.value, 10) || 0 })}
                  />
                  s
                </label>
              </div>
            </div>
          ))}

          <button
            className="btn add-step"
            onClick={() => setForm((f) => ({ ...f, steps: [...f.steps, newStep()] }))}
          >
            <IconPlus size={14} /> Add step
          </button>

          {scanVariables(form.steps).length > 0 && (
            <div className="step-card">
              <div className="step-card-header">
                <span className="step-number">{'{}'}</span>
                <span className="run-step-name">Variables</span>
              </div>
              <div className="hint">
                These {'{{placeholders}}'} appear in the commands above. A form asks for their
                values each time the runbook runs; set a description and default here.
              </div>
              <div className="form-grid" style={{ marginTop: 8 }}>
                {scanVariables(form.steps).map((name) => {
                  const existing = (form.variables ?? []).find((v) => v.name === name)
                  const patch = (p: Partial<RunbookVariable>): void =>
                    setForm((f) => {
                      const rest = (f.variables ?? []).filter((v) => v.name !== name)
                      return { ...f, variables: [...rest, { name, ...existing, ...p }] }
                    })
                  return (
                    <VariableMetaRow
                      key={name}
                      name={name}
                      description={existing?.description ?? ''}
                      defaultValue={existing?.default ?? ''}
                      onDescription={(v) => patch({ description: v })}
                      onDefault={(v) => patch({ default: v })}
                    />
                  )
                })}
              </div>
            </div>
          )}
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" onClick={save}>Save</button>
        </div>
      </div>
    </div>
  )
}
