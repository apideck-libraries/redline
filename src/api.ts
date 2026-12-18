export interface Comment {
  id: string
  thread_id: string
  author: string
  color: string | null
  body: string
  created_at: string
  edited_at: string | null
  author_id: string | null
}

export interface Thread {
  id: string
  document_id: string
  version_id: string
  pointer: string
  node_hash: string | null
  line: number | null
  excerpt: string | null
  status: 'open' | 'resolved'
  origin: 'app' | 'import'
  created_at: string
  resolved_by: string | null
  resolved_at: string | null
  /** 'major' blocks approval until the thread is resolved. */
  severity?: 'major' | null
  comments: Comment[]
}

export interface HistoryEvent {
  id: string
  at: string
  action: string
  actor_name: string | null
  actor_id: string | null
  /** 'owner', 'link:<label>' (owner only), 'link', 'ai' or 'system'. */
  actor_via: string | null
  thread_id: string | null
  comment_id: string | null
  version_id: string | null
  data: Record<string, unknown> | null
}

export interface ApprovalState {
  versionId: string
  versionNumber: number
  required: number
  approvals: { name: string; at: string; byOwner: boolean; mine: boolean; verified?: boolean }[]
  /** Approver links that have not approved this version yet, by label. */
  pending: string[]
  majorOpen: number
  canApprove: boolean
  approvedByMe: boolean
  state: 'approved' | 'pending' | 'blocked'
  /** Approver links with an email must confirm it (a code by email) before they can approve. */
  verification?: 'none' | 'needed' | 'verified'
  /** The link's address, masked: d•••@example.com. */
  verifyEmail?: string | null
}

export interface VersionMeta {
  id: string
  number: number
  label: string | null
  filename: string | null
  created_at: string
  created_by: string | null
}

export interface Version extends VersionMeta {
  document_id: string
  source: string
}

export interface DocumentSummary {
  id: string
  name: string
  icon?: string | null
  created_at: string
  version_count: number
  open_threads: number
  updated_at: string
}

export interface DocumentFull {
  id: string
  name: string
  updated_at?: string | null
  required_approvals?: number | null
  icon?: string | null
  created_at: string
  versions: VersionMeta[]
}

export interface User {
  id: string
  name: string
  color: string
}

export interface PresenceUser extends User {
  pointer: string | null
}

export type Role = 'owner' | 'comment' | 'view'

export interface ShareLink {
  token: string
  document_id: string
  role: 'comment' | 'view'
  label: string | null
  created_at: string
  expires_at: string | null
  approver?: number
  email?: string | null
}

export interface AiReviewRun {
  id: string
  status: 'running' | 'done' | 'failed'
  findings: number | null
  error: string | null
  started_at: string
  finished_at: string | null
}

/** Comments written by the AI reviewer carry this server-set author id; no browser key can produce it. */
export const AI_AUTHOR_ID = 'ai:claude'

export interface Session {
  owner: boolean
  /** The tunnel address while `npm run share` runs (owner only). */
  publicUrl?: string | null
  /** True on a deployed server: the owner signs in with the owner key. */
  ownerSignIn?: boolean
  link: { documentId: string; documentName: string; role: 'comment' | 'view'; approver?: boolean; expiresAt: string | null } | null
  /** Owner only: whether this server can run an AI review (it has an Anthropic key). */
  aiReview?: boolean
  /** Set when this browser had no genuine user key: keep it, it proves which comments are yours. */
  userKey?: string
}

// Sent with every request: the secret-link token (guests) and this browser's user key
// ("<public id>.<signature>", issued by the server), which proves comment ownership.
const USER_KEY_STORAGE = 'redline.userKey'
const storedKey = () => {
  try {
    return localStorage.getItem(USER_KEY_STORAGE)
  } catch {
    return null
  }
}
const storedName = () => {
  try {
    return (JSON.parse(localStorage.getItem('redline.user') ?? 'null') as User | null)?.name ?? null
  } catch {
    return null
  }
}
const identity = { share: null as string | null, userKey: storedKey() }
/** The public part of this browser's user key: the id the server stores on your comments. */
export const myUserId = () => identity.userKey?.split('.')[0] ?? null
export function setIdentity(next: Partial<typeof identity>) {
  Object.assign(identity, next)
}
/** The secret-link token this tab runs on, if any (the mock needs it too). */
export const shareToken = () => identity.share

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (identity.share) headers['x-redline-share'] = identity.share
  if (identity.userKey) headers['x-redline-user'] = identity.userKey
  // The name you go by, for the history. Display only: the server trusts the link and the key, not this.
  const name = storedName()
  if (name) headers['x-redline-name'] = encodeURIComponent(name)
  // Proof that this browser confirmed the approver link's email (kept per link).
  const pass = identity.share ? localStorage.getItem(`redline.pass.${identity.share}`) : null
  if (pass) headers['x-redline-verified'] = pass
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  if (res.status === 204) return undefined as T
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error ?? `${res.status} ${res.statusText}`), { status: res.status })
  return data as T
}

export interface NewVersionInput {
  source: string
  filename?: string
  label?: string
  author: string
  importComments: boolean
  includeAnonymous?: boolean
}

export const api = {
  session: async () => {
    const s = await call<Session>('GET', '/api/session')
    if (s.userKey) {
      identity.userKey = s.userKey
      localStorage.setItem(USER_KEY_STORAGE, s.userKey)
    }
    return s
  },
  signIn: (key: string) => call<{ owner: true }>('POST', '/api/session/owner', { key }),
  signOut: () => call<void>('DELETE', '/api/session/owner'),
  poll: (documentId: string, input: { since: string | null; user: User; pointer: string | null }) =>
    call<{ at: string; presence: PresenceUser[]; threads: Thread[] | null; deleted: string[]; documentUpdatedAt: string | null }>(
      'POST',
      `/api/documents/${documentId}/poll`,
      input,
    ),
  listLinks: (documentId: string) => call<ShareLink[]>('GET', `/api/documents/${documentId}/links`),
  createLink: (
    documentId: string,
    input: { role: 'comment' | 'view'; label?: string; expiresInDays: number | null; approver?: boolean; email?: string },
  ) => call<ShareLink>('POST', `/api/documents/${documentId}/links`, input),
  revokeLink: (token: string) => call<void>('DELETE', `/api/links/${token}`),
  listDocuments: () => call<DocumentSummary[]>('GET', '/api/documents'),
  createDocument: (input: NewVersionInput & { name: string }) =>
    call<{ id: string; version: { id: string; imported: number } }>('POST', '/api/documents', input),
  getDocument: (id: string) => call<DocumentFull>('GET', `/api/documents/${id}`),
  setIcon: (id: string, icon: string | null) => call<DocumentFull>('PUT', `/api/documents/${id}/icon`, { icon }),
  fetchSpec: (url: string) => call<{ source: string; filename: string; url: string }>('POST', '/api/fetch-spec', { url }),
  aiReview: (versionId: string) => call<AiReviewRun | null>('GET', `/api/versions/${versionId}/ai-review`),
  startAiReview: (versionId: string) => call<AiReviewRun>('POST', `/api/versions/${versionId}/ai-review`),
  renameDocument: (id: string, name: string) => call<DocumentFull>('PATCH', `/api/documents/${id}`, { name }),
  deleteDocument: (id: string) => call<void>('DELETE', `/api/documents/${id}`),
  addVersion: (id: string, input: NewVersionInput) =>
    call<{ id: string; number: number; imported: number }>('POST', `/api/documents/${id}/versions`, input),
  getVersion: (id: string) => call<Version>('GET', `/api/versions/${id}`),
  listThreads: (id: string) => call<Thread[]>('GET', `/api/documents/${id}/threads`),
  createThread: (documentId: string, input: { versionId: string; pointer: string; author: string; color: string; body: string }) =>
    call<Thread>('POST', `/api/documents/${documentId}/threads`, input),
  reply: (threadId: string, input: { author: string; color: string; body: string }) =>
    call<Thread>('POST', `/api/threads/${threadId}/replies`, input),
  setStatus: (threadId: string, status: 'open' | 'resolved', by: string) =>
    call<Thread>('PATCH', `/api/threads/${threadId}`, { status, by }),
  setSeverity: (threadId: string, severity: 'major' | null) => call<Thread>('PATCH', `/api/threads/${threadId}`, { severity }),
  history: (documentId: string, threadId?: string) =>
    call<HistoryEvent[]>('GET', `/api/documents/${documentId}/history${threadId ? `?thread=${threadId}` : ''}`),
  approval: (documentId: string) => call<ApprovalState>('GET', `/api/documents/${documentId}/approval`),
  approve: (documentId: string, versionId: string) => call<ApprovalState>('POST', `/api/documents/${documentId}/approval`, { versionId }),
  /** The view-link token that lets curl or Postman reach this review's mock (owner only). */
  mockLink: (documentId: string) => call<{ token: string }>('POST', `/api/documents/${documentId}/mock-link`),
  requestApprovalCode: (documentId: string) =>
    call<{ sentTo: string; expiresInMinutes: number }>('POST', `/api/documents/${documentId}/approval/code`),
  /** Confirms the code and keeps the pass in this browser for this link. */
  verifyApprovalCode: async (documentId: string, code: string) => {
    const r = await call<{ pass: string; expiresAt: string }>('POST', `/api/documents/${documentId}/approval/verify`, { code })
    if (identity.share) localStorage.setItem(`redline.pass.${identity.share}`, r.pass)
    return r
  },
  withdrawApproval: (documentId: string) => call<ApprovalState>('DELETE', `/api/documents/${documentId}/approval`),
  setRequiredApprovals: (documentId: string, required: number) =>
    call<ApprovalState>('PUT', `/api/documents/${documentId}/approval/settings`, { required }),
  editComment: (commentId: string, body: string) => call<Thread>('PATCH', `/api/comments/${commentId}`, { body }),
  deleteComment: (commentId: string) => call<Thread | { deleted: string }>('DELETE', `/api/comments/${commentId}`),
  exportUrl: (versionId: string, format: 'yaml' | 'md' | 'postman', resolved: boolean) =>
    `/api/versions/${versionId}/export?format=${format}&resolved=${resolved ? 1 : 0}${identity.share ? `&share=${encodeURIComponent(identity.share)}` : ''}`,
}
