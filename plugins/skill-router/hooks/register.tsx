import type { EngineInterface, Register } from 'claude-code'

import { block, formatCommand, formatTool } from './format'
import type { Shown } from './format'
import { commandParts, commandSegments, judge, outerParts, outerSegments, parseRules, ruleId, skillName } from './rules'
import type { Rule } from './rules'

const MAIN = 'main'
const PREVIEW_LIMIT = 1500
const RUN = 'Run it'
const SESSION = 'Allow for this session'
const ALWAYS = 'Always allow in this project'
const DONT_RUN = "Don't run"

// Skills whose text is in each conversation's context, keyed by subagent: a
// subagent didn't read the skills its parent loaded.
const loaded = new Map<string, Set<string>>()
let rules: Promise<Rule[]> | undefined

function loadedFor(agentId: string | undefined): Set<string> {
  const key = agentId ?? MAIN
  let set = loaded.get(key)
  if (!set) {
    set = new Set()
    loaded.set(key, set)
  }
  return set
}

function loadRules($: EngineInterface): Promise<Rule[]> {
  rules ??= $.fs.read(`${$.plugin.root}/scripts/advisor-rules.conf`).then(
    text => (typeof text === 'string' ? parseRules(text) : []),
    (error: unknown) => {
      rules = undefined
      throw error
    },
  )
  return rules
}

// The plugin that ships this repo's skills; installed that way they are
// named `agents:commit`.
const SKILLS_PLUGIN = 'agents'

// The rule name a loaded skill satisfies, or undefined. An unknown name loads
// nothing, and another plugin's skill that happens to be called `commit` is
// not this repo's commit skill.
async function ruleSkill($: EngineInterface, name: string): Promise<string | undefined> {
  const wanted = name.replace(/^\//, '')
  const commands = await $.command.list()
  const entry = commands.find(c => c.name === wanted) ?? commands.find(c => c.name === `${SKILLS_PLUGIN}:${wanted}`)
  if (!entry || (entry.plugin !== undefined && entry.plugin !== SKILLS_PLUGIN)) return undefined
  return skillName(entry.name)
}

// A transcript notice is one line: the terminal draws each line break in it
// as a replacement glyph, so they are spelled out.
function oneLine(text: string): string {
  return text.replace(/\r?\n/g, ' ⏎ ')
}

function preview(text: string): string {
  if (text.length <= PREVIEW_LIMIT) return text
  return `${text.slice(0, PREVIEW_LIMIT)}…\n(${text.length - PREVIEW_LIMIT} more characters not shown; ask Claude for the full text before approving)`
}

function listSkills(skills: readonly string[]): string {
  return skills.map(s => `\`/${s}\``).join(' and ')
}

const STORE_KEY = 'allowed-gates'

// Allows that last until the session ends, never written down. Keyed by
// sessionKey: one hooks module can serve several sessions (teammates).
const sessionAllowed = new Map<string, Set<string>>()

// How much a gated call risks, lowest first. A level runs every tier up to
// its own without the dialog; the rest ask.
const READ = 0
const UNDOABLE = 1
const PUBLIC = 2
const LOSES_WORK = 3
const SKIPS_SAFEGUARD = 4

export type Level = 'on' | 'trusted' | 'off'
const LEVELS: readonly Level[] = ['on', 'trusted', 'off']
// Off is off: every tier runs, each leaving a transcript line.
const RUNS_UP_TO: Readonly<Record<Level, number>> = { on: READ, trusted: UNDOABLE, off: SKIPS_SAFEGUARD }

// A gate name not listed here loses work until someone says otherwise.
const TIER_OF_GATE: Readonly<Record<string, number>> = {
  'confirm-external': UNDOABLE,
  'confirm-lease': UNDOABLE,
  'draft-first': PUBLIC,
}

function baseTier(gate: Rule): number {
  for (const name of gate.skills) {
    const tier = TIER_OF_GATE[name]
    if (tier !== undefined) return tier
  }
  return LOSES_WORK
}

const LEVELS_KEY = 'gate-levels'

// A level the person set for this session wins over the project's saved one.
// Never written down, so it ends with the session.
const sessionLevels = new Map<string, Level>()
// The level each session last worked out, for the footer, which can't run git.
const shownLevels = new Map<string, Level>()

function isLevel(value: unknown): value is Level {
  return typeof value === 'string' && LEVELS.some(l => l === value)
}

// Worktrees of one repo share its common git dir, and with it the level.
// Outside a repo there is no project to save a level for.
async function projectKey($: EngineInterface): Promise<string | undefined> {
  const cwd = await $.session.cwd()
  const git = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, timeoutMs: 5000 }).catch(() => undefined)
  // Before git 2.31 the option is echoed back as a line of its own.
  const dir = git?.exitCode === 0 ? git.stdout.trim() : ''
  return dir.startsWith('/') && !dir.includes('\n') ? dir.replace(/\/\.git$/, '') : undefined
}

async function readLevels($: EngineInterface): Promise<Map<string, Level>> {
  const value = await $.store.get(LEVELS_KEY)
  const out = new Map<string, Level>()
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out
  for (const [project, level] of Object.entries(value)) if (isLevel(level)) out.set(project, level)
  return out
}

async function saveLevel($: EngineInterface, project: string, level: Level): Promise<void> {
  const all = await readLevels($)
  if (level === 'on') all.delete(project)
  else all.set(project, level)
  await $.store.set(LEVELS_KEY, Object.fromEntries(all))
}

type LevelFrom = { level: Level; from: 'session' | 'project' | 'default' }

// A failed lookup means `on`: every gate asks.
async function levelOf($: EngineInterface): Promise<LevelFrom> {
  const id = await $.session.id().catch(() => undefined)
  // Without the session, a stricter level set for it can't be found.
  if (id === undefined) return { level: 'on', from: 'default' }
  const mine = sessionLevels.get(id)
  let found: LevelFrom = { level: 'on', from: 'default' }
  if (mine !== undefined) {
    found = { level: mine, from: 'session' }
  } else {
    try {
      const project = await projectKey($)
      const saved = project === undefined ? undefined : (await readLevels($)).get(project)
      if (saved !== undefined) found = { level: saved, from: 'project' }
    } catch {
      // Unknown means asking.
    }
  }
  if (shownLevels.get(id) !== found.level) {
    shownLevels.set(id, found.level)
    changed($)
  }
  return found
}

// az rest and az devops invoke send a GET unless told otherwise. A call is a
// read only when every word is one of their known flags or a value for one,
// and any method it names is a read one. Anything else counts as a write: a
// flag the shell rewrites (`\--method`, `--met""hod`, `$M`), a value
// attached to `-m`, a body from an @file, or a flag that writes a local file.
const READ_METHODS = /^(?:get|head|options)$/i

type AzFlags = { method: ReadonlySet<string>; single: ReadonlySet<string>; multi: ReadonlySet<string>; bools: ReadonlySet<string> }

const AZ_COMMON_SINGLE = ['--query', '-o', '--output', '--subscription', '--change-reference']
const AZ_COMMON_BOOLS = ['--debug', '--verbose', '--only-show-errors', '--acquire-policy-token']

const AZ_REST: AzFlags = {
  method: new Set(['-m', '--method']),
  single: new Set([...AZ_COMMON_SINGLE, '--url', '--uri', '-u', '--resource', '--body', '-b']),
  multi: new Set(['--headers', '--url-parameters', '--uri-parameters']),
  bools: new Set([...AZ_COMMON_BOOLS, '--skip-authorization-header']),
}

const AZ_INVOKE: AzFlags = {
  method: new Set(['--http-method']),
  single: new Set([...AZ_COMMON_SINGLE, '--area', '--resource', '--api-version', '--org', '--organization', '--media-type', '--accept-media-type', '--encoding']),
  multi: new Set(['--route-parameters', '--query-parameters']),
  bools: new Set(AZ_COMMON_BOOLS),
}

// `2>/dev/null`, `>out`, `2>&1`: the shell's, not az's.
const REDIRECT = /^(?:\d*|&)(?:>>?|<)(?:&\d+|&-)?/
// A key=value word in a multi-value flag; a variable there is the value.
const KEY_VALUE = /^[A-Za-z0-9_.-]+=/
// Quotes, escapes, variables, braces and globs can each make new words.
const SHELL_REWRITES = /[\\"'`$*{}]/
// Braces, globs and command output split into new words even in a value.
const SPLITS_VALUE = /[{}*?`]|\$\(/
// Some servers read these as the method of a GET.
const METHOD_OVERRIDE = /^x-(?:http-)?method(?:-override)?[=:]/i

export function azRead(segment: string): boolean {
  const words = segment.trim().split(/\s+/)
  const flags = words[0] === 'az' && words[1] === 'rest' ? AZ_REST : words[0] === 'az' && words[1] === 'devops' && words[2] === 'invoke' ? AZ_INVOKE : undefined
  if (flags === undefined) return false
  let multi = false
  for (let i = flags === AZ_REST ? 2 : 3; i < words.length; i++) {
    const word = words[i] ?? ''
    const redirect = REDIRECT.exec(word)
    if (redirect !== null) {
      // `2> file` takes the next word as its target; `2>&1` has none.
      if (redirect[0] === word && !/&(?:\d+|-)$/.test(word)) i++
      continue
    }
    if (!word.startsWith('-')) {
      if (!multi || word.startsWith('@') || METHOD_OVERRIDE.test(word) || SPLITS_VALUE.test(word)) return false
      if (SHELL_REWRITES.test(word) && !KEY_VALUE.test(word)) return false
      continue
    }
    multi = false
    const eq = word.indexOf('=')
    const flag = eq > 0 ? word.slice(0, eq) : word
    const value = eq > 0 ? word.slice(eq + 1) : undefined
    if (flags.bools.has(flag) && value === undefined) continue
    // az devops invoke --detect takes true or false, or nothing.
    if (flags === AZ_INVOKE && flag === '--detect') {
      if (value === undefined && /^(?:true|false)$/i.test(words[i + 1] ?? '')) i++
      else if (value !== undefined && !/^(?:true|false)$/i.test(value)) return false
      continue
    }
    if (flags.multi.has(flag)) {
      if (value !== undefined && (value.startsWith('@') || SPLITS_VALUE.test(value) || METHOD_OVERRIDE.test(value) || (SHELL_REWRITES.test(value) && !KEY_VALUE.test(value)))) return false
      multi = value === undefined
      continue
    }
    const isMethod = flags.method.has(flag)
    if (!isMethod && !flags.single.has(flag)) return false
    const given = value ?? words[++i]
    if (given === undefined || given.startsWith('@') || given.startsWith('-') || SPLITS_VALUE.test(given)) return false
    if (isMethod && !READ_METHODS.test(given)) return false
  }
  return true
}

// Prefixes that leave az's own words as written; xargs, sudo, env and the
// rest can add arguments or change what runs.
const WORD_KEEPING_PREFIXES = [/^[({!]\s*/, /^(?:then|do|else|elif|if|while|until)\s+/i]

// The splitter reads shell syntax only as far as the rules need, so a read is
// trusted only where the az call is written plainly enough that the shell and
// the splitter must agree on its words: plain characters, `$name` variables,
// quoted text with nothing to expand, and a redirect to /dev/null, of stderr
// to a plain file name, or between streams. Anything else (`>|`, `<(...)`,
// `=(...)`, `\;`, `$(...)`, a line continuation) means the call asks.
const QUIET_REDIRECT = /(?:^|\s)(?:\d?>&\d|\d?>\s*\/dev\/null|2>\s*[\w./-]+)(?=\s|$)/g
// Inside double quotes a variable stays one word.
const QUOTED_PLAIN = /"(?:[^"$`\\]|\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\\[$"\\`])*"|'[^']*'/g
const PLAIN_SOURCE = /^(?:[A-Za-z0-9\s._:/=,+%~?-]|\$[A-Za-z_][A-Za-z0-9_]*)*$/
// A part cut at `(` is the start of a process substitution or a function.
const PLAIN_END = /^(?:|;|\||&&|\|\||\n|\))$/

// az reads a file for any word that starts with @ or has one right after its
// first =, and an empty variable can put one there (`"$x@body.json"`), so any
// @ in the call counts.
const AZ_FILE = /@/

// The splitter pairs every `'` as a plain quote, so in `$'...\'...'` it can
// end the quote early or late and misplace the commands around it. A call
// with `$'` anywhere is never a read, so a hidden write can't ride on one.
const ANSI_QUOTE = /\$(?:\\\r?\n)*'/

// bash splits an unquoted variable's value into words, so `k=$x` can add
// flags; zsh keeps it one word unless the person set SH_WORD_SPLIT.
function plainlyWritten(part: { source: string; separator: string }, zsh: boolean): boolean {
  if (!PLAIN_END.test(part.separator) || AZ_FILE.test(part.source)) return false
  const unquoted = part.source.replace(QUOTED_PLAIN, ' ').replace(QUIET_REDIRECT, ' ')
  return PLAIN_SOURCE.test(unquoted) && (zsh || !unquoted.includes('$'))
}

function bareAz(raw: string): boolean {
  let out = raw.trim()
  for (let stripped = true; stripped; ) {
    stripped = false
    for (const prefix of WORD_KEEPING_PREFIXES) {
      const next = out.replace(prefix, '')
      if (next !== out) {
        out = next
        stripped = true
      }
    }
  }
  return /^az\s/.test(out)
}

// Commands that can sit beside the az PR command without moving it to
// another directory, org or config.
// Not printf (`-v HOME`), sort (`-o`), rg (`--pre`) or grep, which may be
// an alias for rg.
const STAYS_PUT = new Set(['jq', 'echo', 'head', 'tail', 'cat', 'wc', 'true', 'sleep'])

// The az PR command runs where the session is, as the bypass lookup does:
// beside it only commands known to stay put and other `az repos` calls, no
// prefix on it, nothing in a `$(...)`. A `cd` however it is spelled asks.
function runsInSessionDir(command: string, gates: readonly Rule[]): boolean {
  // A substitution anywhere, even inside double quotes beside an echo, runs
  // a command the checks below never see.
  if (/\$\(|`/.test(command)) return false
  const outer = outerSegments(command)
  if (outer.some(segment => /[^\x20-\x7e\t]/.test(segment))) return false
  if (outer.filter(s => isGated(gates, s)).length !== commandSegments(command).filter(s => isGated(gates, s)).length) return false
  return outer.every(segment => {
    const [first = '', second = ''] = segment.split(/\s+/)
    const [, , third = '', fourth = ''] = segment.split(/\s+/)
    if (isGated(gates, segment)) return first === 'az'
    // A redirect could rewrite az's config before the update reads it.
    if (/[<>]/.test(segment.replace(/(?:^|\s)(?:\d?>&\d|\d?>\s*\/dev\/null)(?=\s|$)/g, ' '))) return false
    // Reading the PR is fine beside it; changing its policies is not.
    const reads = first === 'az' && second === 'repos' && third === 'pr' && (fourth === 'show' || fourth === 'list' || (fourth === 'policy' && segment.split(/\s+/)[4] === 'list'))
    return STAYS_PUT.has(first) || reads
  })
}

// Whether a PR already carries a policy bypass, which completing it sends
// again. Not knowing counts as yes.
async function prCarriesBypass($: EngineInterface, values: Readonly<Record<string, string>>): Promise<boolean> {
  const id = values['PR']
  if (id === undefined || !/^\d+$/.test(id) || AZ_ELSEWHERE.some(k => values[k] !== undefined)) return true
  try {
    const { exitCode, stdout } = await $.process.run(
      ['az', 'repos', 'pr', 'show', '--id', id, '--query', '[repository.webUrl, completionOptions.bypassPolicy]', '-o', 'json'],
      { cwd: await $.session.cwd(), timeoutMs: 15000 },
    )
    if (exitCode !== 0) return true
    const parsed: unknown = JSON.parse(stdout)
    return !Array.isArray(parsed) || parsed[1] === true
  } catch {
    return true
  }
}

// A lease push to the remote's default branch, or a PR change past branch
// policy, asks at every level. Checked only where the level would run it.
async function skipsSafeguard($: EngineInterface, e: object, command: string | undefined, gate: Rule, segments: readonly string[], gates: readonly Rule[]): Promise<boolean> {
  if (command === undefined) return Reflect.get(e, 'bypassPolicy') === true
  // soleRemote refuses a GIT_DIR or similar that could point git elsewhere.
  // A git failure means not knowing, so the dialog asks.
  if (isLease(gate)) {
    try {
      return !(plainCall(command, gates) && (await soleRemote($)) !== undefined && (await leaseOffDefault($, command, gates)))
    } catch {
      return true
    }
  }
  if (!gate.skills.includes('confirm-external')) return false
  if (!runsInSessionDir(command, gates)) return true
  for (const segment of segments) {
    const shown = formatCommand(segment)
    const values = shown.values ?? {}
    if (shown.name === undefined || values['Bypass policy'] !== undefined || values['Bypass reason'] !== undefined) return true
    // Another org or subscription is somewhere the lookup didn't check.
    if (AZ_ELSEWHERE.some(k => values[k] !== undefined)) return true
    if (shown.name === 'az repos pr update' && (await prCarriesBypass($, values))) return true
  }
  return false
}

async function tiersOf($: EngineInterface, e: object, command: string | undefined, all: readonly Rule[], gates: readonly Rule[], level: Level, zsh: boolean): Promise<Map<Rule, number>> {
  const parts = command === undefined ? [] : commandParts(command)
  const out = new Map<Rule, number>()
  for (const gate of gates) {
    const ofGate = parts.filter(p => all.find(r => r.target === 'command' && r.pattern.test(p.segment)) === gate)
    const mine = ofGate.map(p => p.segment)
    let tier = baseTier(gate)
    if (gate.skills.includes('confirm-write') && ofGate.length > 0 && !ANSI_QUOTE.test(command ?? '') && ofGate.every(p => bareAz(p.raw) && plainlyWritten(p, zsh) && azRead(p.segment))) tier = READ
    // Where the level runs even a skipped safeguard, there is nothing to look up.
    if (tier > READ && tier <= RUNS_UP_TO[level] && RUNS_UP_TO[level] < SKIPS_SAFEGUARD && (await skipsSafeguard($, e, command, gate, mine, gates))) tier = SKIPS_SAFEGUARD
    out.set(gate, tier)
  }
  return out
}

const LEVEL_TEXT: Readonly<Record<Level, string>> = {
  on: 'on: every gate asks, except REST reads',
  trusted: 'trusted: Azure DevOps PR updates and votes, MCP PR writes and lease pushes to a feature branch run without asking; posts, commands that lose work and policy bypasses still ask',
  off: 'off: every gated call runs without asking, force pushes, hard resets and policy bypasses included, each leaving a transcript line',
}

async function sessionKey($: EngineInterface, scope: string | undefined): Promise<string | undefined> {
  if (scope === undefined) return undefined
  return $.session.id().then(id => `${id}\n${scope}`, () => undefined)
}

// Force pushes and hard resets are judged per command, never per project,
// and so is anything a rule marks confirm-each (a fork names its target as a
// plain argument anywhere among its flags, and happens once anyway) or
// confirm-write (a REST write names its target in a URL).
function neverAlways(gate: Rule): boolean {
  return gate.skills.includes('confirm-destructive') || gate.skills.includes('confirm-each') || gate.skills.includes('confirm-write')
}

// "Always" covers only calls whose every word is known not to pick another
// repo: shell quoting, escapes, expansions, env prefixes and unknown flags
// can all point gh elsewhere, so an allowlist, not a list of bad spellings.
const VALUE_FLAGS = new Set(['--body', '-b', '--body-file', '-F', '--title', '-t', '--label', '-l', '--assignee', '-a', '--reviewer', '--milestone', '-m'])
const BOOL_FLAGS = new Set(['--approve', '--comment', '-c', '--request-changes', '--edit-last', '--delete-last', '--yes', '--draft', '-d'])
// Quoted text arrives blanked to `""` or `''`; it is only safe as a flag's value.
const BLANKED = /^(?:""|'')$/
const PLAIN = /^[A-Za-z0-9._/@+#][A-Za-z0-9._/@+#-]*$/

function plainValue(value: string | undefined): boolean {
  return value !== undefined && (PLAIN.test(value) || BLANKED.test(value))
}

function plainArgs(rest: string): boolean {
  const words = rest.trim().split(/\s+/).filter(w => w.length > 0)
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? ''
    const eq = word.indexOf('=')
    if (word.startsWith('-') && eq > 0) {
      if (!VALUE_FLAGS.has(word.slice(0, eq)) || !plainValue(word.slice(eq + 1))) return false
    } else if (VALUE_FLAGS.has(word)) {
      i++
      if (!plainValue(words[i])) return false
    } else if (!BOOL_FLAGS.has(word) && !PLAIN.test(word)) {
      return false
    }
  }
  return true
}

function isGated(gates: readonly Rule[], segment: string): boolean {
  return gates.some(g => g.target === 'command' && g.pattern.test(segment))
}

// Every command in the call is a gated one with plain arguments, and none
// hides inside a `$(...)` where a `cd` beside it would move it. Anything else
// (a `cd` however it is spelled, a prefix, an odd flag) means the dialog asks.
function plainCall(command: string, gates: readonly Rule[]): boolean {
  const outer = outerSegments(command)
  // The rules read a no-break space or a vertical tab as a word break; the
  // shell doesn't, so `origin<NBSP>-q` would be one word to git and two here.
  if (outer.some(segment => /[^\x20-\x7e\t]/.test(segment))) return false
  const gatedEverywhere = commandSegments(command).filter(s => isGated(gates, s)).length
  if (outer.filter(s => isGated(gates, s)).length !== gatedEverywhere) return false
  return outer.every(segment => {
    // Azure CLI reads `@file` words as more arguments, so az is scoped only
    // through azScope.
    if (/^\s*az\s/.test(segment)) return false
    const gate = gates.find(g => g.target === 'command' && g.pattern.test(segment))
    const match = gate?.pattern.exec(segment)
    return match !== undefined && match !== null && plainArgs(segment.slice(match.index + match[0].length))
  })
}

// Whether the Bash tool runs zsh, worked out as Claude Code picks its shell:
// the first of CLAUDE_CODE_SHELL and SHELL that names bash or zsh and is
// executable. Anything unsure means bash, whose rules are the stricter ones.
async function detectZsh($: EngineInterface): Promise<boolean> {
  const env = await $.process.run(['env', '-0'])
  if (env.exitCode !== 0) return false
  const vars = new Map(env.stdout.split('\0').map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]))
  for (const name of ['CLAUDE_CODE_SHELL', 'SHELL']) {
    const path = vars.get(name)
    if (path === undefined || !/bash|zsh/.test(path)) continue
    // Claude Code finds a bare name on its own PATH, which may not be this
    // process's; not knowing which shell that is means bash rules.
    if (!path.startsWith('/')) return false
    const test = await $.process.run(['test', '-x', path])
    if (test.exitCode === 0) return path.split('/').pop() === 'zsh'
  }
  return false
}

function runsUnderZsh($: EngineInterface): Promise<boolean> {
  return detectZsh($).catch(() => false)
}

// Variables in Claude Code's own environment that steer gh or git elsewhere.
const STEERING_ENV = /^(?:GH_REPO|GH_HOST|GIT_DIR|GIT_WORK_TREE|GIT_CONFIG\w*)=/m

// gh posts to its default repo, which with several remotes or a
// `gh repo set-default` need not be origin. Only a repo with exactly one
// remote and no gh override can be named by that remote. Run in the
// session's directory, which is where the Bash command runs.
async function soleRemote($: EngineInterface): Promise<string | undefined> {
  const env = await $.process.run(['env'])
  if (env.exitCode !== 0 || STEERING_ENV.test(env.stdout)) return undefined
  const { exitCode, stdout } = await $.process.run(['git', 'config', '--get-regexp', '^remote\\.'], { cwd: await $.session.cwd() })
  if (exitCode !== 0) return undefined
  const lines = stdout.split('\n').filter(l => l.length > 0)
  if (lines.some(l => /^remote\.[^ ]*\.gh-resolved /.test(l))) return undefined
  const urls = lines.flatMap(l => /^remote\.[^ ]*\.url (.+)$/.exec(l)?.[1] ?? [])
  return urls.length === 1 && urls[0] !== undefined ? normalizeRemote(urls[0]) : undefined
}

// ssh and https clones of one repo share their allows, and credentials in an
// https remote never reach the store.
export function normalizeRemote(remote: string): string {
  const trimmed = remote.trim()
  // Only a URL with a scheme has a port after the host; in scp form
  // (`git@host:1234/repo`) the part after the colon is the owner.
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
  const bare = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^@/]+@/, '')
  return (hasScheme ? bare.replace(/^([^/:]+):\d+\//, '$1/') : bare.replace(/^([^/:]+):/, '$1/'))
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    // Azure DevOps ssh and https remotes spell the same repo differently.
    .replace(/^ssh\.dev\.azure\.com\/v3\//i, 'dev.azure.com/')
    .replace(/\/_git\//, '/')
    .toLowerCase()
}

function stringArg(e: object, name: string): string | undefined {
  const value: unknown = Reflect.get(e, name)
  return typeof value === 'string' ? value : undefined
}

// Remote keys that don't change where a push goes or what ls-remote reads.
// pushurl, push, receivepack, uploadpack, vcs and anything new mean asking.
const HARMLESS_REMOTE_KEYS = new Set(['url', 'fetch', 'tagopt', 'prune', 'prunetags', 'skipfetchall', 'skipdefaultupdate', 'promisor', 'partialclonefilter'])

// push.* keys that don't widen what an explicit `git push <remote> <branch>`
// sends: followTags pushes tags, recurseSubmodules pushes other repos,
// pushOption talks to the server. push.default is judged on its value.
const HARMLESS_PUSH_KEYS = new Set(['default', 'autosetupremote', 'useforceifincludes', 'negotiate', 'usebitmaps', 'gpgsign'])

type ConfigEntry = { key: string; value: string }

// `git config -z` ends each entry with NUL and puts a newline between key and
// value, so a value can't pass for a key the way it can in the plain output.
function configEntries(stdout: string): ConfigEntry[] {
  return stdout
    .split('\0')
    .filter(record => record.length > 0)
    .map(record => {
      const nl = record.indexOf('\n')
      return nl === -1 ? { key: record, value: '' } : { key: record.slice(0, nl), value: record.slice(nl + 1) }
    })
}

function configHarmless({ key, value }: ConfigEntry): boolean {
  const lower = key.toLowerCase()
  // `remote.pushDefault` has no remote name, and an explicit remote wins over it.
  if (lower === 'remote.pushdefault') return true
  const remote = /^remote\..+\.([^.]+)$/.exec(lower)
  if (remote?.[1] !== undefined) return HARMLESS_REMOTE_KEYS.has(remote[1])
  const push = /^push\.([^.]+)$/.exec(lower)
  if (push?.[1] !== undefined) return HARMLESS_PUSH_KEYS.has(push[1]) && !(push[1] === 'default' && /^(?:upstream|tracking)$/i.test(value))
  return lower.startsWith('url.')
}

function isLease(gate: Rule): boolean {
  return gate.skills.includes('confirm-lease')
}

// A lease push may be allowed only where it lands on a branch other than the
// remote's default, on the repo the scope names.
// - A push URL, push refspecs or a url.*.insteadOf rewrite of this remote
//   would send it somewhere else.
// - With push.default upstream (or tracking), `git push origin feat` goes to
//   feat's upstream, which is main for a branch made from origin/main.
// - The word must name a local branch by its own name: `refs/heads/main`,
//   `heads/main`, a tag, or `head` (HEAD on a case-insensitive filesystem)
//   would push something else.
// - The default is asked of the remote, not read from origin/HEAD: that is
//   local state an earlier command could have moved, and goes stale when the
//   default changes on the server. No answer means asking.
async function leaseOffDefault($: EngineInterface, command: string, gates: readonly Rule[]): Promise<boolean> {
  const lease = gates.filter(isLease)
  const cwd = await $.session.cwd()
  const config = await $.process.run(['git', 'config', '-z', '--get-regexp', '^(remote|url|push)\\.'], { cwd })
  // Exit 1 means no key matched, which can't be: a lease push needs a remote.
  if (config.exitCode !== 0) return false
  const entries = configEntries(config.stdout)
  if (!entries.every(configHarmless)) return false
  const remotes = entries.flatMap(({ key, value }) => {
    const name = /^remote\.(.+)\.url$/i.exec(key)?.[1]
    return name === undefined ? [] : [{ name, url: value }]
  })
  const only = remotes.length === 1 ? remotes[0] : undefined
  if (only === undefined) return false
  const rewrites = entries.flatMap(({ key, value }) => (/^url\..*\.(?:insteadof|pushinsteadof)$/i.test(key) ? [value] : []))
  if (rewrites.some(prefix => only.url.startsWith(prefix))) return false
  for (const segment of outerSegments(command)) {
    if (!lease.some(g => g.pattern.test(segment))) continue
    const [remote, branch] = segment.trim().split(/\s+/).slice(2).filter(w => !w.startsWith('-'))
    if (remote === undefined || branch === undefined || only.name !== remote || branch.toLowerCase() === 'head') return false
    const ref = await $.process.run(['git', 'rev-parse', '--symbolic-full-name', branch], { cwd })
    if (ref.exitCode !== 0 || ref.stdout.trim() !== `refs/heads/${branch}`) return false
    // No one answers a credential prompt here; failing means asking. The
    // user's own ssh setup is kept, so a passphrase prompt runs to the timeout.
    const head = await $.process.run(['env', 'GIT_TERMINAL_PROMPT=0', 'GCM_INTERACTIVE=never', 'git', 'ls-remote', '--symref', remote, 'HEAD'], { cwd, timeoutMs: 10000 })
    const target = /^ref: (refs\/heads\/\S+)\tHEAD$/m.exec(head.stdout)?.[1]
    // Case is folded because a case-insensitive filesystem resolves `Main` to
    // the local main branch.
    if (head.exitCode !== 0 || target === undefined || target.toLowerCase() === `refs/heads/${branch}`.toLowerCase()) return false
  }
  return true
}

// Fields that point az at another organization or let a PR skip policy.
const AZ_ELSEWHERE = ['Org', 'Detect', 'Subscription', 'Bypass policy', 'Bypass reason']

// An az PR command names its PR by an id that is unique across the whole
// organization, not by repo. It is scoped to this repo only when az, asked
// the way the command will ask it (same directory, same detection), says
// that PR lives in the repo this directory's one remote points at.
async function azScope($: EngineInterface, shown: Shown): Promise<string | undefined> {
  if (shown.name !== 'az repos pr set-vote' && shown.name !== 'az repos pr update') return undefined
  const values = shown.values ?? {}
  const id = values['PR']
  if (id === undefined || !/^\d+$/.test(id) || AZ_ELSEWHERE.some(k => values[k] !== undefined)) return undefined
  const remote = await soleRemote($)
  if (remote === undefined) return undefined
  // A PR that already carries a policy bypass sends it again on completion.
  const { exitCode, stdout } = await $.process.run(
    ['az', 'repos', 'pr', 'show', '--id', id, '--query', '[repository.webUrl, completionOptions.bypassPolicy]', '-o', 'json'],
    { cwd: await $.session.cwd(), timeoutMs: 15000 },
  )
  if (exitCode !== 0) return undefined
  const parsed: unknown = JSON.parse(stdout)
  if (!Array.isArray(parsed)) return undefined
  const [url, bypass]: unknown[] = parsed
  return typeof url === 'string' && bypass !== true && normalizeRemote(url) === remote ? remote : undefined
}

// The scope an "always allow" covers, or undefined when the call can't be
// tied to one. A Bash command is scoped to the repo it runs in; an MCP call
// names its own Azure DevOps project and repo, which may not be this one.
async function scopeOf($: EngineInterface, e: object & { tool: string }, command: string | undefined, shown: Shown, gates: readonly Rule[]): Promise<string | undefined> {
  if (command !== undefined) {
    if (!plainCall(command, gates)) return azScope($, shown)
    if (gates.some(isLease) && !(await leaseOffDefault($, command, gates))) return undefined
    return soleRemote($)
  }
  // Bypassing branch policy is a decision about that one PR.
  if (Reflect.get(e, 'bypassPolicy') === true) return undefined
  const project = stringArg(e, 'project')
  const repository = stringArg(e, 'repositoryId')
  if (project === undefined && repository === undefined) return undefined
  const server = e.tool.split('__')[1] ?? ''
  return `mcp:${server}:${project ?? ''}/${repository ?? ''}`.toLowerCase()
}

async function readAllowed($: EngineInterface): Promise<Map<string, Set<string>>> {
  const value = await $.store.get(STORE_KEY)
  const out = new Map<string, Set<string>>()
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out
  for (const [scope, ids] of Object.entries(value)) {
    if (Array.isArray(ids)) out.set(scope, new Set(ids.filter((v): v is string => typeof v === 'string')))
  }
  return out
}

// A failed lookup means "nothing allowed": the gates ask, instead of the
// whole hook failing open and every rule going quiet.
async function allowedIn($: EngineInterface, scope: string | undefined, session: string | undefined): Promise<Set<string>> {
  if (scope === undefined) return new Set()
  const forSession = (session === undefined ? undefined : sessionAllowed.get(session)) ?? new Set()
  try {
    return new Set([...forSession, ...((await readAllowed($)).get(scope) ?? [])])
  } catch {
    return forSession
  }
}

function allowForSession(session: string, gates: readonly Rule[]): void {
  const ids = sessionAllowed.get(session) ?? new Set()
  for (const gate of gates) ids.add(ruleId(gate))
  sessionAllowed.set(session, ids)
}

async function allowGates($: EngineInterface, scope: string, gates: readonly Rule[]): Promise<void> {
  const all = await readAllowed($)
  const ids = all.get(scope) ?? new Set()
  for (const gate of gates) ids.add(ruleId(gate))
  all.set(scope, ids)
  await $.store.set(STORE_KEY, Object.fromEntries([...all].map(([s, set]) => [s, [...set]])))
}

const BODY_FILE = /(?:^|\s)(?:--body-file|-F)(?:=|\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g

// `gh issue create --body-file notes.md` shows nothing of what gets posted,
// so the file's text is added to the preview. Where the command's words were
// read exactly, those are the paths; otherwise they are guessed from the
// text, and a path that depends on an earlier `cd` or a shell expansion is
// named but not read, since guessing it could show a different file.
async function bodyFiles($: EngineInterface, command: string, shown: Shown, gates: readonly Rule[]): Promise<string> {
  const exact = shown.bodyFiles !== undefined
  const moved = !exact && outerSegments(command).some(s => !isGated(gates, s))
  const paths = shown.bodyFiles ?? [...command.matchAll(BODY_FILE)].map(m => m[1] ?? m[2] ?? m[3] ?? '')
  const parts: string[] = []
  for (const path of paths) {
    if (path === '' || path === '-') continue
    // A device such as /dev/stdin could block the read.
    if (path.startsWith('/dev/')) {
      parts.push(`  Body file ${path} (not read)`)
      continue
    }
    if ((!exact && /^[~$]/.test(path)) || (moved && !path.startsWith('/'))) {
      parts.push(`  Body file ${path} (not read: its location depends on the shell)`)
      continue
    }
    try {
      const full = path.startsWith('/') ? path : `${await $.session.cwd()}/${path}`
      const text = await $.fs.read(full)
      parts.push(typeof text === 'string' ? block(`Body file ${path}`, text) : `  Body file ${path} (could not be read)`)
    } catch {
      parts.push(`  Body file ${path} (could not be read)`)
    }
  }
  return parts.join('\n')
}

// A command the layout couldn't read is named in the question by the command
// that tripped the gate, not by its first line: in `python3 - <<'PY' ... &&
// git push --force-with-lease` the push is what is being asked about. It is
// quoted as written, `-C dir` and `GIT_DIR=` included, since those say where
// it runs; one inside a `$(...)` has only its matched form, quotes blanked.
function gatedHead(shown: Shown, command: string, all: readonly Rule[], gates: readonly Rule[], zsh: boolean): Shown {
  if (shown.name !== undefined) return shown
  const others = commandSegments(command).length - 1
  // The gate a part gets is the first rule it matches, as in judge. A force
  // push beside a lease push is the one to name.
  const gateOf = (segment: string) => {
    const rule = all.find(r => r.target === 'command' && r.pattern.test(segment))
    return rule !== undefined && gates.includes(rule) ? rule : undefined
  }
  const parts = outerParts(command)
  const part = parts.find(p => {
    const gate = gateOf(p.segment)
    return gate !== undefined && neverAlways(gate)
  }) ?? parts.find(p => gateOf(p.segment) !== undefined)
  // A push split over lines with `\` would show as `git push \` alone.
  if (part !== undefined) return { ...shown, head: formatCommand(part.source.replace(/[ \t]*\\\r?\n[ \t]*/g, ' '), zsh).head, others }
  const hit = commandSegments(command).find(s => isGated(gates, s))
  if (hit === undefined) return shown
  return { ...shown, head: hit.trim().replace(/""|''/g, '"…"'), others }
}

const PANE = 'skill-router-approve'
// Rows of the call a remote dialog card holds above the engine's dialog,
// counted at 40 columns as the card is: the card takes 48 in all, and the
// question and options need the rest.
const CARD_ROWS = 24
// An `open` another plugin's hook holds must not hold the gate: past this the
// panel counts as not placed and the call is shown in the transcript.
const OPEN_WAIT_MS = 2000

// Calls waiting on an approval dialog. Each has a question no other waiting
// call has, so a dialog card never shows another call's text.
const waiting = new Map<number, { question: string; text: string }>()
let nextId = 0

// The panel and cards read `waiting`, which the engine cannot see change.
function changed($: EngineInterface): void {
  try {
    $.ui.invalidate('ui.render')
  } catch {
    // Nothing draws them (a -p run); there is nothing to redraw.
  }
}

function forCard(text: string): string {
  const lines = text.split('\n')
  const kept: string[] = []
  let rows = 0
  for (const line of lines) {
    rows += Math.max(1, Math.ceil(line.length / 40))
    if (rows > CARD_ROWS) break
    kept.push(line)
  }
  const left = lines.length - kept.length
  if (left === 0) return text
  return `${kept.join('\n')}\n… (${left} more line${left === 1 ? '' : 's'}; ask Claude for the full text before approving)`
}

// Whether the panel may be up, and how many calls are opening it: a call
// finishing closes it only when no other call is waiting or about to wait.
let paneOpen = false
let opening = 0

// A panel is opened only when the terminal is the one surface: placement is
// reported across surfaces, and on the phone an unasked panel takes over the
// screen and covers the dialog, whose card holds the call there anyway.
async function openPanel($: EngineInterface): Promise<boolean> {
  const surfaces = await $.session.surfaces().catch((): readonly string[] => [])
  if (surfaces.length !== 1 || surfaces[0] !== 'terminal') return false
  opening += 1
  try {
    const open = $.ui.open({ id: PANE, title: 'skill-router: approve' }).catch(() => undefined)
    // An open that lands after the wait put up a panel nobody is using.
    void open.then(async opened => {
      if (opened?.isPlaced === true) {
        paneOpen = true
        await closePanelIfIdle($)
      }
    })
    const opened = await Promise.race([
      open,
      // A clock that cannot sleep leaves the open to settle alone.
      $.clock.sleep(OPEN_WAIT_MS).then(() => undefined, () => new Promise<undefined>(() => {})),
    ])
    if (opened?.isPlaced === true) {
      paneOpen = true
      return true
    }
    paneOpen = true
    return false
  } finally {
    opening -= 1
  }
}

async function closePanelIfIdle($: EngineInterface): Promise<void> {
  if (!paneOpen || waiting.size > 0 || opening > 0) return
  paneOpen = false
  await $.ui.close({ id: PANE }).catch(() => undefined)
}

// The engine refuses AskUserQuestion through $.tool.call and $.ui.ask has no
// preview box, so the full call is drawn beside the dialog instead of
// squashed into its question line: in a side panel on a wide terminal, and in
// the dialog card itself on the desktop app, VS Code and the phone. Anywhere
// else it is a transcript row.
async function approve($: EngineInterface, gates: readonly Rule[], shown: Shown, scope: string | undefined, session: string | undefined): Promise<string | undefined> {
  const messages = gates.map(g => g.message).join(' ')
  const canAlways = scope !== undefined && !gates.some(neverAlways)
  const canSession = canAlways && session !== undefined
  // The call is named in the question too, so the dialog says what it asks
  // about wherever the full text is drawn.
  const head = (shown.head.length > 200 ? `${shown.head.slice(0, 200)}…` : shown.head).replaceAll('`', "'")
  const others = shown.others === undefined || shown.others === 0 ? '' : ` and ${shown.others} other command${shown.others === 1 ? '' : 's'}`
  // Against the head as the question draws it: cut, or with backticks
  // swapped, it no longer says exactly what runs.
  const isLong = shown.text !== head
  const id = nextId++
  let answer: string | undefined
  let placed = false
  try {
    placed = isLong && (await openPanel($))
    const more = !isLong ? '' : placed ? ' (full text in the side panel)' : ' (full text above)'
    let question = `${messages} Run \`${head}\`${others}${more}?`
    // Two calls can share a head; the number keeps each card on its own text.
    if ([...waiting.values()].some(w => w.question === question)) question = `${question} (#${id})`
    waiting.set(id, { question, text: shown.text })
    changed($)
    if (isLong && !placed) $.ui.log(`skill-router asks before running this: ${oneLine(preview(shown.text))}`)
    answer = await $.ui.ask(question, {
      header: 'Approve',
      options: [RUN, ...(canSession ? [SESSION] : []), ...(canAlways ? [ALWAYS] : []), DONT_RUN],
    })
  } catch {
    answer = undefined
  } finally {
    waiting.delete(id)
    changed($)
    await closePanelIfIdle($)
  }
  if (answer === undefined) return `${messages} The approval dialog was dismissed, or nobody was here to answer it, so it was not run.`
  if (answer === RUN) return undefined
  if (answer === SESSION && canSession) {
    allowForSession(session, gates)
    return undefined
  }
  if (answer === ALWAYS && canAlways) {
    try {
      await allowGates($, scope, gates)
    } catch {
      $.ui.log('skill-router could not save "always allow"; it will ask again next time.')
    }
    return undefined
  }
  if (answer === DONT_RUN) return `The user did not approve this. ${messages}`
  // Text typed under "Other" is the person's instruction, not a refusal.
  return `Not run. The user answered: "${answer}"`
}

function questionOf(questions: readonly unknown[]): string | undefined {
  const first = questions[0]
  if (typeof first !== 'object' || first === null || !('question' in first)) return undefined
  return typeof first.question === 'string' ? first.question : undefined
}

export const register: Register = on => {
  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => {
    const { Box, Text, Code } = $.ui.resolve(e)
    const calls = [...waiting.entries()]
    if (calls.length === 0) return <Text dimColor>Nothing waiting for approval.</Text>
    return (
      <Box flexDirection="column">
        {calls.map(([id, call]) => (
          <Box key={`call-${id}`} flexDirection="column">
            {calls.length > 1 && <Text bold>{call.question}</Text>}
            <Code source={call.text} language="bash" />
          </Box>
        ))}
      </Box>
    )
  })

  // The desktop app, VS Code and the phone draw markdown in the dialog card,
  // so the call goes there; the terminal's dialog has the panel or the row.
  on('ui.render', { component: 'AskUserQuestion' }, async ($, e, next) => {
    const dialog = await next(e)
    const question = questionOf(e.props.questions)
    const call = [...waiting.values()].find(w => w.question === question)
    if (e.surface === 'terminal' || call === undefined) return dialog
    const { Box, Markdown } = $.ui.resolve(e)
    // One backtick past the longest run in the text, so nothing in it can
    // close the fence and draw as card text above the question.
    const fence = '`'.repeat(Math.max(3, ...[...call.text.matchAll(/`+/g)].map(m => m[0].length + 1)))
    return (
      <Box flexDirection="column">
        <Markdown text={`${fence}bash\n${forCard(call.text)}\n${fence}`} />
        {dialog}
      </Box>
    )
  })

  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const id = await $.session.id().catch(() => undefined)
    const level = id === undefined ? undefined : shownLevels.get(id)
    if (level === undefined || level === 'on') return next(e)
    return next({ ...e, props: { ...e.props, modes: [...e.props.modes, level === 'off' ? 'approvals off' : 'approvals trusted'] } })
  })

  on('session.start', async ($, e, next) => {
    await loadRules($)
    await $.command.register({
      name: 'gates',
      description: 'Show the approval level and what is always allowed, reset both, or set the level (on, trusted, off) for this session or, with "project", this project',
      argumentHint: '[reset|on|trusted|off] [project]',
    })
    await levelOf($)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'gates' }, async ($, e) => {
    const [arg = '', where, ...extra] = e.args.trim().split(/\s+/)
    if (!isLevel(arg) && (where !== undefined || (arg !== '' && arg !== 'reset'))) return { text: 'usage: /gates [reset | on|trusted|off [project]]' }
    if (isLevel(arg)) {
      // The model must not lower the dialogs that ask about its own calls.
      const by = e.origin?.kind
      if (by !== 'composer' && by !== 'bridge') return { text: 'only the person can set the approval level, by typing /gates on, /gates trusted or /gates off.' }
      if (extra.length > 0 || (where !== undefined && where !== 'project')) return { text: 'usage: /gates [reset | on|trusted|off [project]]' }
      try {
        const id = await $.session.id()
        if (where === 'project') {
          const project = await projectKey($)
          if (project === undefined) return { text: 'not in a git repo, so there is no project to save a level for; /gates <level> sets it for this session.' }
          await saveLevel($, project, arg)
          sessionLevels.delete(id)
        } else {
          sessionLevels.set(id, arg)
        }
        await levelOf($)
      } catch {
        return { text: 'could not set the approval level.' }
      }
      if (where !== 'project') return { text: `approvals for this session: ${LEVEL_TEXT[arg]}.` }
      if (arg === 'on') return { text: `this project no longer has a saved level; approvals ${LEVEL_TEXT[arg]}.` }
      return { text: `approvals saved for this project: ${LEVEL_TEXT[arg]}.` }
    }
    let allowed: Map<string, Set<string>>
    let all: Rule[]
    let prefix: string | undefined
    try {
      if (arg === 'reset') {
        sessionAllowed.clear()
        sessionLevels.clear()
        shownLevels.clear()
        await $.store.delete(STORE_KEY)
        await $.store.delete(LEVELS_KEY)
        await levelOf($)
        return { text: 'every gate asks again, except REST reads, in every project and in every session of this window.' }
      }
      allowed = await readAllowed($)
      all = await loadRules($)
      prefix = await $.session.id().then(id => `${id}\n`, () => undefined)
    } catch {
      return { text: 'could not read or reset the allow list.' }
    }
    const list = (from: Map<string, Set<string>>): string[] => {
      const lines: string[] = []
      for (const [scope, ids] of from) {
        const names = all.filter(r => ids.has(ruleId(r))).map(r => `  - ${r.message}`)
        if (names.length > 0) lines.push(scope, ...names)
      }
      return lines
    }
    const always = list(allowed)
    const mine = new Map<string, Set<string>>()
    for (const [key, ids] of sessionAllowed) if (prefix !== undefined && key.startsWith(prefix)) mine.set(key.slice(prefix.length), ids)
    const session = list(mine)
    const current = await levelOf($)
    const status = [
      `approvals are ${current.level}${current.from === 'default' ? '' : current.from === 'project' ? ' for this project' : ' for this session'}: ${LEVEL_TEXT[current.level].slice(current.level.length + 2)}.`,
    ]
    if (always.length === 0 && session.length === 0) return { text: [...status, 'no gates are always allowed.'].join('\n') }
    return {
      text: [
        ...status,
        ...(always.length > 0 ? ['always allowed (/gates reset to undo):', ...always] : []),
        ...(session.length > 0 ? ['allowed for this session:', ...session] : []),
      ].join('\n'),
    }
  })

  // The skill's text is now in this conversation, which is what the block
  // rules ask for. A refusal from below comes back as an error, not a deny;
  // a loaded skill reads "Execute skill: <name>" even where the result is
  // flagged as an error (headless runs), so that text is the tell.
  on('tool.call', { tool: 'Skill' }, async ($, e, next) => {
    const ran = await next(e)
    const isLoaded =
      ran.deny === undefined && (ran.isError !== true || (typeof ran.text === 'string' && ran.text.startsWith('Execute skill:')))
    const skill = isLoaded ? await ruleSkill($, e.skill) : undefined
    if (skill !== undefined) loadedFor(e.agentId).add(skill)
    return ran
  })

  // `/commit` typed by the person loads the skill without the Skill tool.
  on('command.run', async ($, e, next) => {
    const ran = await next(e)
    const skill = await ruleSkill($, e.command)
    if (skill !== undefined) loadedFor(undefined).add(skill)
    return ran
  })

  // A compaction drops the skills' text from that conversation, so they count
  // again only once reloaded. A precompute or a vetoed compaction keeps it.
  on('session.compact', async ($, e, next) => {
    const ran = await next(e)
    if (e.trigger !== 'precompute' && ran.skip === undefined) loaded.delete(e.agentId ?? MAIN)
    return ran
  })
  on('session.end', ($, e, next) => {
    loaded.clear()
    sessionLevels.delete(e.sessionId)
    shownLevels.delete(e.sessionId)
    for (const key of sessionAllowed.keys()) if (key.startsWith(`${e.sessionId}\n`)) sessionAllowed.delete(key)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (e.tool === 'Skill' || e.tool === 'AskUserQuestion') return next(e)
    const all = await loadRules($)
    const command = e.tool === 'Bash' ? e.command : undefined
    let segments: string[] | undefined
    try {
      segments = command === undefined ? undefined : commandSegments(command)
    } catch {
      // Failing open here would run a command whose gates were never checked.
      return { deny: 'skill-router could not split this command into the commands it runs, so it was not run. Run them as separate, simpler calls.' }
    }
    const verdict = segments !== undefined
      ? judge(all, segments, 'command', loadedFor(e.agentId))
      : judge(all, [e.tool], 'tool', loadedFor(e.agentId))

    if (verdict.kind === 'block') {
      return {
        deny: `Invoke the ${listSkills(verdict.missing)} skill with the Skill tool before running this. Once it has loaded in this conversation, the call is allowed.`,
      }
    }
    if (verdict.kind === 'gate') {
      // From here on an error refuses the call: the catch below runs the tool,
      // which would skip a dialog the person never saw.
      let refusal: string | undefined
      try {
        // Without a scope the dialog still asks, just without "always".
        const { level } = await levelOf($)
        const zsh = command !== undefined && (await runsUnderZsh($))
        const tiers = await tiersOf($, e, command, all, verdict.gates, level, zsh)
        const tierOf = (g: Rule) => tiers.get(g) ?? LOSES_WORK
        // Reads run at every level, without a transcript line.
        const gates = verdict.gates.filter(g => tierOf(g) > READ)
        if (gates.length === 0) return next(e)
        const formatted = command !== undefined ? formatCommand(command, zsh) : formatTool(e)
        const scope = await scopeOf($, e, command, formatted, gates).catch(() => undefined)
        const session = await sessionKey($, scope)
        const allowed = await allowedIn($, scope, session)
        const byLevel = gates.filter(g => tierOf(g) <= RUNS_UP_TO[level])
        const asking = gates.filter(g => tierOf(g) > RUNS_UP_TO[level] && (neverAlways(g) || !allowed.has(ruleId(g))))
        if (asking.length === 0) {
          const why = byLevel.length > 0 ? `approvals are ${level} (/gates on)` : `allowed in ${scope ?? 'this project'} (/gates to review)`
          $.ui.log(`skill-router: ${why}: ${oneLine(preview(formatted.text))}`)
        } else {
          // Every gated command counts as known here, reads included: one the
          // level lets through runs too, and isn't a `cd`.
          const files = command !== undefined ? await bodyFiles($, command, formatted, verdict.gates) : ''
          // Named by a gate still asking, not one already allowed.
          const named = command !== undefined ? gatedHead(formatted, command, all, asking, zsh) : formatted
          refusal = await approve($, asking, { ...named, text: [formatted.text, files].filter(t => t.length > 0).join('\n') }, scope, session)
        }
      } catch (error) {
        refusal = `skill-router could not finish asking about this, so it was not run (${error instanceof Error ? error.message : String(error)}).`
      }
      if (refusal !== undefined) return { deny: refusal }
    }
    return next(e)
  }).catch(($, e, next) =>
    // A broken rules file or a bug must not stop every tool call; the old
    // shell advisor failed open the same way.
    next(e),
  )
}
