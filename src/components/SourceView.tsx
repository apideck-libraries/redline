import { memo, useEffect, useMemo, useRef } from 'react'
import type { Thread } from '../api'
import { pointerForLine } from '../../shared/spec.js'
import { Avatar } from '../lib'
import type { Index } from '../review'

interface Props {
  index: Index
  threads: Thread[]
  selected: string | undefined
  selectedThread: string | undefined
  commentMode: boolean
  onLine: (pointer: string, el: HTMLElement) => void
  onThread: (t: Thread) => void
}

// Light YAML colouring: keys, comments, strings, numbers. Text only, no HTML.
function Line({ text }: { text: string }) {
  const comment = text.match(/^(\s*)(#.*)$/)
  if (comment)
    return (
      <>
        <span>{comment[1]}</span>
        <span className="tk-comment">{comment[2]}</span>
      </>
    )
  const kv = text.match(/^(\s*(?:-\s+)?)("[^"]*"|'[^']*'|[^\s:#'"][^:#]*?)(:)(\s.*|$)/)
  if (!kv) return <span className={/^\s*-\s/.test(text) ? '' : 'tk-plain'}>{text}</span>
  const [, lead, key, colon, rest] = kv
  const trimmed = rest.trim()
  const valueClass = /^['"]/.test(trimmed)
    ? 'tk-string'
    : /^-?\d[\d.]*$/.test(trimmed)
      ? 'tk-number'
      : /^(true|false|null)$/.test(trimmed)
        ? 'tk-bool'
        : /^[|>]/.test(trimmed)
          ? 'tk-block'
          : 'tk-value'
  return (
    <>
      <span>{lead}</span>
      <span className={key === '$ref' ? 'tk-ref' : 'tk-key'}>{key}</span>
      <span>{colon}</span>
      <span className={valueClass}>{rest}</span>
    </>
  )
}

const Lines = memo(function Lines({ lines }: { lines: string[] }) {
  return (
    <>
      {lines.map((l, i) => (
        <div key={i} className="src-line" data-line={i + 1}>
          <span className="ln">{i + 1}</span>
          <span className="code">
            <Line text={l} />
          </span>
        </div>
      ))}
    </>
  )
})

export function SourceView({ index, threads, selected, selectedThread, commentMode, onLine, onThread }: Props) {
  const scroller = useRef<HTMLDivElement>(null)
  const range = selected !== undefined ? index.nodes.get(selected) : undefined

  // Threads by the line of their node in this version.
  const byLine = useMemo(() => {
    const m = new Map<number, Thread[]>()
    for (const t of threads) {
      const line = index.nodes.get(t.pointer)?.line
      if (line) m.set(line, [...(m.get(line) ?? []), t])
    }
    return m
  }, [threads, index])

  useEffect(() => {
    if (!range || !scroller.current) return
    const el = scroller.current.querySelector<HTMLElement>(`[data-line="${range.line}"]`)
    if (!el) return
    const box = scroller.current.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    if (r.top < box.top + 40 || r.top > box.bottom - 80) scroller.current.scrollTop += r.top - box.top - 120
  }, [range?.line, selected])

  return (
    <div
      className={`source ${commentMode ? 'commenting' : ''}`}
      role="presentation"
      ref={scroller}
      onClick={(e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>('[data-line]')
        if (!el) return
        onLine(pointerForLine(index, Number(el.dataset.line)), el)
      }}
    >
      {range && (
        <div
          className="src-range"
          style={{
            top: `calc(${range.line - 1} * var(--line-h) + 8px)`,
            height: `calc(${range.endLine - range.line + 1} * var(--line-h))`,
          }}
        />
      )}
      <div className="src-gutter-pins">
        {[...byLine.entries()].map(([line, ts]) => (
          <button
            key={line}
            className={`gutter-pin ${ts.some((t) => t.id === selectedThread) ? 'active' : ''} ${ts.every((t) => t.status === 'resolved') ? 'resolved' : ''}`}
            style={{ top: `calc(${line - 1} * var(--line-h) + 8px)` }}
            onClick={(e) => {
              e.stopPropagation()
              onThread(ts.find((t) => t.status === 'open') ?? ts[0])
            }}
            title={`${ts.length} thread${ts.length === 1 ? '' : 's'}`}
          >
            <Avatar name={ts[0].comments[0]?.author ?? '?'} color={ts[0].comments[0]?.color} size={16} />
            {ts.length > 1 && <span className="pin-count">{ts.length}</span>}
          </button>
        ))}
      </div>
      <Lines lines={index.lines} />
    </div>
  )
}
