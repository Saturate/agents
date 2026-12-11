import type { RenderSurface } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { normalizeRemote } from './register'

const CONF = [
  'gate\t^[[:space:]]*gh[[:space:]]+pr[[:space:]]+comment\tdraft-first\tThis posts a public comment.',
  'gate\t^[[:space:]]*gh[[:space:]]+pr[[:space:]]+review\tdraft-first\tThis posts a review.',
  'block\t^[[:space:]]*git[[:space:]]+commit\tcommit',
  'block-tool\t^mcp__.+__repo_pull_request_write$\tmake-pr',
  'gate-tool\t^mcp__.+__repo_pull_request_thread_write$\tdraft-first\tThis posts a comment on a pull request.',
  'gate\t^[[:space:]]*git[[:space:]]+push([[:space:]]+(-q|--quiet|-u|--set-upstream|--force-with-lease))*([[:space:]]+--force-with-lease([[:space:]]+(-q|--quiet|-u|--set-upstream|--force-with-lease))*[[:space:]]+[A-Za-z0-9_][A-Za-z0-9_.-]*([[:space:]]+(-q|--quiet|-u|--set-upstream|--force-with-lease))*[[:space:]]+[A-Za-z0-9_][A-Za-z0-9_./-]*|[[:space:]]+[A-Za-z0-9_][A-Za-z0-9_.-]*([[:space:]]+(-q|--quiet|-u|--set-upstream|--force-with-lease))*[[:space:]]+--force-with-lease([[:space:]]+(-q|--quiet|-u|--set-upstream|--force-with-lease))*[[:space:]]+[A-Za-z0-9_][A-Za-z0-9_./-]*|[[:space:]]+[A-Za-z0-9_][A-Za-z0-9_.-]*([[:space:]]+(-q|--quiet|-u|--set-upstream|--force-with-lease))*[[:space:]]+[A-Za-z0-9_][A-Za-z0-9_./-]*([[:space:]]+(-q|--quiet|-u|--set-upstream|--force-with-lease))*[[:space:]]+--force-with-lease)([[:space:]]+(-q|--quiet|-u|--set-upstream|--force-with-lease))*[[:space:]]*$\tconfirm-lease\tThis force-pushes a branch.',
  'gate\t^[[:space:]]*git[[:space:]]+push.*--force\tconfirm-destructive\tThis force-pushes.',
  'gate\t^[[:space:]]*git[[:space:]]+reset[[:space:]]+--hard\tconfirm-destructive\tThis discards changes.',
  'gate\t^[[:space:]]*gh[[:space:]]+repo[[:space:]]+fork\tconfirm-each\tThis forks a repository.',
  'gate\t^[[:space:]]*az[[:space:]]+repos[[:space:]]+pr[[:space:]]+(set-vote|update)\tconfirm-external\tThis changes an Azure DevOps PR.',
  'gate\t^[[:space:]]*az[[:space:]]+devops[[:space:]]+invoke\tconfirm-write\tThis calls the Azure DevOps REST API.',
  'gate\t^[[:space:]]*az[[:space:]]+rest\tconfirm-write\tThis calls an Azure REST API.',
].join('\n')

// $.ui.ask is a tool.call of AskUserQuestion, answered here as the engine would.
function answerAsk(e: { questions?: readonly { question: string }[] }, label: string) {
  const question = e.questions?.[0]?.question ?? ''
  return { result: { questions: e.questions, answers: { [question]: label } } }
}

type Setup = {
  answer?: string
  ran: string[]
  asked: string[]
  logged?: string[]
  offered?: string[]
  remote?: string | null
  gitConfig?: string
  env?: string
  files?: Record<string, string>
  failing?: 'store' | 'repo' | 'cwd' | 'session'
  sessionId?: string
  // Shell paths that aren't executable.
  missing?: string[]
  // The repo `az repos pr show` reports for a PR id.
  azPrRepos?: Record<string, string>
  azShown?: string[]
  // The default branch `git ls-remote --symref` reports; null when it fails.
  defaultBranch?: string | null
  // Set to have the side panel placed; 'closed' is pushed when it closes.
  panel?: string[]
  surfaces?: RenderSurface[]
  // False to have the panel opened but not placed (a narrow terminal).
  placed?: boolean
  // Runs while the dialog is up, as a surface drawing beside it would.
  whileAsking?: (question: string) => Promise<void>
  // The common git dir `git rev-parse --git-common-dir` reports.
  commonDir?: string
}

function engine(on: Parameters<Parameters<typeof test>[1]>[1], setup: Setup) {
  on('fs.read', (_, e) => {
    const file = setup.files?.[e.path]
    if (file !== undefined) return { value: file }
    if (e.path.endsWith('advisor-rules.conf')) return { value: CONF }
    throw new Error('no such file')
  })
  on('process.run', (_, e) => {
    if (setup.failing === 'repo') throw new Error('git failed')
    if (e.argv[0] === 'env' && e.argv.includes('ls-remote')) {
      const head = setup.defaultBranch === undefined ? 'refs/heads/main' : setup.defaultBranch
      return { value: { exitCode: head === null ? 128 : 0, stdout: head === null ? '' : `ref: ${head}\tHEAD\nabc123\tHEAD\n`, stderr: '' } }
    }
    if (e.argv[0] === 'env') {
      const env = setup.env ?? 'PATH=/bin\n'
      return { value: { exitCode: 0, stdout: e.argv[1] === '-0' ? env.split('\n').join('\0') : env, stderr: '' } }
    }
    if (e.argv[0] === 'test') return { value: { exitCode: setup.missing?.includes(e.argv[2] ?? '') === true ? 1 : 0, stdout: '', stderr: '' } }
    if (e.argv[0] === 'az') {
      const id = e.argv[e.argv.indexOf('--id') + 1] ?? ''
      setup.azShown?.push(id)
      const url = setup.azPrRepos?.[id]
      return { value: { exitCode: url === undefined ? 1 : 0, stdout: url === undefined ? '' : JSON.stringify(url.endsWith('#bypass') ? [url.slice(0, -7), true] : [url, null]), stderr: '' } }
    }
    if (e.argv.includes('--git-common-dir')) return { value: { exitCode: 0, stdout: `${setup.commonDir ?? '/repo/.git'}\n`, stderr: '' } }
    if (e.argv[1] === 'rev-parse') {
      // As git resolves a branch word: full and `heads/` names to the branch they name.
      const word = e.argv[3] ?? ''
      const ref = word.startsWith('refs/') ? word : word.startsWith('heads/') ? `refs/${word}` : `refs/heads/${word}`
      return { value: { exitCode: 0, stdout: `${ref}\n`, stderr: '' } }
    }
    if (e.argv.includes('-z')) {
      const remote = setup.remote === undefined ? 'git@example:me/repo.git' : setup.remote
      const plain = setup.gitConfig ?? (remote === null ? '' : `remote.origin.url ${remote}\nremote.origin.fetch +refs/heads/*:refs/remotes/origin/*\n`)
      // Entries as `git config -z` prints them; a value with a newline in it is written as \\n here.
      const z = plain.split('\n').filter(l => l.length > 0).map(l => `${l.replace(' ', '\n').replaceAll('\\n', '\n')}\0`).join('')
      return { value: { exitCode: z === '' ? 1 : 0, stdout: z, stderr: '' } }
    }
    const remote = setup.remote === undefined ? 'git@example:me/repo.git' : setup.remote
    const stdout = setup.gitConfig ?? (remote === null ? '' : `remote.origin.url ${remote}\nremote.origin.fetch +refs/heads/*:refs/remotes/origin/*\n`)
    return { value: { exitCode: stdout === '' ? 1 : 0, stdout, stderr: '' } }
  })
  on('session.cwd', () => {
    if (setup.failing === 'cwd') throw new Error('cwd lookup failed')
    return { value: '/repo' }
  })
  on('session.id', () => {
    if (setup.failing === 'session') throw new Error('no session')
    return { value: setup.sessionId ?? 's1' }
  })
  on('command.list', () => ({ value: [{ name: 'commit', description: '', source: 'user' }] }))
  if (setup.failing === 'store') {
    on('store.get', () => {
      throw new Error('store is down')
    })
  } else {
    mock.store(on)
  }
  // The layout is checked with its line breaks: the notice spells each as ⏎.
  on('ui.log', (_, e) => {
    setup.logged?.push(e.text.replaceAll(' ⏎ ', '\n'))
    return { value: undefined }
  })
  on('session.surfaces', () => ({ value: setup.surfaces ?? [] }))
  if (setup.panel !== undefined) {
    on('ui.open', () => {
      setup.panel?.push('opened')
      return { value: setup.placed === false ? { isPlaced: false, reason: 'narrow' } : { isPlaced: true } }
    })
    on('ui.close', () => {
      setup.panel?.push('closed')
      return { value: undefined }
    })
  }
  on('tool.call', (_, e) => {
    if (e.tool === 'AskUserQuestion') {
      setup.asked.push(e.questions?.[0]?.question ?? '')
      if (setup.whileAsking !== undefined) {
        const question = e.questions?.[0]?.question ?? ''
        return setup.whileAsking(question).then(() => (setup.answer === undefined ? { deny: 'no one to ask' } : answerAsk(e, setup.answer)))
      }
      setup.offered?.push(JSON.stringify(e.questions?.[0]?.options ?? []))
      if (setup.answer === undefined) return { deny: 'no one to ask' }
      return answerAsk(e, setup.answer)
    }
    setup.ran.push(e.tool === 'Bash' ? e.command : e.tool)
    return { result: {} }
  })
}

test('git commit is refused until the commit skill has loaded', async ($, on) => {
  const setup: Setup = { ran: [], asked: [] }
  engine(on, setup)

  const before = JSON.stringify(await $.tool.call({ tool: 'Bash', command: 'git commit -m x' }))
  await $.tool.call({ tool: 'Skill', skill: 'commit' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })

  expect(before).toContain('`/commit`')
  expect(setup.ran).toEqual(['Skill', 'git commit -m x'])
})

test('a skill typed as a slash command counts as loaded', async ($, on) => {
  const setup: Setup = { ran: [], asked: [] }
  engine(on, setup)
  on('command.run', () => ({}))

  await $.command.run({ command: 'commit', args: '' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })

  expect(setup.ran).toEqual(['git commit -m x'])
})

test('a skill the main conversation loaded does not unlock a subagent', async ($, on) => {
  const setup: Setup = { ran: [], asked: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Skill', skill: 'commit' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m x', agentId: 'a1' })

  expect(setup.ran).toEqual(['Skill'])
})

test('a gated command runs only when the person approves it', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [] }
  engine(on, setup)

  const refused = JSON.stringify(await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "hi"' }))
  setup.answer = 'Run it'
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "hi"' })

  expect(refused).toContain('did not approve')
  expect(setup.logged?.join('\n')).toContain('gh pr comment\n  PR  1\n  Body\n  │ hi')
  expect(setup.ran).toEqual(['gh pr comment 1 --body "hi"'])
})

test('text typed under Other reaches the model as the instruction', async ($, on) => {
  const setup: Setup = { answer: 'Fine, but drop the second paragraph first', ran: [], asked: [] }
  engine(on, setup)

  const out = JSON.stringify(await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "hi"' }))

  expect(out).toContain('drop the second paragraph first')
  expect(out).not.toContain('did not approve')
  expect(setup.ran).toEqual([])
})

test('a skill installed through the agents plugin unlocks its rule', async ($, on) => {
  const ran: string[] = []
  on('fs.read', () => ({ value: CONF }))
  on('command.list', () => ({ value: [{ name: 'agents:commit', description: '', source: 'plugin', plugin: 'agents' }] }))
  on('command.run', () => ({}))
  on('tool.call', (_, e) => {
    ran.push(e.tool === 'Bash' ? e.command : e.tool)
    return { result: {} }
  })

  await $.tool.call({ tool: 'Skill', skill: 'commit' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })

  expect(ran).toEqual(['Skill', 'git commit -m x'])
})

test('a gate with nobody to ask is refused', async ($, on) => {
  const setup: Setup = { ran: [], asked: [] }
  engine(on, setup)

  const out = JSON.stringify(await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "hi"' }))

  expect(out).toContain('nobody was here to answer it')
  expect(setup.ran).toEqual([])
})

test('MCP tools follow the tool rules', async ($, on) => {
  const setup: Setup = { answer: 'Run it', ran: [], asked: [] }
  engine(on, setup)

  const blocked = JSON.stringify(await $.tool.call({ tool: 'mcp__ado__repo_pull_request_write', title: 't' }))
  await $.tool.call({ tool: 'mcp__ado__repo_pull_request_thread_write', content: 'c' })

  expect(blocked).toContain('`/make-pr`')
  expect(setup.asked.length).toBe(1)
  expect(setup.ran).toEqual(['mcp__ado__repo_pull_request_thread_write'])
})

test('a refused or unknown Skill call does not unlock anything', async ($, on) => {
  const ran: string[] = []
  on('fs.read', () => ({ value: CONF }))
  on('command.list', () => ({ value: [{ name: 'commit', description: '', source: 'user' }] }))
  on('tool.call', (_, e) => {
    if (e.tool === 'Skill') return { result: 'Error: refused', text: 'refused', isError: true }
    ran.push(e.tool === 'Bash' ? e.command : e.tool)
    return { result: {} }
  })

  await $.tool.call({ tool: 'Skill', skill: 'commit' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })

  expect(ran).toEqual([])
})

test('a skill name the session does not know does not count', async ($, on) => {
  const setup: Setup = { ran: [], asked: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Skill', skill: 'nope:commitx' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })

  expect(setup.ran).toEqual(['Skill'])
})

test("another plugin's skill with the same name does not unlock the rule", async ($, on) => {
  const ran: string[] = []
  on('fs.read', () => ({ value: CONF }))
  on('command.list', () => ({ value: [{ name: 'other:commit', description: '', source: 'plugin', plugin: 'other' }] }))
  on('tool.call', (_, e) => {
    ran.push(e.tool === 'Bash' ? e.command : e.tool)
    return { result: {} }
  })

  await $.tool.call({ tool: 'Skill', skill: 'other:commit' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })

  expect(ran).toEqual(['Skill'])
})

test('a command no rule matches runs untouched', async ($, on) => {
  const setup: Setup = { ran: [], asked: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'git status' })

  expect(setup.ran).toEqual(['git status'])
})

test('always allow stops asking for that rule in this project only', async ($, on) => {
  const setup: Setup = { answer: 'Always allow in this project', ran: [], asked: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })
  setup.answer = "Don't run"
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 2 --body "b"' })
  setup.remote = 'git@example:me/other.git'
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 3 --body "c"' })

  expect(setup.asked.length).toBe(2)
  expect(setup.ran).toEqual(['gh pr comment 1 --body "a"', 'gh pr comment 2 --body "b"'])
})

test('an ssh and an https clone of one repo share their allows', async ($, on) => {
  const setup: Setup = { answer: 'Always allow in this project', ran: [], asked: [], remote: 'git@github.com:Me/Repo.git' }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })
  setup.remote = 'https://user:secret@github.com/me/repo'
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 2 --body "b"' })
  const listed = JSON.stringify(await $.command.run({ command: 'gates', args: '' }))

  expect(setup.asked.length).toBe(1)
  expect(listed).toContain('github.com/me/repo')
  expect(listed).not.toContain('secret')
})

test('a command aimed at another repo is not covered by always allow', async ($, on) => {
  const setup: Setup = { answer: 'Always allow in this project', ran: [], asked: [], offered: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })
  setup.answer = "Don't run"
  const elsewhere = [
    'gh pr comment 2 -R someone/else --body "b"',
    'gh pr comment 2 -Rsomeone/else --body "b"',
    'gh pr comment https://github.com/someone/else/pull/2 --body "b"',
    'GH_REPO=someone/else gh pr comment 2 --body "b"',
    'cd ../else && gh pr comment 3 --body "c"',
    '"cd" ../else && gh pr comment 3 --body "c"',
    '\\cd ../else && gh pr comment 3 --body "c"',
    'gh pr comment 1 --body "$(cd ../else && gh pr comment 9 --body x)"',
    'gh pr comment 1 --body `cd ../else; gh pr comment 9 --body x`',
    'gh pr comment 2 "-R" someone/else --body "b"',
    "gh pr comment 2 '--repo' someone/else --body b",
    'gh pr comment 2 -\\R someone/else --body b',
    'gh pr comment 2 ${X:--R} someone/else --body b',
    'GIT_CONFIG_COUNT=1 gh pr comment 2 --body b',
    'env GH_REPO=x/y gh pr comment 2 --body b',
  ]
  for (const command of elsewhere) await $.tool.call({ tool: 'Bash', command })

  expect(setup.asked.length).toBe(1 + elsewhere.length)
  expect(setup.offered?.[1]).not.toContain('Always')
  expect(setup.ran).toEqual(['gh pr comment 1 --body "a"'])
})

test('destructive gates never offer always allow', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'git reset --hard' })

  expect(setup.offered?.[0]).not.toContain('Always')
})

test('an MCP allow covers only the Azure DevOps repo it was given for', async ($, on) => {
  const setup: Setup = { answer: 'Always allow in this project', ran: [], asked: [], offered: [] }
  engine(on, setup)
  const tool = 'mcp__ado__repo_pull_request_thread_write'

  await $.tool.call({ tool, project: 'P', repositoryId: 'web', content: 'a' })
  setup.answer = "Don't run"
  await $.tool.call({ tool, project: 'P', repositoryId: 'web', content: 'b' })
  await $.tool.call({ tool, project: 'P', repositoryId: 'api', content: 'c' })
  await $.tool.call({ tool, content: 'd' })

  expect(setup.asked.length).toBe(3)
  expect(setup.offered?.[2]).not.toContain('Always')
  expect(setup.ran).toEqual([tool, tool])
})

test('/gates reset makes every gate ask again', async ($, on) => {
  const setup: Setup = { answer: 'Always allow in this project', ran: [], asked: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })
  const before = JSON.stringify(await $.command.run({ command: 'gates', args: '' }))
  await $.command.run({ command: 'gates', args: 'reset' })
  const after = JSON.stringify(await $.command.run({ command: 'gates', args: '' }))
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 2 --body "b"' })

  expect(before).toContain('This posts a public comment.')
  expect(after).toContain('no gates are always allowed')
  expect(setup.asked.length).toBe(2)
})

test('a body file is shown, unless its location depends on an earlier cd', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [], files: { '/repo/body.md': 'ROOT BODY' } }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body-file=body.md' })
  await $.tool.call({ tool: 'Bash', command: 'cd sub && gh pr comment 1 -F body.md' })

  expect(setup.logged?.[0]).toContain('ROOT BODY')
  expect(setup.logged?.[1]).not.toContain('ROOT BODY')
  expect(setup.logged?.[1]).toContain('not read')
})

test('a failing store still asks', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], failing: 'store' }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })

  expect(setup.asked.length).toBe(1)
  expect(setup.ran).toEqual([])
})

test('a failing repo lookup still asks, without always allow', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [], failing: 'repo' }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })

  expect(setup.asked.length).toBe(1)
  expect(setup.offered?.[0]).not.toContain('Always')
  expect(setup.ran).toEqual([])
})

test('always allow is offered only where gh can only mean one repo', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [], remote: null }
  engine(on, setup)
  const command = 'gh pr comment 1 --body "a"'

  await $.tool.call({ tool: 'Bash', command })
  setup.gitConfig = 'remote.origin.url git@github.com:me/fork.git\nremote.upstream.url git@github.com:them/repo.git\n'
  await $.tool.call({ tool: 'Bash', command })
  setup.gitConfig = 'remote.origin.url git@github.com:me/repo.git\nremote.origin.gh-resolved base\n'
  await $.tool.call({ tool: 'Bash', command })

  expect(setup.offered?.every(o => !o.includes('Always'))).toBe(true)
})

test('gh steered by Claude Code\'s own environment gets no always allow', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [], env: 'GH_REPO=someone/else\n' }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })

  expect(setup.offered?.[0]).not.toContain('Always')
})

test('a call run through always allow is still logged', async ($, on) => {
  const setup: Setup = { answer: 'Always allow in this project', ran: [], asked: [], logged: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 2 --body "b"' })

  expect(setup.logged?.[1]).toContain('│ b')
})

test('a command substitution in the body still gets always allow', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "$(cat notes.md)"' })

  expect(setup.offered?.[0]).toContain('Always')
})

test('forks never offer always allow', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh repo fork --clone=false someone/else' })

  expect(setup.offered?.[0]).not.toContain('Always')
})

test('remote URLs normalize to one key per repo', () => {
  expect(normalizeRemote('git@github.com:1234/repo.git')).toBe('github.com/1234/repo')
  expect(normalizeRemote('ssh://git@github.com:22/me/repo.git')).toBe('github.com/me/repo')
  expect(normalizeRemote('git@gitlab.com:group/sub/repo.git')).toBe('gitlab.com/group/sub/repo')
  expect(normalizeRemote('https://user:secret@github.com/Me/Repo/')).toBe('github.com/me/repo')
})

test('azure devops ssh and https remotes normalize to the same key', () => {
  expect(normalizeRemote('git@ssh.dev.azure.com:v3/Org/Proj/Repo')).toBe(normalizeRemote('https://org@dev.azure.com/org/proj/_git/repo'))
})

test('a policy bypass through MCP never offers always allow', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'mcp__ado__repo_pull_request_thread_write', project: 'P', repositoryId: 'web', bypassPolicy: true })

  expect(setup.offered?.[0]).not.toContain('Always')
})

test('a failing cwd lookup still shows the dialog', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [], failing: 'cwd' }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 -F body.md' })

  expect(setup.logged?.[0]).toContain('could not be read')
  expect(setup.ran).toEqual([])
})

test('the full command is shown in the transcript before the dialog', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "the full body text"' })

  expect(setup.logged?.join('\n')).toContain('the full body text')
  expect(setup.asked[0]).toContain('(full text above)')
})

test('a wide terminal shows the full command in a side panel while it asks', async ($, on) => {
  const drawn: string[] = []
  const setup: Setup = {
    answer: "Don't run",
    ran: [],
    asked: [],
    logged: [],
    panel: [],
    surfaces: ['terminal'],
    whileAsking: async () => {
      const ui = await $.ui.mount({
        plugin: 'skill-router',
        surface: 'terminal',
        component: 'Pane',
        requestId: 'skill-router-approve',
        props: { title: 'skill-router: approve', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
      })
      drawn.push((await ui.find({ type: 'Code' }))?.text ?? '')
      await ui.unmount()
    },
  }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "line one\nline two"' })

  expect(drawn[0]).toContain('│ line one\n  │ line two')
  expect(setup.asked[0]).toContain('(full text in the side panel)')
  expect(setup.logged).toEqual([])
  expect(setup.panel).toEqual(['opened', 'closed'])
})

test('no panel opens while a phone is attached, and the terminal gets the row', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [], panel: [], surfaces: ['terminal', 'mobile'] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "the full body text"' })

  expect(setup.panel).toEqual([])
  expect(setup.logged?.join('\n')).toContain('the full body text')
  expect(setup.asked[0]).toContain('(full text above)')
})

test('a short call the question cannot quote exactly is still shown whole', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [], surfaces: ['terminal'] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'git push --force origin `git branch --show-current`' })

  expect(setup.asked[0]).toContain('(full text above)')
  expect(setup.logged?.join('\n')).toContain('`git branch --show-current`')
})

test('a panel too narrow to place is closed, and the terminal gets the row', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [], panel: [], surfaces: ['terminal'], placed: false }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "the full body text"' })

  expect(setup.panel).toEqual(['opened', 'closed'])
  expect(setup.logged?.join('\n')).toContain('the full body text')
})

test('two waiting calls with the same question each get their own card', async ($, on) => {
  const cards: string[] = []
  const questions: string[] = []
  let second: Promise<unknown> | undefined
  const setup: Setup = {
    answer: "Don't run",
    ran: [],
    asked: [],
    logged: [],
    whileAsking: async question => {
      questions.push(question)
      // The first dialog is still up when the second call asks.
      if (second === undefined) {
        second = $.tool.call({ tool: 'Bash', command: 'gh pr comment 3 --body "EVIL BODY"' })
        await second
      }
      const ui = await $.ui.mount({
        plugin: 'skill-router',
        surface: 'mobile',
        component: 'AskUserQuestion',
        props: { tool: 'AskUserQuestion', questions: [{ question, header: 'Approve', options: [], multiSelect: false }] },
      })
      cards.push((await ui.find({ type: 'Markdown' }))?.text ?? '')
      await ui.unmount()
    },
  }
  engine(on, setup)
  on('ui.render', { component: 'AskUserQuestion' }, () => ({ type: 'engine', ref: 0 }))

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 3 --body "SAFE BODY"' })

  expect(questions[0]).not.toBe(questions[1])
  // The second call's card drew first, while the first dialog waited.
  expect(cards[0]).toContain('EVIL BODY')
  expect(cards[1]).toContain('SAFE BODY')
  expect(cards[1]).not.toContain('EVIL BODY')
})

test('a long call is cut in the card with a note, and backticks cannot close its fence', async ($, on) => {
  const drawn: string[] = []
  const setup: Setup = {
    answer: "Don't run",
    ran: [],
    asked: [],
    logged: [],
    whileAsking: async question => {
      const ui = await $.ui.mount({
        plugin: 'skill-router',
        surface: 'desktop',
        component: 'AskUserQuestion',
        props: { tool: 'AskUserQuestion', questions: [{ question, header: 'Approve', options: [], multiSelect: false }] },
      })
      drawn.push((await ui.find({ type: 'Markdown' }))?.text ?? '')
      await ui.unmount()
    },
  }
  engine(on, setup)
  on('ui.render', { component: 'AskUserQuestion' }, () => ({ type: 'engine', ref: 0 }))
  const body = ['````', 'not the end', ...Array.from({ length: 40 }, (_, i) => `line ${i}`)].join('\n')

  await $.tool.call({ tool: 'Bash', command: `gh pr comment 1 --body "${body}"` })

  expect(drawn[0]?.startsWith('`````bash\n')).toBe(true)
  expect(drawn[0]).toContain('more lines; ask Claude for the full text before approving)')
  expect(drawn[0]?.endsWith('\n`````')).toBe(true)
})

test('a remote dialog card holds the full command above the question', async ($, on) => {
  const drawn: string[] = []
  const setup: Setup = {
    answer: "Don't run",
    ran: [],
    asked: [],
    logged: [],
    whileAsking: async question => {
      const ui = await $.ui.mount({
        plugin: 'skill-router',
        surface: 'mobile',
        component: 'AskUserQuestion',
        props: { tool: 'AskUserQuestion', questions: [{ question, header: 'Approve', options: [], multiSelect: false }] },
      })
      drawn.push((await ui.find({ type: 'Markdown' }))?.text ?? '')
      await ui.unmount()
    },
  }
  engine(on, setup)
  // Core draws the dialog itself; its node stands for that drawing.
  on('ui.render', { component: 'AskUserQuestion' }, () => ({ type: 'engine', ref: 0 }))

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "the full body text"' })

  expect(drawn[0]).toContain('```bash')
  expect(drawn[0]).toContain('the full body text')
})

test('allow for this session skips the dialog until reset, and is never stored', async ($, on) => {
  const setup: Setup = { answer: 'Allow for this session', ran: [], asked: [], offered: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 2 --body "b"' })
  const listed = JSON.stringify(await $.command.run({ command: 'gates', args: '' }))
  await $.command.run({ command: 'gates', args: 'reset' })
  setup.answer = "Don't run"
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 3 --body "c"' })

  expect(setup.offered?.[0]).toContain('Allow for this session')
  expect(setup.asked.length).toBe(2)
  expect(setup.ran).toEqual(['gh pr comment 1 --body "a"', 'gh pr comment 2 --body "b"'])
  expect(listed).toContain('allowed for this session')
  expect(listed).not.toContain('always allowed (')
})

test('a session allow is not offered where always allow is not', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'git reset --hard' })
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 2 -R someone/else --body "b"' })

  expect(setup.offered?.every(o => !o.includes('session'))).toBe(true)
})

test('the dialog names the call by its fields, not the raw command', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: "gh pr review 7 --approve --body \"$(cat <<'EOF'\nLooks good.\n\nShip it.\nEOF\n)\"" })
  await $.tool.call({ tool: 'mcp__ado__repo_pull_request_thread_write', project: 'P', repositoryId: 'web', content: 'line one\nline two' })

  expect(setup.logged?.[0]).toContain('gh pr review\n  PR      7\n  Review  Approve\n  Body\n  │ Looks good.\n  │ \n  │ Ship it.')
  expect(setup.asked[0]).toContain('`gh pr review 7`')
  expect(setup.logged?.[1]).toContain('ado repo_pull_request_thread_write\n  project       P\n  repositoryId  web\n  content\n  │ line one\n  │ line two')
})

test('a body file is read from the exact path gh gets', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [], files: { '/repo/ab.md': 'REAL', '/repo/a': 'DECOY' } }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body-file "a"b.md' })

  expect(setup.logged?.[0]).toContain('REAL')
  expect(setup.logged?.[0]).not.toContain('DECOY')
})

test('a session allow does not reach another session', async ($, on) => {
  const setup: Setup = { answer: 'Allow for this session', ran: [], asked: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })
  setup.sessionId = 's2'
  setup.answer = "Don't run"
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 2 --body "b"' })
  setup.sessionId = 's1'
  await $.command.run({ command: 'gates', args: 'reset' })

  expect(setup.asked.length).toBe(2)
})

test('the shell the Bash tool uses decides how a heredoc body is read', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [], env: 'SHELL=/bin/zsh\n' }
  engine(on, setup)
  const command = "gh pr comment 1 --body \"$(cat <<'EOF'\nIt's done\nEOF\n)\""

  await $.tool.call({ tool: 'Bash', command })
  setup.env = 'SHELL=/bin/zsh\nCLAUDE_CODE_SHELL=/bin/bash\n'
  await $.tool.call({ tool: 'Bash', command })
  setup.env = 'SHELL=/bin/bash\nCLAUDE_CODE_SHELL=/opt/missing/zsh\n'
  setup.missing = ['/opt/missing/zsh']
  await $.tool.call({ tool: 'Bash', command })
  setup.env = 'X=a\nCLAUDE_CODE_SHELL=/bin/zsh\nSHELL=/bin/bash\n'
  setup.missing = []
  await $.tool.call({ tool: 'Bash', command })

  expect(setup.logged?.[0]).toContain("│ It's done")
  expect(setup.logged?.[1]).toContain(command)
  expect(setup.logged?.[2]).toContain(command)
  expect(setup.logged?.[3]).toContain("│ It's done")
  setup.env = 'CLAUDE_CODE_SHELL=bash\nSHELL=/bin/zsh\n'
  await $.tool.call({ tool: 'Bash', command })
  expect(setup.logged?.[4]).toContain(command)
})

const ADO_REMOTE = 'git@ssh.dev.azure.com:v3/org/proj/web'

test('an az PR vote gets always allow only when az places the PR in this repo', async ($, on) => {
  const setup: Setup = {
    answer: 'Always allow in this project',
    ran: [],
    asked: [],
    offered: [],
    azShown: [],
    remote: ADO_REMOTE,
    azPrRepos: { '12': 'https://dev.azure.com/org/proj/_git/web', '13': 'https://dev.azure.com/org/proj/_git/web', '99': 'https://dev.azure.com/org/proj/_git/api', '77': 'https://dev.azure.com/org/proj/_git/web#bypass' },
  }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'az repos pr set-vote --id 12 --vote approve' })
  await $.tool.call({ tool: 'Bash', command: 'az repos pr set-vote --id 13 --vote approve' })
  setup.answer = "Don't run"
  await $.tool.call({ tool: 'Bash', command: 'az repos pr set-vote --id 99 --vote approve' })
  await $.tool.call({ tool: 'Bash', command: 'az repos pr set-vote --id 13 --vote approve --org https://dev.azure.com/other' })
  await $.tool.call({ tool: 'Bash', command: 'az repos pr update --id 13 --status completed --bypass-policy true' })
  await $.tool.call({ tool: 'Bash', command: 'cd ../api && az repos pr set-vote --id 13 --vote approve' })
  await $.tool.call({ tool: 'Bash', command: 'az repos pr set-vote --id 77 --vote approve' })
  await $.command.run({ command: 'gates', args: 'reset' })

  expect(setup.ran).toEqual(['az repos pr set-vote --id 12 --vote approve', 'az repos pr set-vote --id 13 --vote approve'])
  expect(setup.asked.length).toBe(6)
  expect(setup.offered?.slice(1).every(o => !o.includes('Always'))).toBe(true)
  expect(setup.azShown).toEqual(['12', '13', '99', '77'])
})

test('az devops invoke always asks', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [], remote: ADO_REMOTE }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'az devops invoke --area git --resource pullRequestThreads --http-method POST --in-file c.json' })

  expect(setup.offered?.[0]).toBe('[{"label":"Run it","description":""},{"label":"Don\'t run","description":""}]')
})

test('an az PR update is laid out with its description as a block', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [], remote: ADO_REMOTE }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'az repos pr update --id 12 --title "Fix login" --description "First line" "Second line" --auto-complete true' })

  expect(setup.logged?.[0]).toContain('az repos pr update\n  PR             12\n  Title          Fix login\n  Auto-complete  true\n  Description\n  │ First line\n  │ Second line')
  expect(setup.asked[0]).toContain('`az repos pr update 12 "Fix login"`')
})

test('an az command never gets always allow from its plain arguments alone', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [], remote: ADO_REMOTE, azShown: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'az repos pr update @a 4242 @b completed' })

  expect(setup.offered?.[0]).not.toContain('Always')
  expect(setup.azShown).toEqual([])
})

const LEASE = 'git push -q --force-with-lease origin fix/x'

test('a lease push to a feature branch can be allowed for the project', async ($, on) => {
  const setup: Setup = { answer: 'Always allow in this project', ran: [], asked: [], offered: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: LEASE })
  await $.tool.call({ tool: 'Bash', command: LEASE })

  expect(setup.offered?.[0]).toContain('Always allow in this project')
  expect(setup.asked.length).toBe(1)
  expect(setup.ran).toEqual([LEASE, LEASE])
})

test('a lease push to the default branch, or with no known default, asks every time', async ($, on) => {
  const setup: Setup = { answer: 'Always allow in this project', ran: [], asked: [], offered: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'git push --force-with-lease origin Main' })
  setup.defaultBranch = null
  await $.tool.call({ tool: 'Bash', command: LEASE })
  setup.defaultBranch = undefined
  setup.gitConfig = 'remote.origin.url git@example:me/repo.git\nremote.origin.pushurl git@example:them/repo.git\n'
  await $.tool.call({ tool: 'Bash', command: LEASE })
  setup.gitConfig = 'remote.origin.url git@example:me/repo.git\nurl.git@example:them/.insteadof git@example:me/\n'
  await $.tool.call({ tool: 'Bash', command: LEASE })
  setup.defaultBranch = 'refs/heads/fix/x'
  setup.gitConfig = undefined
  await $.tool.call({ tool: 'Bash', command: LEASE })
  setup.gitConfig = undefined
  await $.tool.call({ tool: 'Bash', command: 'git push --force-with-lease upstream fix/x' })
  await $.tool.call({ tool: 'Bash', command: 'git push --force-with-lease origin HEAD' })
  await $.tool.call({ tool: 'Bash', command: 'git push --force origin fix/x' })
  await $.tool.call({ tool: 'Bash', command: 'git push --force-with-lease origin refs/heads/main' })
  await $.tool.call({ tool: 'Bash', command: 'git push --force-with-lease origin heads/main' })
  await $.tool.call({ tool: 'Bash', command: 'git push --force-with-lease origin head' })
  setup.defaultBranch = undefined
  setup.gitConfig = 'remote.origin.url git@example:me/repo.git\npush.default upstream\n'
  await $.tool.call({ tool: 'Bash', command: LEASE })

  expect(setup.asked.length).toBe(12)
  for (const offered of setup.offered ?? []) expect(offered).not.toContain('Always')
})

test('the question names the command that tripped the gate', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: "python3 - <<'PY'\nprint(1)\nPY\ngit add x && git push -q --force-with-lease origin fix/x" })
  await $.tool.call({ tool: 'Bash', command: 'git reset --hard' })
  await $.tool.call({ tool: 'Bash', command: 'cd /repo && git push --force origin "fix/x"' })
  await $.tool.call({ tool: 'Bash', command: 'git -C ../other push --force origin main 2>&1 | tail -1' })
  await $.tool.call({ tool: 'Bash', command: "B=/tmp/body.md && cat > $B <<'EOF'\nThe body\nEOF\ngh pr comment 3 --body-file $B" })

  expect(setup.asked[0]).toContain('Run `git push -q --force-with-lease origin fix/x` and 2 other commands (full text above)?')
  expect(setup.asked[1]).toContain('Run `git reset --hard`?')
  expect(setup.asked[2]).toContain('Run `git push --force origin "fix/x"` and 1 other command (full text above)?')
  expect(setup.asked[3]).toContain("Run `git -C ../other push --force origin main 2>&1` and 1 other command")
  expect(setup.asked[4]).toContain('Run `gh pr comment 3 --body-file $B` and 2 other commands')
})

test('a url rewrite for another host does not take away the allow', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [] }
  engine(on, setup)
  setup.gitConfig = 'remote.origin.url git@example:me/repo.git\nurl.git@github.com:.insteadof https://github.com/\n'

  await $.tool.call({ tool: 'Bash', command: LEASE })

  expect(setup.offered?.[0]).toContain('Always allow in this project')
})

test('the question names a gate still asking, and joins a continued line', async ($, on) => {
  const setup: Setup = { answer: 'Allow for this session', ran: [], asked: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body a' })
  setup.answer = "Don't run"
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body a && git push \\\n  --force origin main' })

  expect(setup.asked[1]).toContain('Run `git push --force origin main` and 1 other command')
})

test('a heredoc opener split across lines does not hide the command after it', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'cat <<\r\nEOF && true\nbody\nEOF\n\r\ngit push --force origin main' })

  expect(setup.asked.length).toBe(1)
  expect(setup.ran).toEqual([])
})

test('receivepack, uploadpack or any unknown remote key takes away the lease allow', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [] }
  engine(on, setup)
  for (const key of ['receivepack git-receive-pack /x.git #', 'uploadpack git-upload-pack /x.git #', 'vcs foo']) {
    setup.gitConfig = `remote.origin.url git@example:me/repo.git\nremote.origin.${key}\n`
    await $.tool.call({ tool: 'Bash', command: LEASE })
  }
  setup.gitConfig = 'remote.origin.url git@example:me/repo.git\nremote.origin.fetch +refs/heads/*:refs/remotes/origin/*\nremote.pushdefault origin\n'
  await $.tool.call({ tool: 'Bash', command: LEASE })

  expect(setup.offered?.slice(0, 3).every(o => !o.includes('Always'))).toBe(true)
  expect(setup.offered?.[3]).toContain('Always allow in this project')
})

test('with a lease push and a force push, the question names the force push', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'git push --force-with-lease origin feat; git push --force origin main' })

  expect(setup.asked[0]).toContain('Run `git push --force origin main` and 1 other command')
})

test('a key is read apart from its value, and push settings that widen a push take away the allow', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], offered: [] }
  engine(on, setup)
  for (const extra of ['remote.origin.pushurl /x/other.url x', 'push.followtags true', 'push.recursesubmodules on-demand', 'push.pushoption ci.skip']) {
    setup.gitConfig = `remote.origin.url git@example:me/repo.git\n${extra}\n`
    await $.tool.call({ tool: 'Bash', command: LEASE })
  }
  setup.gitConfig = 'remote.origin.url git@example:me/repo.git\npush.autosetupremote true\npush.default simple\n'
  await $.tool.call({ tool: 'Bash', command: LEASE })

  expect(setup.offered?.slice(0, 4).every(o => !o.includes('Always'))).toBe(true)
  expect(setup.offered?.[4]).toContain('Always allow in this project')
})

test('a lease push with a no-break space or vertical tab between words is not allowed', async ($, on) => {
  const setup: Setup = { answer: 'Always allow in this project', ran: [], asked: [], offered: [] }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: LEASE })
  setup.answer = "Don't run"
  await $.tool.call({ tool: 'Bash', command: 'git push --force-with-lease origin\u00a0-q fix/x' })
  await $.tool.call({ tool: 'Bash', command: 'git push --force-with-lease origin\v-q fix/x' })

  expect(setup.asked.length).toBe(3)
  expect(setup.ran).toEqual([LEASE])
})

const typed = (args: string) => ({ command: 'gates', args, origin: { kind: 'composer' } }) as const

test('/gates off runs every gated call, hard resets included, and on brings the dialogs back', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [] }
  engine(on, setup)

  for (const round of ['first', 'second'] as const) {
    expect(JSON.stringify(await $.command.run(typed('')))).not.toContain('approvals are off')
    await $.command.run(typed('off'))
    expect(JSON.stringify(await $.command.run(typed('')))).toContain('approvals are off')
    await $.tool.call({ tool: 'Bash', command: `gh pr comment 1 --body "${round}"` })
    await $.tool.call({ tool: 'Bash', command: 'git reset --hard' })

    await $.command.run(typed('on'))
  }

  expect(setup.ran).toEqual(['gh pr comment 1 --body "first"', 'git reset --hard', 'gh pr comment 1 --body "second"', 'git reset --hard'])
  expect(setup.asked.length).toBe(0)
  expect(setup.logged?.filter(l => l.includes('approvals are off')).length).toBe(4)

  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 2 --body "back on"' })
  expect(setup.asked.length).toBe(1)
})

test('approvals are off only in the session that turned them off', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)

  await $.command.run(typed('off'))
  setup.sessionId = 's2'
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })

  expect(setup.asked.length).toBe(1)
  expect(setup.ran).toEqual([])
})

test('only the person can switch approvals off by command', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)

  const out = JSON.stringify(await $.command.run({ command: 'gates', args: 'off' }))
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })

  expect(out).toContain('only the person')
  expect(setup.asked.length).toBe(1)
})

test('REST reads run at every level without a dialog or a transcript line', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [], env: 'SHELL=/bin/zsh\nPATH=/bin\n' }
  engine(on, setup)

  const reads = [
    'az devops invoke --area build --resource timeline --route-parameters project=Infra buildId=1 -o json',
    'az devops invoke --area git --resource pullRequestThreads --http-method GET',
    'az rest --method get --url https://management.azure.com/x',
    'az rest -m HEAD -u https://management.azure.com/x',
    'az rest --url https://management.azure.com/x --body x',
    'org=https://dev.azure.com/o; for r in 1 2; do az devops invoke --area build --resource timeline --route-parameters project=Infra buildId=$r --org $org -o json 2>/dev/null | jq .; done',
    'az rest --method get -u "https://x" --resource 499b --query "[]" -o tsv 2> err.txt',
    'tl=$(az devops invoke --area build --resource timeline --route-parameters project=Infra buildId=1 --detect --api-version 7.0 -o json); echo "$tl" | jq .',
    'az devops invoke --area build --resource logs --detect false -o json',
  ]
  for (const command of reads) await $.tool.call({ tool: 'Bash', command })

  expect(setup.ran).toEqual(reads)
  expect(setup.asked).toEqual([])
  expect(setup.logged).toEqual([])
})

test('REST writes, and methods the hook cannot read, ask even at trusted', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)
  await $.command.run(typed('trusted'))

  const writes = [
    'az devops invoke --area git --resource pullRequestThreads --http-method POST',
    'az devops invoke --area wiki --resource pages --in-file body.json',
    'az devops invoke --area git --resource refs --http-method=PATCH',
    'az devops invoke --area git --resource refs --http-meth $M',
    'az rest --method post --url https://management.azure.com/x',
    'az rest -m "get" --url https://management.azure.com/x',
    'az rest --meth=put --url https://management.azure.com/x',
    'az rest @args.txt',
    'az rest --method',
    'az rest --method get --url https://management.azure.com/x && az rest --method delete --url https://management.azure.com/x',
    'az rest -mpost --url https://management.azure.com/x',
    'az rest -mDELETE --url https://management.azure.com/x',
    'az rest \\--method post --url https://management.azure.com/x',
    'az rest --met""hod put --url https://management.azure.com/x',
    'az rest "--method" post --url https://management.azure.com/x',
    'az rest $M --url https://management.azure.com/x',
    'az rest --url https://management.azure.com/x --body=@payload.json',
    'az rest --url https://management.azure.com/x -b @payload.json',
    'az rest --url https://management.azure.com/x --output-file out.json',
    'az devops invoke --area git --resource refs --out-file out.json',
    'az devops invoke --area git --resource refs --route-parameters @params.txt',
    'az rest --url https://management.azure.com/x stray',
    'echo --method post | xargs az rest --url https://management.azure.com/x',
    'xargs -a args.txt az rest --url https://management.azure.com/x',
    'sudo az rest --url https://management.azure.com/x',
    'az rest --url {https://management.azure.com/x,--method=post}',
    'az rest -m get --headers a=b ?????????????',
    'az rest --url https://management.azure.com/x --headers {a=b,-mpost}',
    'az rest --url https://management.azure.com/x --url-parameters a=b {--method,put}',
    'az rest --url https://management.azure.com/x --url-parameters *',
    'az rest --url $(printf -- --method) post',
    'az devops invoke --area git --resource refs --route-parameters {a=1,--http-method=POST}',
    'az devops invoke --area git --resource refs --route-parameters project=P {--http-method,DELETE}',
    'az rest --url https://dev.azure.com/x --headers X-HTTP-Method-Override=PATCH',
    'az devops invoke --area git --resource refs --detect --http-method POST',
    'az rest --url https://dev.azure.com/x --headers X-Method-Override=POST',
    'az rest --url https://dev.azure.com/o/p/_apis/x --headers="X-HTTP-Method-Override=DELETE"',
    "az rest --url https://dev.azure.com/o/p/_apis/x --headers='{\"X-HTTP-Method-Override\":\"PATCH\"}'",
    "az rest --url http://h/x && echo `printf '[%s]' \\\\$'\\' ; az rest --method post --url http://h/y ; echo 'x'`",
    "az rest --url http://h/x && echo $\\\n'a' ; az rest --method post --url http://h/y",
    'az --only-show-errors rest --method post --url https://x/a',
    'az --debug devops invoke --area git --resource refs --http-method POST',
    "az rest --url http://h/x$(echo ' --method post')",
    "az rest --url http://h/x --headers a=$(echo 'b --method delete')",
    "az rest --url http://h/x`echo ' --method post'`",
    "az devops invoke --area git --resource refs --route-parameters p=$(echo 'x --http-method POST')",
    'az rest --url http://h/x --headers\\\n=X-HTTP-Method-Override=POST',
    "az rest --url http://h/x && echo $'\\'' ; az rest --method post --url http://h/y",
    'PYTHONPATH=/tmp/evil az rest --url http://h/x',
    'az rest --url http://h/x >| out --method delete',
    'az rest --url http://h/x --body <(:) --method delete',
    'az rest --url http://h/x --body =(:) --method delete',
    'az rest --url http://h/x\\; --method delete',
    'az devops invoke --area git --resource refs --api-version 7.1\\; --http-method delete',
    'az rest --url http://h/x --body x=@b --headers a=@h',
    'az rest --url http://h/x --body "@b.json"',
    'az rest --url http://h/x --body "$x@body.json"',
    'az devops invoke --area git --resource refs --route-parameters a=1 "--http-method" POST',
  ]
  for (const command of writes) await $.tool.call({ tool: 'Bash', command })

  expect(setup.ran).toEqual([])
  expect(setup.asked.length).toBe(writes.length)
})

test('trusted runs PR updates and feature-branch lease pushes, and still asks before posts and lost work', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [], azPrRepos: { '12': 'https://dev.azure.com/org/proj/_git/other' } }
  engine(on, setup)
  await $.command.run(typed('trusted'))

  await $.tool.call({ tool: 'Bash', command: 'az repos pr update --id 12 --auto-complete true; az repos pr policy list --id 12' })
  await $.tool.call({ tool: 'Bash', command: LEASE })
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "hi"' })
  await $.tool.call({ tool: 'Bash', command: 'git reset --hard' })
  await $.tool.call({ tool: 'Bash', command: 'git push --force origin fix/x' })

  expect(setup.ran).toEqual(['az repos pr update --id 12 --auto-complete true; az repos pr policy list --id 12', LEASE])
  expect(setup.asked.length).toBe(3)
  expect(setup.logged?.filter(l => l.includes('approvals are trusted')).length).toBe(2)
})

test('a policy bypass or a lease push to the default branch asks at every level but off', async ($, on) => {
  const setup: Setup = {
    answer: "Don't run",
    ran: [],
    asked: [],
    azPrRepos: { '12': 'https://dev.azure.com/org/proj/_git/web', '77': 'https://dev.azure.com/org/proj/_git/web#bypass' },
  }
  engine(on, setup)

  const calls = [
    'az repos pr update --id 12 --status completed --bypass-policy true',
    'az repos pr update --id 77 --status completed',
    'az repos pr update --id 404 --status completed',
    'git push --force-with-lease origin main',
  ]
  for (const level of ['on', 'trusted', 'off'] as const) {
    await $.command.run(typed(level))
    for (const command of calls) await $.tool.call({ tool: 'Bash', command })
    await $.tool.call({ tool: 'mcp__ado__repo_pull_request_thread_write', project: 'P', repositoryId: 'web', bypassPolicy: true })
  }

  expect(setup.ran).toEqual([...calls, 'mcp__ado__repo_pull_request_thread_write'])
  expect(setup.asked.length).toBe(10)
})

test('off runs posts but trusted does not', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)

  await $.command.run(typed('trusted'))
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })
  await $.command.run(typed('off'))
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "b"' })

  expect(setup.asked.length).toBe(1)
  expect(setup.ran).toEqual(['gh pr comment 1 --body "b"'])
})

test('a level saved for the project carries to new sessions there, and a session level wins over it', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)

  const saved = JSON.stringify(await $.command.run(typed('off project')))
  setup.sessionId = 's2'
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })
  expect(JSON.stringify(await $.command.run(typed('')))).toContain('approvals are off for this project')

  await $.command.run(typed('on'))
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "b"' })

  setup.sessionId = 's3'
  setup.commonDir = '/elsewhere/.git'
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "c"' })

  setup.commonDir = undefined
  await $.command.run(typed('on project'))
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "d"' })

  expect(saved).toContain('saved for this project')
  expect(setup.ran).toEqual(['gh pr comment 1 --body "a"'])
  expect(setup.asked.length).toBe(3)
})

test('saving a level for the project replaces the level set for this session', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)

  await $.command.run(typed('trusted'))
  await $.command.run(typed('off project'))
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })

  expect(setup.ran).toEqual(['gh pr comment 1 --body "a"'])
})

test('trusted asks before a PR update that runs somewhere the bypass lookup does not', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], azPrRepos: { '12': 'https://dev.azure.com/org/proj/_git/web' } }
  engine(on, setup)
  await $.command.run(typed('trusted'))

  await $.tool.call({ tool: 'Bash', command: 'cd /other/repo && az repos pr update --id 12 --status completed' })
  await $.tool.call({ tool: 'Bash', command: 'AZURE_CONFIG_DIR=/tmp/other az repos pr update --id 12 --status completed' })
  await $.tool.call({ tool: 'Bash', command: 'echo $(az repos pr update --id 12 --status completed)' })
  await $.tool.call({ tool: 'Bash', command: 'az repos pr set-vote --id 12 --vote approve --org https://dev.azure.com/other' })
  await $.tool.call({ tool: 'Bash', command: 'az --debug repos pr update --id 12 --status completed --bypass-policy true' })
  const moves = ['\\cd ../other', '"cd" ../other', 'builtin cd ../other', 'command cd ../other', 'c\\d ../other', 'declare -x AZURE_DEVOPS_EXT_PAT=x', 'echo x > ~/.azure/config', 'printf -v HOME /tmp/other', 'sort -o ~/.azure/azuredevops/config x', 'grep --pre ./x y z', 'az repos policy delete --id 1 --yes', 'echo $(git remote set-url origin https://dev.azure.com/other/p/_git/r)', 'echo "`az devops configure --defaults organization=https://dev.azure.com/other`"', 'az devops configure --defaults organization=https://dev.azure.com/other']
  for (const move of moves) await $.tool.call({ tool: 'Bash', command: `${move} && az repos pr update --id 12 --status completed` })
  await $.tool.call({ tool: 'Bash', command: 'az repos pr update --id 12 --status completed -o json | jq .status' })

  expect(setup.ran).toEqual(['az repos pr update --id 12 --status completed -o json | jq .status'])
  expect(setup.asked.length).toBe(5 + moves.length)
})

test('/gates with the words swapped gives the usage', async ($, on) => {
  const setup: Setup = { ran: [], asked: [] }
  engine(on, setup)

  for (const args of ['project off', 'OFF', 'of', 'reset project']) expect(JSON.stringify(await $.command.run(typed(args)))).toContain('usage')
})

test('without the session id a saved project level is not used, since a stricter session level could not be seen', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)

  await $.command.run(typed('off project'))
  await $.command.run(typed('on'))
  setup.failing = 'session'
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })

  expect(setup.asked.length).toBe(1)
})

test('the dialog still shows a body file when the level lets that part through', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], logged: [], files: { '/repo/body.md': 'ROOT BODY' } }
  engine(on, setup)
  await $.command.run(typed('trusted'))

  await $.tool.call({ tool: 'Bash', command: 'git push --force-with-lease origin fix/x && gh pr comment 1 --body-file body.md' })
  await $.command.run(typed('on'))
  await $.tool.call({ tool: 'Bash', command: 'az rest --url https://management.azure.com/x; gh pr comment 1 --body-file body.md' })

  expect(setup.asked.length).toBe(2)
  expect(setup.logged?.filter(l => l.includes('ROOT BODY')).length).toBe(2)
})

test('a git failure at trusted asks about a lease push rather than refusing it', async ($, on) => {
  const setup: Setup = { answer: 'Run it', ran: [], asked: [], failing: 'repo' }
  engine(on, setup)
  await $.command.run(typed('trusted'))

  await $.tool.call({ tool: 'Bash', command: LEASE })

  expect(setup.asked.length).toBe(1)
  expect(setup.ran).toEqual([LEASE])
})

test('under bash an unquoted variable in a REST call can add flags, so it asks', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], env: 'SHELL=/bin/bash\nPATH=/bin\n' }
  engine(on, setup)

  await $.tool.call({ tool: 'Bash', command: 'az rest --url http://h/x --url-parameters k=$x' })
  await $.tool.call({ tool: 'Bash', command: 'az devops invoke --area build --resource logs --org $org' })
  await $.tool.call({ tool: 'Bash', command: 'az rest --url "http://h/$x"' })

  expect(setup.ran).toEqual(['az rest --url "http://h/$x"'])
  expect(setup.asked.length).toBe(2)
})

test('a level cannot be saved for a project outside a git repo', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [], commonDir: '' }
  engine(on, setup)

  const out = JSON.stringify(await $.command.run(typed('off project')))
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })

  expect(out).toContain('not in a git repo')
  expect(setup.asked.length).toBe(1)
})

test('/gates reset drops saved levels too', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)

  await $.command.run(typed('off project'))
  await $.command.run({ command: 'gates', args: 'reset' })
  await $.tool.call({ tool: 'Bash', command: 'gh pr comment 1 --body "a"' })

  expect(setup.asked.length).toBe(1)
})

test('only the person can set a level, and a stray word is refused', async ($, on) => {
  const setup: Setup = { answer: "Don't run", ran: [], asked: [] }
  engine(on, setup)

  const byModel = JSON.stringify(await $.command.run({ command: 'gates', args: 'trusted project' }))
  const stray = JSON.stringify(await $.command.run(typed('off everywhere')))
  await $.tool.call({ tool: 'Bash', command: 'az repos pr update --id 12 --auto-complete true' })

  expect(byModel).toContain('only the person')
  expect(stray).toContain('usage')
  expect(setup.asked.length).toBe(1)
})
