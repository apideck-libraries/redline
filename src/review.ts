// View logic shared by the review components: which card shows a pointer, thread state per version.

import { createContext, useContext } from 'react'
import type { Thread, User } from './api'
import { HTTP_METHODS, joinPointer, nodeHash, splitPointer } from '../shared/spec.js'

export type Index = ReturnType<typeof import('../shared/spec.js').indexSpec>

/** The card ("frame") that renders a pointer. */
export function viewRootOf(ptr: string): string {
  const s = splitPointer(ptr)
  if (s.length === 0) return ''
  if (s[0] === 'paths') {
    if (s.length === 1) return ''
    if (s.length >= 3 && HTTP_METHODS.includes(s[2])) return joinPointer(s.slice(0, 3))
    return joinPointer(s.slice(0, 2))
  }
  if (s[0] === 'components') {
    if (s.length === 1) return ''
    return joinPointer(s.slice(0, Math.min(s.length, 3)))
  }
  if (s[0] === 'definitions') return joinPointer(s.slice(0, Math.min(s.length, 2)))
  if (['info', 'servers', 'tags', 'security', 'openapi', 'swagger', 'externalDocs', 'host', 'basePath', 'schemes'].includes(s[0])) return ''
  return joinPointer(s.slice(0, 1))
}

export type ThreadState = 'ok' | 'changed' | 'detached'

export function threadState(t: Thread, index: Index, versionId: string): ThreadState {
  if (!index.nodes.has(t.pointer)) return 'detached'
  if (t.version_id !== versionId && t.node_hash && nodeHash(index.data, t.pointer) !== t.node_hash) return 'changed'
  return 'ok'
}

export interface Diff {
  base: number
  added: Set<string>
  changed: Set<string>
  removed: string[]
}

export interface ReviewCtx {
  documentId: string
  data: any
  index: Index
  user: User
  versionId: string
  versionNumber: number
  selected: string | undefined
  commentMode: boolean
  diff: Diff | null
  select: (ptr: string) => void
}

export const Review = createContext<ReviewCtx>(null as unknown as ReviewCtx)
export const useReview = () => useContext(Review)

/** Is `ptr` equal to `root` or below it? */
export const within = (ptr: string, root: string) => root === '' || ptr === root || ptr.startsWith(root + '/')
