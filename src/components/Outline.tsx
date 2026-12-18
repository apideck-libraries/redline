import { useMemo, useState } from 'react'
import type { PresenceUser, Thread } from '../api'
import { HTTP_METHODS, joinPointer, labelFor } from '../../shared/spec.js'
import { viewRootOf, within, type Diff } from '../review'

/** "/accounts/{accountId}/transactions" -> "…/{accountId}/transactions": the tail is what tells siblings apart. */
const shortPath = (p: string) => (p.length <= 24 ? p : '…/' + p.split('/').slice(-2).join('/'))

interface Item {
  ptr: string
  label: string
  method?: string
  sub?: string
}

interface Group {
  title: string
  items: Item[]
}

function buildGroups(data: any): Group[] {
  const groups: Group[] = [{ title: '', items: [{ ptr: '', label: 'Overview' }] }]
  const paths: Item[] = []
  for (const [path, item] of Object.entries<any>(data?.paths ?? {})) {
    const methods = HTTP_METHODS.filter((m) => item?.[m])
    if (Array.isArray(item?.parameters) || methods.length === 0) paths.push({ ptr: joinPointer(['paths', path]), label: path })
    for (const m of methods) paths.push({ ptr: joinPointer(['paths', path, m]), label: path, method: m, sub: item[m]?.summary })
  }
  if (paths.length) groups.push({ title: 'Paths', items: paths })
  for (const [kind, entries] of Object.entries<any>(data?.components ?? {})) {
    if (!entries || typeof entries !== 'object') continue
    const items = Object.keys(entries).map((name) => ({ ptr: joinPointer(['components', kind, name]), label: name }))
    if (items.length) groups.push({ title: kind.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()), items })
  }
  if (data?.definitions)
    groups.push({
      title: 'Definitions',
      items: Object.keys(data.definitions).map((name) => ({ ptr: joinPointer(['definitions', name]), label: name })),
    })
  const other = Object.keys(data ?? {}).filter(
    (k) =>
      ![
        'openapi',
        'swagger',
        'info',
        'servers',
        'tags',
        'security',
        'paths',
        'components',
        'definitions',
        'externalDocs',
        'host',
        'basePath',
        'schemes',
      ].includes(k),
  )
  if (other.length) groups.push({ title: 'Other', items: other.map((k) => ({ ptr: joinPointer([k]), label: k })) })
  return groups
}

interface Props {
  data: any
  threads: Thread[]
  active: string
  diff: Diff | null
  presence: PresenceUser[]
  meId: string
  onSelect: (ptr: string) => void
}

export function Outline({ data, threads, active, diff, presence, meId, onSelect }: Props) {
  const [filter, setFilter] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const groups = useMemo(() => buildGroups(data), [data])

  const counts = useMemo(() => {
    const m = new Map<string, number>()
    for (const t of threads) if (t.status === 'open') m.set(viewRootOf(t.pointer), (m.get(viewRootOf(t.pointer)) ?? 0) + 1)
    return m
  }, [threads])

  const others = presence.filter((p) => p.id !== meId && p.pointer !== null)
  const q = filter.trim().toLowerCase()

  const mark = (ptr: string) => {
    if (!diff) return null
    if (diff.added.has(ptr)) return 'added'
    for (const p of diff.changed) if (within(p, ptr) && ptr !== '') return 'changed'
    for (const p of diff.added) if (within(p, ptr) && ptr !== '') return 'changed'
    return null
  }

  return (
    <nav className="outline">
      <div className="outline-search">
        <input placeholder="Filter operations and schemas" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="outline-scroll">
        {groups.map((g) => {
          const items = q ? g.items.filter((i) => `${i.method ?? ''} ${i.label} ${i.sub ?? ''}`.toLowerCase().includes(q)) : g.items
          if (!items.length) return null
          const isCollapsed = collapsed.has(g.title) && !q
          return (
            <div key={g.title || 'root'} className="outline-group">
              {g.title && (
                <button
                  className="outline-title"
                  onClick={() =>
                    setCollapsed((s) => {
                      const n = new Set(s)
                      if (n.has(g.title)) n.delete(g.title)
                      else n.add(g.title)
                      return n
                    })
                  }
                >
                  <span className={`caret ${isCollapsed ? '' : 'open'}`}>▸</span>
                  {g.title}
                  <span className="muted small">{g.items.length}</span>
                </button>
              )}
              {!isCollapsed &&
                items.map((i) => {
                  const viewers = others.filter((p) => viewRootOf(p.pointer!) === i.ptr)
                  const d = mark(i.ptr)
                  return (
                    <button
                      key={i.ptr}
                      className={`outline-item ${active === i.ptr ? 'active' : ''}`}
                      onClick={() => onSelect(i.ptr)}
                      title={i.sub ?? i.label}
                    >
                      {i.method && <span className={`method xs m-${i.method}`}>{i.method.toUpperCase()}</span>}
                      <span className="outline-label">{i.method ? shortPath(i.label) : i.label}</span>
                      {d && (
                        <span className={`diff-dot ${d}`} title={d === 'added' ? 'Added in this version' : 'Changed in this version'} />
                      )}
                      {viewers.map((v) => (
                        <span key={v.id} className="viewer-dot" style={{ background: v.color }} title={`${v.name} is here`} />
                      ))}
                      {counts.get(i.ptr) ? <span className="count">{counts.get(i.ptr)}</span> : null}
                    </button>
                  )
                })}
            </div>
          )
        })}
        {diff && diff.removed.length > 0 && (
          <div className="outline-group">
            <div className="outline-title static">Removed since v{diff.base}</div>
            {diff.removed.map((p) => (
              <div key={p} className="outline-item removed" title={p}>
                <span className="outline-label">{labelFor(null, p)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </nav>
  )
}
