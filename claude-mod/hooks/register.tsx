// Differ mod for Claude Code: /differ opens the viewer, a band above the prompt shows review
// comments waiting for Claude, and those threads ride along with each prompt as hidden context.
//
// The Differ CLI is run by argv through $.process.run (no shell): `<home>/.local/bin/differ[.exe]`,
// where home is read once from the platform's own environment, falling back to `differ` on PATH.
import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { DifferThread, Pending } from '../types'

const POLL_MS = 15_000

// Bump the shape when Pending's fields change: a reload declines what an older version stored.
const pending = atom({ plugin: 'differ', key: 'pending' } as const, null, { shape: 'pending-1' })

type Run = (argv: readonly string[], init?: { cwd?: string; timeoutMs?: number }) => Promise<{
  exitCode: number
  stdout: string
  stderr: string
}>

let exeCache: string | undefined

/** Absolute path of the installed CLI, or `differ` to search PATH. */
async function differExe(run: Run, windows: boolean): Promise<string> {
  if (exeCache) return exeCache
  try {
    const r = windows
      ? await run(['cmd.exe', '/d', '/c', 'echo %USERPROFILE%'])
      : await run(['/bin/sh', '-c', 'printf %s "$HOME"'])
    const home = r.stdout.trim()
    if (r.exitCode === 0 && home && !home.includes('%')) {
      exeCache = windows ? `${home}\\.local\\bin\\differ.exe` : `${home}/.local/bin/differ`
      return exeCache
    }
  } catch {
    // fall through to PATH
  }
  exeCache = 'differ'
  return exeCache
}

let windowsCache: boolean | undefined

async function isWindows($: { session: { machine: () => Promise<{ sysname: string }> } }) {
  if (windowsCache === undefined) {
    try {
      windowsCache = (await $.session.machine()).sysname.startsWith('Windows')
    } catch {
      windowsCache = false
    }
  }
  return windowsCache
}

/** Runs `differ ARGS` in `cwd` and resolves its stdout; rejects with stderr on a non-zero exit. */
async function runDiffer($: any, args: string[], cwd?: string): Promise<string> {
  const run: Run = (argv, init) => $.process.run(argv, init)
  const exe = await differExe(run, await isWindows($))
  const r = await run([exe, ...args], { cwd, timeoutMs: 20_000 })
  if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `differ exited ${r.exitCode}`)
  return r.stdout
}

async function fetchWaiting($: any): Promise<{ threads: DifferThread[]; repo: string }> {
  const repo: string = await $.session.cwd()
  try {
    const out = await runDiffer($, ['annotations', '--repo', repo, '--json'], repo)
    return { threads: JSON.parse(out) as DifferThread[], repo }
  } catch {
    return { threads: [], repo } // not a git repo, or Differ not installed
  }
}

async function refresh($: any): Promise<DifferThread[]> {
  const { threads, repo } = await fetchWaiting($)
  const files = [...new Set(threads.map(t => t.file))]
  const next: Pending | null = threads.length ? { count: threads.length, files, repo } : null
  await update($, pending, prev =>
    JSON.stringify(prev) === JSON.stringify(next) ? prev : next,
  )
  return threads
}

/** Splits command args on whitespace, keeping "double quoted" runs (Windows paths with spaces). */
function splitArgs(s: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? "")
  return out
}

export const register: Register = on => {
  let poll: { cancel: () => void } | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'differ',
      description:
        'Open Differ on this repo (args: [PATH] [--base R] [--head R] [--commit R] [--uncommitted])',
    })
    void refresh($)
    poll?.cancel()
    poll = $.clock.every(POLL_MS, () => void refresh($))
    return next(e)
  })

  on('command.run', { command: 'differ' }, async ($, e) => {
    const cwd = await $.session.cwd()
    try {
      const out = await runDiffer($, ['open', ...splitArgs(e.args)], cwd)
      return { text: out.trim() || 'Opened Differ.' }
    } catch (err) {
      return { text: `Differ: ${String((err as Error).message ?? err)}` }
    }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command) return next(e)
    const threads = await refresh($).catch(() => [] as DifferThread[])
    if (!threads.length) return next(e)
    const lines = threads.map(t => {
      const last = t.messages[t.messages.length - 1]?.body.replace(/\s+/g, ' ').slice(0, 300) ?? ''
      return `#${t.id} ${t.file}:${t.line} — ${last}`
    })
    const note = [
      'Differ review threads waiting on Claude:',
      ...lines,
      'Answer each thread with the differ_reply tool (thread_id, body; resolve: true when done). Make code changes first if the comment asks for them.',
    ].join('\n')
    return next({ ...e, context: [...(e.context ?? []), note] })
  })

  on('turn.complete', async ($, e, next) => {
    void refresh($)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const p = await read($, pending)
    if (e.props.hasSurvey || !p || p.count === 0) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const files = p.files.slice(0, 3).join(', ') + (p.files.length > 3 ? ', …' : '')
    return (
      <Box>
        <Text>
          Differ: {p.count} {p.count === 1 ? 'comment' : 'comments'} waiting for Claude ({files}){' '}
        </Text>
        <Button
          key="answer"
          label="Answer"
          onPress={() => void $.prompt.submit({ text: 'Answer my open Differ review comments.' })}
        />
        <Text> </Text>
        <Button
          key="open"
          label="Open Differ"
          onPress={() => void runDiffer($, ['open', p.repo], p.repo).catch(() => {})}
        />
      </Box>
    )
  })
}
