// The design canvas: one card ("frame") per operation, path or schema, with every
// operation, parameter, response and property rendered as a commentable row (data-ptr).

import type { ReactNode } from 'react'
import { childPointer, getAt, HTTP_METHODS, joinPointer, refToPointer, splitPointer } from '../../shared/spec.js'
import { RichText } from '../lib'
import { useReview } from '../review'
import { TryIt } from './TryIt'

// ---------------------------------------------------------------- building blocks

export function Row({
  ptr,
  className = '',
  children,
  as: Tag = 'div',
}: {
  ptr: string
  className?: string
  children: ReactNode
  as?: 'div' | 'span' | 'li'
}) {
  const { selected, diff } = useReview()
  const cls = ['row', className]
  if (selected === ptr) cls.push('selected')
  if (diff?.added.has(ptr)) cls.push('diff-added')
  else if (diff?.changed.has(ptr)) cls.push('diff-changed')
  return (
    <Tag data-ptr={ptr} className={cls.join(' ')}>
      {children}
    </Tag>
  )
}

function RefLink({ refValue }: { refValue: string }) {
  const { select, commentMode } = useReview()
  const ptr = refToPointer(refValue)
  const name = refValue.split('/').pop()
  if (ptr === null)
    return (
      <span className="ref external" title={refValue}>
        {name}
      </span>
    )
  return (
    <button
      className="ref"
      title={`Go to ${refValue}`}
      onClick={(e) => {
        if (commentMode) return
        e.stopPropagation()
        select(ptr)
      }}
    >
      {name}
    </button>
  )
}

/** Follow local $refs for display (the pointer we comment on stays the usage site). */
function deref(data: any, v: any, depth = 0): any {
  if (v && typeof v === 'object' && typeof v.$ref === 'string' && depth < 10) {
    const p = refToPointer(v.$ref)
    const target = p === null ? undefined : getAt(data, p)
    return target === undefined ? v : deref(data, target, depth + 1)
  }
  return v
}

export function TypeLabel({ schema }: { schema: any }): ReactNode {
  if (!schema || typeof schema !== 'object') return <span className="type muted">any</span>
  if (schema.$ref) return <RefLink refValue={schema.$ref} />
  for (const k of ['oneOf', 'anyOf', 'allOf'] as const) {
    if (Array.isArray(schema[k])) {
      return (
        <span className="type">
          <span className="muted">{k} </span>
          {schema[k].map((s: any, i: number) => (
            <span key={i}>
              {i > 0 && <span className="muted"> {k === 'allOf' ? '&' : '|'} </span>}
              <TypeLabel schema={s} />
            </span>
          ))}
        </span>
      )
    }
  }
  const type = Array.isArray(schema.type) ? schema.type.join(' | ') : schema.type
  if (type === 'array' || schema.items) {
    return (
      <span className="type">
        array<span className="muted">&lt;</span>
        <TypeLabel schema={schema.items} />
        <span className="muted">&gt;</span>
      </span>
    )
  }
  return (
    <span className="type">
      {type ?? (schema.properties ? 'object' : 'any')}
      {schema.format && <span className="muted">({schema.format})</span>}
      {schema.nullable && <span className="muted"> | null</span>}
    </span>
  )
}

function Constraints({ schema }: { schema: any }) {
  if (!schema || typeof schema !== 'object') return null
  const bits: string[] = []
  if (schema.pattern) bits.push(`pattern ${schema.pattern}`)
  if (schema.minLength !== undefined) bits.push(`min length ${schema.minLength}`)
  if (schema.maxLength !== undefined) bits.push(`max length ${schema.maxLength}`)
  if (schema.minimum !== undefined) bits.push(`≥ ${schema.minimum}`)
  if (schema.maximum !== undefined) bits.push(`≤ ${schema.maximum}`)
  if (schema.minItems !== undefined) bits.push(`min items ${schema.minItems}`)
  if (schema.maxItems !== undefined) bits.push(`max items ${schema.maxItems}`)
  if (schema.default !== undefined) bits.push(`default ${JSON.stringify(schema.default)}`)
  if (schema.readOnly) bits.push('read-only')
  if (schema.writeOnly) bits.push('write-only')
  if (schema.deprecated) bits.push('deprecated')
  if (!bits.length) return null
  return <span className="constraints">{bits.join(' · ')}</span>
}

function EnumChips({ ptr, values }: { ptr: string; values: unknown[] }) {
  return (
    <div className="chips">
      {values.slice(0, 60).map((v, i) => (
        <Row key={i} as="span" ptr={childPointer(ptr, i)} className="chip">
          {String(v)}
        </Row>
      ))}
      {values.length > 60 && <span className="muted small">+{values.length - 60} more</span>}
    </div>
  )
}

function Description({ ptr, text }: { ptr: string; text: unknown }) {
  if (typeof text !== 'string' || !text.trim()) return null
  return (
    <Row ptr={ptr} className="description">
      <RichText text={text.trim()} />
    </Row>
  )
}

/** A titled block of a card. With ptr, the block itself is a node: comments on a whole list land here. */
function Section({ title, children, count, ptr }: { title: string; children: ReactNode; count?: number; ptr?: string }) {
  return (
    <section className="card-section" data-ptr={ptr}>
      <h4>
        {title}
        {count !== undefined && <span className="count">{count}</span>}
      </h4>
      {children}
    </section>
  )
}

function Example({ ptr, value }: { ptr: string; value: unknown }) {
  return (
    <Row ptr={ptr} className="example">
      <pre>{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>
    </Row>
  )
}

// ---------------------------------------------------------------- schema

function PropertyRows({ ptr, schema, depth }: { ptr: string; schema: any; depth: number }) {
  const props = schema?.properties
  if (!props || typeof props !== 'object') return null
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required : [])
  return (
    <div className="props" style={{ ['--depth' as string]: depth }}>
      {Object.entries(props).map(([name, prop]: [string, any]) => {
        const pPtr = childPointer(childPointer(ptr, 'properties'), name)
        const inner = prop?.items && !prop.items.$ref ? prop.items : null
        return (
          <div key={name} className="prop-wrap">
            <Row ptr={pPtr} className="prop">
              <div className="prop-name">
                <code>{name}</code>
                {required.has(name) && (
                  <span className="req" title="required">
                    *
                  </span>
                )}
              </div>
              <div className="prop-type">
                <TypeLabel schema={prop} />
                <Constraints schema={prop} />
              </div>
              <div className="prop-desc">
                {typeof prop?.description === 'string' && <RichText text={prop.description.trim()} />}
                {Array.isArray(prop?.enum) && <EnumChips ptr={childPointer(pPtr, 'enum')} values={prop.enum} />}
                {prop?.example !== undefined && (
                  <span className="example-inline">
                    e.g. <code>{typeof prop.example === 'string' ? prop.example : JSON.stringify(prop.example)}</code>
                  </span>
                )}
              </div>
            </Row>
            {depth < 5 && prop?.properties && <PropertyRows ptr={pPtr} schema={prop} depth={depth + 1} />}
            {depth < 5 && inner?.properties && <PropertyRows ptr={childPointer(pPtr, 'items')} schema={inner} depth={depth + 1} />}
            {depth < 5 && prop && !prop.$ref && <Composition ptr={pPtr} schema={prop} depth={depth + 1} />}
          </div>
        )
      })}
    </div>
  )
}

function Composition({ ptr, schema, depth }: { ptr: string; schema: any; depth: number }) {
  const parts = (['allOf', 'oneOf', 'anyOf'] as const).filter((k) => Array.isArray(schema?.[k]))
  if (!parts.length) return null
  return (
    <>
      {parts.map((k) => (
        <div key={k} className="composition" style={{ ['--depth' as string]: depth }}>
          <span className="composition-kind">{k}</span>
          {schema[k].map((s: any, i: number) => {
            const p = childPointer(childPointer(ptr, k), i)
            return (
              <div key={i}>
                <Row ptr={p} className="composition-item">
                  <TypeLabel schema={s} />
                  {s?.description && <span className="muted"> {String(s.description).slice(0, 140)}</span>}
                </Row>
                {s && !s.$ref && s.properties && <PropertyRows ptr={p} schema={s} depth={depth} />}
              </div>
            )
          })}
        </div>
      ))}
    </>
  )
}

const SCHEMA_HANDLED = new Set([
  'type',
  'title',
  'description',
  'properties',
  'required',
  'enum',
  'items',
  'allOf',
  'oneOf',
  'anyOf',
  'example',
  'examples',
  'format',
  'nullable',
  'deprecated',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'default',
  'readOnly',
  'writeOnly',
  'minItems',
  'maxItems',
])

function SchemaCard({ ptr, name, schema }: { ptr: string; name: string; schema: any }) {
  const rest = Object.entries(schema ?? {}).filter(([k]) => !SCHEMA_HANDLED.has(k))
  return (
    <article className="card">
      <Row ptr={ptr} className="card-head">
        <span className="kind-badge schema">Schema</span>
        <h3>{name}</h3>
        <TypeLabel schema={schema?.$ref ? schema : { ...schema, description: undefined }} />
        <Constraints schema={schema} />
      </Row>
      <Description ptr={childPointer(ptr, 'description')} text={schema?.description} />
      {Array.isArray(schema?.enum) && (
        <Section title="Values" count={schema.enum.length}>
          <Row ptr={childPointer(ptr, 'enum')} className="enum-row">
            <EnumChips ptr={childPointer(ptr, 'enum')} values={schema.enum} />
          </Row>
        </Section>
      )}
      <Composition ptr={ptr} schema={schema} depth={0} />
      {schema?.properties && (
        <Section title="Properties" count={Object.keys(schema.properties).length}>
          <PropertyRows ptr={ptr} schema={schema} depth={0} />
        </Section>
      )}
      {schema?.items && (
        <Section title="Items">
          <Row ptr={childPointer(ptr, 'items')} className="prop">
            <TypeLabel schema={schema.items} />
          </Row>
          {!schema.items.$ref && schema.items.properties && (
            <PropertyRows ptr={childPointer(ptr, 'items')} schema={schema.items} depth={1} />
          )}
        </Section>
      )}
      {schema?.example !== undefined && (
        <Section title="Example">
          <Example ptr={childPointer(ptr, 'example')} value={schema.example} />
        </Section>
      )}
      {rest.length > 0 && (
        <Section title="Other">
          {rest.map(([k, v]) => (
            <Tree key={k} ptr={childPointer(ptr, k)} name={k} value={v} depth={0} />
          ))}
        </Section>
      )}
    </article>
  )
}

// ---------------------------------------------------------------- operation

function ParameterRows({ items }: { items: { ptr: string; param: any }[] }) {
  const { data } = useReview()
  return (
    <div className="params">
      {items.map(({ ptr, param }) => {
        const p = deref(data, param) ?? {}
        return (
          <Row key={ptr} ptr={ptr} className="param">
            <div className="prop-name">
              <code>{p.name ?? '?'}</code>
              {p.required && (
                <span className="req" title="required">
                  *
                </span>
              )}
              <span className="param-in">{p.in}</span>
            </div>
            <div className="prop-type">
              <TypeLabel schema={p.schema ?? (p.type ? p : undefined)} />
              <Constraints schema={p.schema} />
              {param?.$ref && (
                <span className="via">
                  via <RefLink refValue={param.$ref} />
                </span>
              )}
            </div>
            <div className="prop-desc">
              {typeof p.description === 'string' && <RichText text={p.description.trim()} />}
              {Array.isArray(p.schema?.enum) && (
                <EnumChips ptr={childPointer(childPointer(ptr, 'schema'), 'enum')} values={p.schema.enum} />
              )}
            </div>
          </Row>
        )
      })}
    </div>
  )
}

function Content({ ptr, content }: { ptr: string; content: any }) {
  if (!content || typeof content !== 'object') return null
  return (
    <>
      {Object.entries(content).map(([ct, media]: [string, any]) => {
        const mPtr = childPointer(ptr, ct)
        const sPtr = childPointer(mPtr, 'schema')
        const schema = media?.schema
        return (
          <div key={ct} className="media">
            <Row ptr={schema ? sPtr : mPtr} className="media-row">
              <span className="ct">{ct}</span>
              <TypeLabel schema={schema} />
            </Row>
            {schema && !schema.$ref && schema.properties && <PropertyRows ptr={sPtr} schema={schema} depth={1} />}
            {media?.examples && (
              <div className="example-list">
                {Object.entries(media.examples).map(([name, ex]: [string, any]) => (
                  <Row key={name} ptr={childPointer(childPointer(mPtr, 'examples'), name)} className="example-ref">
                    <span className="muted">example</span> {name}
                    {ex?.$ref && (
                      <>
                        {' '}
                        → <RefLink refValue={ex.$ref} />
                      </>
                    )}
                  </Row>
                ))}
              </div>
            )}
          </div>
        )
      })}
    </>
  )
}

const OP_HANDLED = new Set([
  'summary',
  'description',
  'operationId',
  'tags',
  'parameters',
  'requestBody',
  'responses',
  'security',
  'deprecated',
])

function statusClass(code: string) {
  return code.startsWith('2') ? 's2' : code.startsWith('3') ? 's3' : code.startsWith('4') ? 's4' : code.startsWith('5') ? 's5' : 'sx'
}

function OperationCard({ ptr }: { ptr: string }) {
  const { data } = useReview()
  const [, path, method] = splitPointer(ptr)
  const op = getAt(data, ptr) ?? {}
  const pathItem = getAt(data, joinPointer(['paths', path])) ?? {}
  const params = [
    ...(Array.isArray(pathItem.parameters)
      ? pathItem.parameters.map((p: any, i: number) => ({ ptr: joinPointer(['paths', path, 'parameters', String(i)]), param: p }))
      : []),
    ...(Array.isArray(op.parameters)
      ? op.parameters.map((p: any, i: number) => ({ ptr: childPointer(childPointer(ptr, 'parameters'), i), param: p }))
      : []),
  ]
  const rest = Object.entries(op).filter(([k]) => !OP_HANDLED.has(k))
  return (
    <article className="card">
      <Row ptr={ptr} className="card-head op-head">
        <span className={`method m-${method}`}>{method.toUpperCase()}</span>
        <h3 className="path">
          {String(path)
            .split(/(\{[^}]+\})/)
            .map((part: string, i: number) =>
              part.startsWith('{') ? (
                <span key={i} className="path-param">
                  {part}
                </span>
              ) : (
                part
              ),
            )}
        </h3>
        {op.deprecated && <span className="tag warn">deprecated</span>}
      </Row>
      <div className="op-meta">
        {op.summary && (
          <Row ptr={childPointer(ptr, 'summary')} className="summary">
            {op.summary}
          </Row>
        )}
        {op.operationId && (
          <Row ptr={childPointer(ptr, 'operationId')} className="meta-line">
            <span className="muted">operationId</span> <code>{op.operationId}</code>
          </Row>
        )}
        {Array.isArray(op.tags) && op.tags.length > 0 && (
          <Row ptr={childPointer(ptr, 'tags')} className="meta-line">
            {op.tags.map((t: string) => (
              <span key={t} className="tag">
                {t}
              </span>
            ))}
          </Row>
        )}
      </div>
      <TryIt key={ptr} path={path} method={method} op={op} pathItem={pathItem} />
      <Description ptr={childPointer(ptr, 'description')} text={op.description} />
      {params.length > 0 && (
        <Section title="Parameters" count={params.length} ptr={childPointer(ptr, 'parameters')}>
          <ParameterRows items={params} />
        </Section>
      )}
      {op.requestBody && (
        <Section title="Request body" ptr={childPointer(ptr, 'requestBody')}>
          <Row ptr={childPointer(ptr, 'requestBody')} className="meta-line">
            {op.requestBody.$ref ? (
              <RefLink refValue={op.requestBody.$ref} />
            ) : op.requestBody.required ? (
              <span className="tag">required</span>
            ) : (
              <span className="muted">optional</span>
            )}
            {op.requestBody.description && <span> {op.requestBody.description}</span>}
          </Row>
          <Content ptr={childPointer(childPointer(ptr, 'requestBody'), 'content')} content={op.requestBody.content} />
        </Section>
      )}
      {op.responses && (
        <Section title="Responses" count={Object.keys(op.responses).length} ptr={childPointer(ptr, 'responses')}>
          {Object.entries(op.responses).map(([code, resp]: [string, any]) => {
            const rPtr = childPointer(childPointer(ptr, 'responses'), code)
            const r = deref(data, resp) ?? {}
            return (
              <div key={code} className="response">
                <Row ptr={rPtr} className="response-row">
                  <span className={`status ${statusClass(code)}`}>{code}</span>
                  <span className="response-desc">{r.description}</span>
                  {resp?.$ref && <RefLink refValue={resp.$ref} />}
                </Row>
                {!resp?.$ref && <Content ptr={childPointer(rPtr, 'content')} content={resp?.content} />}
                {resp?.$ref && r.content && (
                  <div className="media">
                    {Object.entries(r.content).map(([ct, m]: [string, any]) => (
                      <div key={ct} className="media-row ghost">
                        <span className="ct">{ct}</span>
                        <TypeLabel schema={m?.schema} />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </Section>
      )}
      {op.security && (
        <Section title="Security">
          <Row ptr={childPointer(ptr, 'security')} className="meta-line">
            {op.security.length === 0 ? (
              <span className="muted">none</span>
            ) : (
              op.security.map((s: any, i: number) => (
                <span key={i} className="tag">
                  {Object.entries(s)
                    .map(([k, v]) => `${k}${Array.isArray(v) && v.length ? ': ' + v.join(', ') : ''}`)
                    .join(' + ')}
                </span>
              ))
            )}
          </Row>
        </Section>
      )}
      {rest.length > 0 && (
        <Section title="Other">
          {rest.map(([k, v]) => (
            <Tree key={k} ptr={childPointer(ptr, k)} name={k} value={v} depth={0} />
          ))}
        </Section>
      )}
    </article>
  )
}

// ---------------------------------------------------------------- generic tree

function Tree({ ptr, name, value, depth }: { ptr: string; name: string; value: unknown; depth: number }) {
  const isObj = value !== null && typeof value === 'object'
  const entries = isObj ? Object.entries(value as object) : []
  return (
    <div className="tree" style={{ ['--depth' as string]: depth }}>
      <Row ptr={ptr} className="tree-row">
        <span className="tree-key">{name}</span>
        {!isObj &&
          (typeof value === 'string' && value.includes('\n') ? (
            <span className="tree-val block">
              <RichText text={value} />
            </span>
          ) : (
            <span className="tree-val">{JSON.stringify(value)}</span>
          ))}
        {isObj && name === '$ref'
          ? null
          : isObj && <span className="muted small">{Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`}</span>}
      </Row>
      {isObj &&
        depth < 8 &&
        entries
          .slice(0, 300)
          .map(([k, v]) => (
            <Tree key={k} ptr={childPointer(ptr, k)} name={Array.isArray(value) ? `[${k}]` : k} value={v} depth={depth + 1} />
          ))}
      {entries.length > 300 && <div className="muted small">{entries.length - 300} more…</div>}
    </div>
  )
}

function GenericCard({ ptr, title, kind }: { ptr: string; title: string; kind: string }) {
  const { data } = useReview()
  const value = getAt(data, ptr)
  return (
    <article className="card">
      <Row ptr={ptr} className="card-head">
        <span className="kind-badge">{kind}</span>
        <h3>{title}</h3>
      </Row>
      {value !== null && typeof value === 'object' ? (
        Object.entries(value).map(([k, v]) => <Tree key={k} ptr={childPointer(ptr, k)} name={k} value={v} depth={0} />)
      ) : (
        <Row ptr={ptr} className="tree-row">
          <span className="tree-val">{JSON.stringify(value)}</span>
        </Row>
      )}
    </article>
  )
}

// ---------------------------------------------------------------- overview & path

function OperationList({ ops }: { ops: { ptr: string; method: string; path: string; op: any }[] }) {
  const { select, commentMode } = useReview()
  return (
    <div className="op-list">
      {ops.map(({ ptr, method, path, op }) => (
        <Row key={ptr} ptr={ptr} className="op-list-row">
          <button
            className="op-link"
            onClick={(e) => {
              if (!commentMode) {
                e.stopPropagation()
                select(ptr)
              }
            }}
          >
            <span className={`method sm m-${method}`}>{method.toUpperCase()}</span>
            <span className="path">{path}</span>
            <span className="muted">{op?.summary}</span>
          </button>
        </Row>
      ))}
    </div>
  )
}

export function allOperations(data: any) {
  const out: { ptr: string; method: string; path: string; op: any }[] = []
  for (const [path, item] of Object.entries<any>(data?.paths ?? {})) {
    for (const m of HTTP_METHODS) if (item?.[m]) out.push({ ptr: joinPointer(['paths', path, m]), method: m, path, op: item[m] })
  }
  return out
}

function OverviewCard() {
  const { data } = useReview()
  const info = data?.info ?? {}
  const ops = allOperations(data)
  return (
    <>
      <article className="card">
        <Row ptr="/info" className="card-head">
          <span className="kind-badge">
            {data?.openapi ? `OpenAPI ${data.openapi}` : data?.swagger ? `Swagger ${data.swagger}` : 'Document'}
          </span>
          <h3>{info.title ?? 'Untitled'}</h3>
          {info.version && <span className="tag">{info.version}</span>}
        </Row>
        <Description ptr="/info/description" text={info.description} />
        {info.contact && <Tree ptr="/info/contact" name="contact" value={info.contact} depth={0} />}
        {info.license && <Tree ptr="/info/license" name="license" value={info.license} depth={0} />}
        {Array.isArray(data?.servers) && (
          <Section title="Servers" count={data.servers.length}>
            {data.servers.map((s: any, i: number) => (
              <Row key={i} ptr={`/servers/${i}`} className="meta-line">
                <code>{s.url}</code> <span className="muted">{s.description}</span>
              </Row>
            ))}
          </Section>
        )}
        {data?.security && (
          <Section title="Security">
            <Tree ptr="/security" name="security" value={data.security} depth={0} />
          </Section>
        )}
        {Array.isArray(data?.tags) && (
          <Section title="Tags" count={data.tags.length}>
            {data.tags.map((t: any, i: number) => (
              <Row key={i} ptr={`/tags/${i}`} className="meta-line">
                <span className="tag">{t.name}</span> <span className="muted">{t.description}</span>
              </Row>
            ))}
          </Section>
        )}
      </article>
      {ops.length > 0 && (
        <article className="card">
          <Row ptr="/paths" className="card-head">
            <span className="kind-badge">Paths</span>
            <h3>{ops.length} operations</h3>
          </Row>
          <OperationList ops={ops} />
        </article>
      )}
    </>
  )
}

function PathCard({ ptr }: { ptr: string }) {
  const { data } = useReview()
  const [, path] = splitPointer(ptr)
  const item = getAt(data, ptr) ?? {}
  const methods = HTTP_METHODS.filter((m) => item[m])
  return (
    <>
      {Array.isArray(item.parameters) && (
        <article className="card">
          <Row ptr={ptr} className="card-head">
            <span className="kind-badge">Path</span>
            <h3 className="path">{path}</h3>
          </Row>
          <Section title="Path parameters" count={item.parameters.length}>
            <ParameterRows
              items={item.parameters.map((p: any, i: number) => ({ ptr: childPointer(childPointer(ptr, 'parameters'), i), param: p }))}
            />
          </Section>
        </article>
      )}
      {methods.map((m) => (
        <OperationCard key={m} ptr={childPointer(ptr, m)} />
      ))}
    </>
  )
}

// ---------------------------------------------------------------- dispatch

export function Frame({ root }: { root: string }) {
  const { data } = useReview()
  const s = splitPointer(root)
  if (getAt(data, root) === undefined && root !== '') {
    return <div className="card empty-card">This node does not exist in this version.</div>
  }
  if (root === '') return <OverviewCard />
  if (s[0] === 'paths' && s.length === 2) return <PathCard ptr={root} />
  if (s[0] === 'paths' && s.length === 3) return <OperationCard ptr={root} />
  if ((s[0] === 'components' && s[1] === 'schemas' && s.length === 3) || (s[0] === 'definitions' && s.length === 2)) {
    return <SchemaCard ptr={root} name={s[s.length - 1]} schema={getAt(data, root)} />
  }
  if (s[0] === 'components' && s.length === 3) return <GenericCard ptr={root} title={s[2]} kind={s[1].replace(/s$/, '')} />
  return <GenericCard ptr={root} title={s[s.length - 1]} kind={s.length === 2 ? s[0] : 'Section'} />
}
