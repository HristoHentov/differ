// State contract for the Differ mod.

export interface Pending {
  count: number
  files: string[]
  repo: string
}

export interface DifferThread {
  id: number
  file: string
  side: 'old' | 'new'
  line: number
  anchor: string
  status: 'open' | 'resolved'
  waitingOn?: 'claude' | 'user'
  messages: { id: number; author: 'user' | 'claude'; body: string; createdAt: number }[]
}

declare module 'claude-code' {
  interface PluginState {
    differ: { pending: Shaped<Pending | null> }
  }
}
