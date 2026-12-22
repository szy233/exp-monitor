import { expect, test } from 'claude-code/testing'

import type { Run } from '../types'
import { bytesText, estimate, eta, hubScript, parse, placeGpus, projectIds, readOptions, span, transferOf, windowSteps, projects } from './data'
import { foldersUp } from './register'
import { clusterRuns, gpuCount, parseSlurm, projectOfDir, slurmSeconds } from './slurm'

const PANE = {
  plugin: 'exp-monitor',
  component: 'Pane',
  requestId: 'exp-monitor',
  props: {
    title: '实验进度',
    isFocused: false,
    bodyColumns: 48,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const BAND = {
  plugin: 'exp-monitor',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 6,
    bodyColumns: 90,
    scroll: { offset: 0, bodyRows: 6 },
    view: {},
  },
} as const

const now = Math.floor(Date.now() / 1000)
const DIR = '/home/me/.exp_status'
const line = (value: object) => JSON.stringify(value)
const STDOUT = [
  '@@HOST local',
  `@@FILE ${DIR}/tta.plan.json`,
  '{',
  '  "kind": "plan", "project": "tta", "title": "TTA 崩塌机理", "updated": 1,',
  '  "stages": [{"id": "probe", "title": "入口探针"}, {"id": "gate", "title": "Gate 验证", "goal": "主结论在 C10-C 上成立"}, {"id": "full", "title": "全量"}]',
  '}',
  `@@FILE ${DIR}/tta--s1.json`,
  line({ id: 's1', project: 'tta', stage: 'probe', name: 'probe-a', status: 'done', started: now - 7200, finished: now - 300, metrics: { acc: 0.81 } }),
  `@@FILE ${DIR}/old.plan.json`,
  line({ kind: 'plan', project: 'old', title: '旧项目', status: 'done', updated: now - 30 * 86400, stages: [{ id: 'a', title: 'A', status: 'done' }] }),
  '@@SYS hub 64 32.5 257000 160000',
  '@@ME me',
  '@@NET 1000 2000 12001000 2500000 1000',
  '@@GPU',
  '0, GPU-a, NVIDIA A100 80GB PCIe, 100, 9022, 81920',
  '1, GPU-b, NVIDIA A100 80GB PCIe, 0, 4, 81920',
  '@@APPS',
  'GPU-a,9000,me,111,python notebook.py',
  'GPU-b,4,alice,222,python serve.py',
  '@@HOST gpu1',
  `@@FILE ${DIR}/tta--g1.json`,
  line({ id: 'g1', project: 'tta', stage: 'gate', name: 'lr3e-4', status: 'running', step: 500, total: 1000, started: now - 1000, updated: now - 10, metrics: { loss: 0.3412 } }),
  `@@FILE ${DIR}/tta--g2.json`,
  line({ id: 'g2', project: 'tta', stage: 'gate', name: 'lr1e-3', status: 'failed', note: 'OOM' }),
  `@@FILE ${DIR}/tta--z.json`,
  line({ id: 'z', project: 'tta', stage: 'gate', name: 'zombie', status: 'running', step: 10, total: 100, started: now - 30 * 3600, updated: now - 20 * 3600 }),
  '@@SYS box17 144 26 515000 448000',
  '@@HOST gpu1b',
  `@@FILE ${DIR}/tta--g1.json`,
  line({ id: 'g1', project: 'tta', stage: 'gate', name: 'lr3e-4', status: 'running', step: 500, total: 1000, started: now - 1000, updated: now - 10 }),
  '@@SYS box17 144 26 515000 448000',
  '@@HOST gpu2',
  'ssh: connect to host gpu2 port 22: Connection refused',
  '@@ERR',
  '@@HUB',
  '@@ROOT /home/me/research/tta',
  '{"project": "tta", "title": "TTA 崩塌机理"}',
  '@@SIG abc123',
  '11-21 GATE-A: receipt; P1 met on seeds 1-3',
  '@@END',
  '',
].join('\n')

const WORKERS = { workers: 'local,gpu1,gpu1b,gpu2', clusters: '' }

// The engine beneath the plugin, as each test needs it: a store in memory, the
// hub's answer, and whatever a test adds.
function world(on: any, extra: { stdin?: (text: string) => void; model?: string; opened?: string[]; stdout?: string; config?: object } = {}) {
  const stored = new Map<string, unknown>()
  // Two fetches ago, 40 minutes back, the running run stood at step 300.
  stored.set('history', { 'gpu1|tta|g1': [[now - 2410, 300]] })
  on('command.register', () => ({ value: { command: 'exp' } }))
  on('ui.open', (_: unknown, e: { id: string }) => {
    extra.opened?.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  // A refused period never runs: timers stay quiet, as in a session's first half hour.
  on('clock.every', () => ({ deny: 'no timers in tests' }))
  on('store.get', (_: unknown, e: { key: string }) => ({ value: stored.get(e.key) }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => {
    stored.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_: unknown, e: { key: string }) => {
    stored.delete(e.key)
    return { value: undefined }
  })
  on('fs.read', () => ({ value: line(extra.config ?? { project: 'tta', title: 'TTA 崩塌机理', workers: ['local', 'gpu1', 'gpu1b', 'gpu2'] }) }))
  on('process.run', (_: unknown, e: { init?: { stdin?: string } }) => {
    const stdin = e.init?.stdin ?? ''
    extra.stdin?.(stdin)
    const isFetch = stdin.includes('@@HUB')
    return { value: { exitCode: 0, stdout: isFetch ? extra.stdout ?? STDOUT : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('model.complete', () => ({
    value: extra.model
      ? { isAnswered: true, text: extra.model, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }
      : { isAnswered: false, reason: 'empty-reply', usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
  }))
  return stored
}

const status = (text: string) => ({
  command: 'exp-status',
  args: text,
  origin: { kind: 'composer' as const },
  presentation: { isFullscreen: true, columns: 80 },
})

test('the open project shows its stages, its running run with a trend estimate, and folds the rest', { options: WORKERS }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/home/me/research/tta', surface: 'desktop', isInteractive: true })
  await $.command.run(status(''))

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /TTA 崩塌机理/ }))?.text).toContain('TTA 崩塌机理')
    // One line per run: name, place, bar, %, time. 200 steps in 40 minutes
    // leaves 500 steps: about an hour and a half.
    expect((await ui.find({ type: 'Text', text: /^~1\.5h$/ }))?.text).toBe('~1.5h')
    expect((await ui.find({ type: 'Text', text: /^50%$/ }))?.text).toBe('50%')
    if (surface !== 'terminal') {
      // At this width the bar sits in its own column and fills it: no width of its own.
      const bar = (await ui.findAll({ type: 'Svg' })).find(svg => svg.props.alt === '50%')
      expect([bar?.props.width, bar?.props.height]).toEqual([undefined, 5])
    }
    // The run read through two aliases of one machine is drawn once.
    expect((await ui.findAll({ type: 'Text', text: /^lr3e-4$/ })).length).toBe(1)
    // A run silent for 20 hours is lost, not running.
    expect(await ui.find({ type: 'Text', text: /^zombie/ })).toBeUndefined()
    if (surface !== 'terminal') {
      const alts = (await ui.findAll({ type: 'Svg' })).map(svg => svg.props.alt)
      expect(alts).toContain('✔入口探针 ●Gate 验证 ○全量')
    }
    // At the pane's usual width the counts read as words: across projects on top,
    // the project's ended runs under it.
    expect((await ui.find({ type: 'Text', text: /今日完成/ }))?.text).toBe('1 运行 · 1 今日完成 · 1 失败 · 1 失联')
    expect((await ui.find({ type: 'Text', text: /^1 完成/ }))?.text).toBe('1 完成 · 1 失败 · 1 失联')
    // The finished project waits folded under the idle group.
    expect((await ui.find({ type: 'Text', text: /闲置/ }))?.text).toContain('闲置 1')
    expect((await ui.find({ type: 'Text', text: /连不上/ }))?.text).toContain('1 台机器连不上')
    await ui.press({ key: 'detail-tta' })
    expect((await ui.find({ type: 'Text', text: /^lr1e-3/ }))?.text).toContain('OOM')
    expect((await ui.find({ type: 'Text', text: /^zombie/ }))?.text).toContain('失联 ~')
    await ui.press({ key: 'detail-tta' })
    await ui.unmount()
  }
})

test('the server tab shows each machine once with its GPUs', { options: WORKERS }, async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/home/me/research/tta', surface: 'desktop', isInteractive: true })
  await $.command.run(status(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-srv' })
  // box17, reached as gpu1 and gpu1b, is one machine, named by its shortest name.
  expect((await ui.findAll({ type: 'Text', text: /^● gpu1/ })).map(one => one.text)).toEqual(['● gpu1'])
  // Colors say whose: the person's own process no run accounts for, and alice's.
  const alts = (await ui.findAll({ type: 'Svg' })).map(svg => svg.props.alt)
  expect(alts).toContain('0 100% 9G/80G 自己的其他进程；1 0% 0G/80G alice')
  expect((await ui.find({ type: 'Text', text: /■/ }))?.text).toBe('■\u00a0自己的其他进程  ■\u00a0alice')
  // The network under the meters, down and up apart: 12 MB in and 2.5 MB out over the second.
  expect(alts).toContain('↓ 12M/s ↑ 2.5M/s')
  expect((await ui.find({ type: 'Text', text: /gpu2 连不上/ }))?.text).toContain('Connection refused')
  await ui.press({ key: 'tab-exp' })
  await ui.unmount()
})

test('clearing moves the ended files into the archive, after a second press', { options: WORKERS }, async ($, on) => {
  const scripts: string[] = []
  const stored = world(on, { stdin: text => scripts.push(text) })
  await $.session.start({ cwd: '/home/me/research/tta', surface: 'desktop', isInteractive: true })
  await $.command.run(status(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'manage-tta' })
  await ui.press({ key: 'clear-tta' })
  expect(scripts.some(text => text.includes('EXP_MOVE'))).toBe(false)
  expect((await ui.find({ type: 'Button', key: 'clear-tta' }))?.props.label).toBe('确认清理 3 个')
  await ui.press({ key: 'clear-tta' })
  const moved = scripts.filter(text => text.includes('EXP_MOVE')).join('\n')
  expect(moved).toContain(`mv -f -- ${DIR}/tta--s1.json`)
  expect(moved).toContain('ssh -o BatchMode=yes -o ConnectTimeout=6 gpu1 sh -s')
  expect(moved).toContain('/archive/$(date +%Y%m%d)')
  expect(Object.keys(stored.get('dismissed') as object)).toContain(`gpu1|${DIR}/tta--g2.json`)
  // The next fetch reads the same files back from a writer and keeps them hidden.
  await $.command.run(status(''))
  const alts = (await ui.findAll({ type: 'Svg' })).map(svg => svg.props.alt)
  expect(alts.some(alt => String(alt).includes('完成'))).toBe(false)
  await ui.unmount()
})

test('a project summary comes from its latest records, once per change', { options: WORKERS }, async ($, on) => {
  const stored = world(on, { model: '好的：{"now": "GATE-A 收尾", "next": "开 FULL-1", "short": {"probe": "探针"}}' })
  await $.session.start({ cwd: '/home/me/research/tta', surface: 'desktop', isInteractive: true })
  await $.command.run(status(''))
  await $.command.run(status(''))
  // Keyed by the records and the runs that run now: either changing asks again.
  expect((stored.get('digest:tta') as { sig: string }).sig).toBe('v2|abc123#g1')
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // One line under the title says what runs now; the next step stays out of the way.
  expect((await ui.find({ type: 'Text', text: /GATE-A/ }))?.text).toBe('GATE-A 收尾')
  expect(await ui.find({ type: 'Text', text: /下一步/ })).toBeUndefined()
  const alts = (await ui.findAll({ type: 'Svg' })).map(svg => svg.props.alt)
  expect(alts.some(alt => String(alt).includes('✔入口探针'))).toBe(true)
  await ui.unmount()
})

test('in an initialized project the band shows its progress and a button that opens the pane', { options: WORKERS }, async ($, on) => {
  const opened: string[] = []
  world(on, { opened })
  on('prompt.submit', () => {
    throw new Error('an initialized project is not initialized again')
  })
  await $.session.start({ cwd: '/home/me/research/tta', surface: 'desktop', isInteractive: false })
  await $.command.run(status(''))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /TTA 崩塌机理/ }))?.text).toContain('Gate 验证')
  expect((await ui.find({ type: 'Text', text: /运行中/ }))?.text).toContain('1 运行中 · 剩 ~1.5h')
  opened.length = 0
  await ui.press({ key: 'exp-open' })
  expect(opened).toEqual(['exp-monitor'])
  await ui.unmount()
})

const run = (over: Partial<Run>): Run => ({
  id: 'r', project: 'p', stage: 's', name: 'r', host: 'h', where: 'h', status: 'running', total: 10000, ...over,
})

test('estimates: the trend wins, a mid-training registration has none, a restart starts over', () => {
  const t = 1_000_000
  // Registered mid-training: started and updated the same moment, already at 36000.
  const late = run({ step: 36000, total: 50000, started: t, updated: t })
  expect(estimate([late], {}, t).runs[0]!.estRate).toBeUndefined()
  // Half an hour later at 37800: one step a second from the trend.
  const seen = estimate([late], {}, t).history
  const later = estimate([{ ...late, step: 37800, updated: t + 1800 }], seen, t + 1800).runs[0]!
  expect(later.estFrom).toBe('trend')
  expect(later.estRate).toBe(1)
  expect(eta(later, t + 1800)).toBe(12200)
  // The job's own rate stands in until there is a trend.
  expect(estimate([run({ step: 10, rate: 2, started: t, updated: t })], {}, t).runs[0]!.estFrom).toBe('job')
  // A step that went back is a restart: the old points are dropped.
  const back = estimate([run({ step: 100, updated: t + 3600 })], { 'h|p|r': [[t, 5000]] }, t + 3600)
  expect(back.history['h|p|r']).toEqual([[t + 3600, 100]])
})

test('nineteen stages fold to the finished count, the current one and what follows', () => {
  const opts = readOptions({})
  const stages = Array.from({ length: 19 }, (_, i) => ({ id: `s${i}`, title: `阶段${i}`, status: i < 11 ? ('done' as const) : undefined }))
  const snap = {
    runs: [],
    plans: [{ project: 'd', title: 'D', stages, current: 's11', updated: 1, where: 'local' }],
    hosts: [],
    digests: {},
    fetchedAt: 1,
    isFetching: false,
  }
  const steps = windowSteps(projects(snap, opts)[0]!, 6)
  expect(steps.map(step => step.title)).toEqual(['已完成 11', '阶段11', '阶段12', '阶段13', '阶段14', '还有 4'])
  expect(steps[0]!.group).toBe(11)
})

test('the hub output parses machines, GPUs and project records', () => {
  const parsed = parse(STDOUT)
  expect(parsed.hosts.map(host => host.hostname)).toEqual(['hub', 'box17', 'box17', undefined])
  expect(parsed.hosts[0]!.gpus![0]).toEqual({
    index: 0,
    uuid: 'GPU-a',
    pids: [111],
    cmds: ['python notebook.py'],
    mems: [9000],
    owners: ['me'],
    name: 'A100 80GB PCIe',
    util: 100,
    memUsed: 9022,
    memTotal: 81920,
    users: ['me'],
  })
  expect([parsed.hosts[0]!.me, parsed.hosts[0]!.net]).toEqual(['me', { rx: 12000000, tx: 2498000, speed: 1000 }])
  expect(parsed.notes).toEqual([{ project: 'tta', root: '/home/me/research/tta', sig: 'abc123', text: '11-21 GATE-A: receipt; P1 met on seeds 1-3' }])
  expect(parsed.runs.find(one => one.id === 's1')!.file).toBe(`${DIR}/tta--s1.json`)
})

test('a project opened for the first time asks cc to initialize it, once', { options: { autoInit: true } }, async ($, on) => {
  const prompts: string[] = []
  const stored = new Map<string, unknown>()
  on('command.register', () => ({ value: { command: 'exp' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.read', () => {
    throw new Error('ENOENT')
  })
  on('store.get', (_, e) => ({ value: stored.get(e.key) }))
  on('store.set', (_, e) => {
    stored.set(e.key, e.value)
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('clock.every', () => ({ value: undefined }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))
  on('fs.list', () => ({
    value: [
      { name: 'README.md', kind: 'file', size: 10, mtimeMs: 0, isLink: false },
      { name: 'train.py', kind: 'file', size: 10, mtimeMs: 0, isLink: false },
    ],
  }))

  await $.session.start({ cwd: '/home/me/newproj', surface: null, isInteractive: false })
  expect(prompts.length).toBe(0)
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  expect(prompts.length).toBe(1)
  expect(prompts[0]).toContain('exp-monitor 初始化')
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:2' })
  expect(prompts.length).toBe(1)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /初始化中/ }))?.text).toBe('初始化中…')
  await ui.unmount()
})

test('a folder holding nothing a project holds is not initialized unasked', async ($, on) => {
  const prompts: string[] = []
  on('command.register', () => ({ value: { command: 'exp' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.read', () => {
    throw new Error('ENOENT')
  })
  on('fs.list', () => ({ value: [{ name: 'notes.txt', kind: 'file', size: 3, mtimeMs: 0, isLink: false }] }))
  on('store.get', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('clock.every', () => ({ value: undefined }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))

  await $.session.start({ cwd: '/Users/me/scratch/empty', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  expect(prompts.length).toBe(0)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /未初始化/ }))?.text).toBe('本项目未初始化实验监控')
  await ui.unmount()
})

test('durations are told in half hours', () => {
  expect(span(0)).toBe('<30min')
  expect(span(29 * 60)).toBe('<30min')
  expect(span(40 * 60)).toBe('~1h')
  expect(span(80 * 60)).toBe('~1.5h')
  expect(span(5 * 3600 + 10 * 60)).toBe('~5h')
  expect(span(26 * 3600)).toBe('~1d')
  expect(span(40 * 3600)).toBe('~1.5d')
})

test('with auto initialization off a new project only offers the button', { options: { autoInit: false } }, async ($, on) => {
  const prompts: string[] = []
  on('command.register', () => ({ value: { command: 'exp' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.read', () => {
    throw new Error('ENOENT')
  })
  on('fs.list', () => ({ value: [{ name: '.git', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }))
  on('store.get', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  on('clock.every', () => ({ value: undefined }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))

  await $.session.start({ cwd: '/home/me/research/proj', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  expect(prompts.length).toBe(0)

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Button', key: 'exp-init' }))?.props.label).toBe('初始化')
  await ui.unmount()
})

// A Slurm login node's answer, spliced in before the hub's own records.
const CLUSTER = [
  '@@CLUSTER gpuc',
  '@@FILE /home/u/.exp_status/tta--c1.json',
  line({ id: 'c1', project: 'tta', stage: 'gate', name: 'c1', status: 'running', step: 100, total: 1000, started: now - 3000, updated: now - 60, slurmJob: '501', host: 'gpu1' }),
  '@@CNAME public_gpu',
  '@@NODES',
  'gpu1   gpu   mix    gpu:a800:8   gpu:a800:3(IDX:0-2)   24/40/0/64   1000   983040',
  'gpu1   other   mix    gpu:a800:8   gpu:a800:3(IDX:0-2)   24/40/0/64   1000   983040',
  'gpu2   gpu   idle   gpu:a800:8   gpu:a800:0(IDX:N/A)   0/64/0/64    0      983040',
  '@@PARTS',
  'gpu*|up|7-00:00:00|1/1/0/2',
  '@@QUEUE 5 2',
  '@@MINE',
  '501|c1|RUNNING|50:00|2-00:00:00|gpu1|None|gres:gpu:a800:1|gpu|2026-11-24T10:00:00|/home/u/research/tta',
  '502|ev_x|RUNNING|1:00:00|1-00:00:00|gpu1|None|gres:gpu:a800:2|gpu|2026-11-24T09:00:00|/home/u/old_tta_runs/x',
  '503|ev_y|PENDING|0:00|1-00:00:00||Priority|gres:gpu:a800:1|gpu|2026-11-25T03:00:00|/home/u/old_tta_runs/y',
  '@@RECENT',
  '499|ev_x|FAILED|00:01:36|2-00:00:00|gpu2|gpu|2026-11-24T08:00:00|2026-11-24T08:01:36|/home/u|1:0|billing=8,gres/gpu=1',
  '500|bash|COMPLETED|00:00:42|00:05:00|gpu2|gpu|2026-11-24T07:00:00|2026-11-24T07:00:42|/home/u|0:0|billing=4,gres/gpu=1',
  '@@SHARE 0.0083',
  '@@JOBGPU',
  '501, 97, 10395, 81920',
  '502, 0, 14277, 81920',
  '502, 3, 100, 81920',
  '@@JOBIDX',
  '501 3',
  '502 0-1',
].join('\n')
const WITH_CLUSTER = STDOUT.replace('@@HUB', `${CLUSTER}\n@@HUB`)
const CLUSTERS = { workers: 'local,gpu1,gpu1b,gpu2', clusters: 'gpuc' }

test('slurm durations, GPU counts and job folders read right', () => {
  expect(slurmSeconds('2-00:00:00')).toBe(172800)
  expect(slurmSeconds('12:04:17')).toBe(43457)
  expect(slurmSeconds('23:03')).toBe(1383)
  expect(slurmSeconds('UNLIMITED')).toBeUndefined()
  expect(gpuCount('gpu:a800:7(IDX:0,2-7)'.replace(/\(.*$/, ''))).toBe(7)
  expect(gpuCount('gres:gpu:a800:1')).toBe(1)
  expect(gpuCount('billing=8,cpu=8,gres/gpu=2,mem=48G')).toBe(2)
  const keys = [
    { project: 'memo', names: ['memo'] },
    { project: 'rewind', names: ['rewind', 'memorewind'] },
    { project: 'clockwork', names: ['clockwork'] },
  ]
  // The deepest folder that names a project wins.
  expect(projectOfDir('/home/u/my_memo/rewind_runs/probe', keys)).toBe('rewind')
  expect(projectOfDir('/home/u/research/clock-work', keys)).toBe('clockwork')
  expect(projectOfDir('/home/u', keys)).toBeUndefined()
})

test('cluster jobs join their projects: reported, found by folder, by name, or left unsorted', () => {
  const parsed = parse(WITH_CLUSTER)
  const host = parsed.hosts.find(one => one.host === 'gpuc')!
  expect(host.cluster!.name).toBe('public_gpu')
  expect(host.cluster!.nodes.map(node => `${node.name}:${node.gpusUsed}/${node.gpus}`)).toEqual(['gpu1:3/8', 'gpu2:0/8'])
  expect(host.cluster!.partitions[0]).toEqual({ name: 'gpu', isUp: true, limit: 604800, allocated: 1, idle: 1, other: 0, total: 2 })
  expect([host.cluster!.running, host.cluster!.pending, host.cluster!.fairShare]).toEqual([5, 2, 0.0083])
  const joined = clusterRuns(parsed.runs, parsed.plans, [{ where: 'gpuc', cluster: host.cluster! }], parsed.notes, now)
  const of = (name: string) => joined.runs.filter(run => run.where === 'gpuc' && run.name === name)
  // The job that reports is one run, with the scheduler's facts on it.
  expect(of('c1').length).toBe(1)
  expect(of('c1')[0]!.slurm!.limit).toBe(172800)
  expect(of('c1')[0]!.step).toBe(100)
  // tta_runs names the project tta; the failed ev_x from home follows its namesake.
  expect(of('ev_x').map(run => `${run.project}:${run.status}`)).toEqual(['tta:running', 'tta:failed'])
  expect(of('ev_y')[0]!.status).toBe('queued')
  expect(of('ev_y')[0]!.slurm!.reason).toBe('Priority')
  expect(of('bash')[0]!.project).toBe('cluster:gpuc')
  // Each running job's GPUs, as the job itself sees them.
  expect(host.cluster!.mine.find(job => job.id === '502')!.usage).toEqual([
    { util: 0, memUsed: 14277, memTotal: 81920 },
    { util: 3, memUsed: 100, memTotal: 81920 },
  ])
  expect(joined.plans.find(plan => plan.project === 'cluster:gpuc')!.title).toBe('public_gpu · 未归类作业')
})

test('a cluster is drawn like a machine: its jobs as runs, its GPUs with their load and time left', { options: CLUSTERS }, async ($, on) => {
  world(on, { stdout: WITH_CLUSTER })
  await $.session.start({ cwd: '/home/me/research/tta', surface: 'desktop', isInteractive: true })
  await $.command.run(status(''))
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    // In the project, a cluster job reads as a run on a machine: its node, its progress.
    // c1 and ev_x on the cluster's node gpu1, by the GPUs Slurm gave them;
    // lr3e-4 on the worker of that name, whose GPU it does not say.
    expect((await ui.find({ type: 'Text', text: /^gpu1:3$/ }))?.text).toBe('gpu1:3')
    expect((await ui.find({ type: 'Text', text: /^gpu1:0,1$/ }))?.text).toBe('gpu1:0,1')
    expect((await ui.findAll({ type: 'Text', text: /^gpu1$/ })).length).toBe(1)
    expect((await ui.find({ type: 'Text', text: /^ev_x$/ }))?.text).toBe('ev_x')
    expect(await ui.find({ type: 'Text', text: /时限/ })).toBeUndefined()
    await ui.press({ key: 'detail-tta' })
    expect((await ui.find({ type: 'Text', text: /Priority/ }))?.text).toContain('排队 · Priority · 预计 11-25 03:00')
    expect((await ui.find({ type: 'Text', text: /FAILED/ }))?.text).toContain('FAILED · exit 1:0')
    await ui.press({ key: 'detail-tta' })
    await ui.press({ key: 'tab-srv' })
    expect((await ui.find({ type: 'Text', text: /^● gpuc/ }))?.text).toBe('● gpuc Slurm')
    expect((await ui.find({ type: 'Text', text: /已分配/ }))?.text).toBe('GPU 3/16 已分配 · 你 3 · 空闲 13 · 排队 2（你 1 · Priority）')
    if (surface === 'desktop') {
      const alts = (await ui.findAll({ type: 'Svg' })).map(svg => svg.props.alt)
      // Each job's GPUs in its project's color: no names, only the time left.
      expect(alts).toContain('gpu1:3 97% 10G/80G TTA 剩 ~2d；gpu1:0 0% 14G/80G TTA 剩 ~23h · 空转；gpu1:1 3% 0G/80G TTA 剩 ~23h · 空转')
      // The title line's meters: CPU and memory allocated across the cluster.
      expect(alts).toContain('CPU 19% MEM 0%')
    } else {
      expect((await ui.find({ type: 'Text', text: /剩 ~2d/ }))?.text).toContain('97%')
      expect((await ui.findAll({ type: 'Text', text: /^CPU/ })).map(one => one.text)).toContain('CPU 19%  MEM 0%')
    }
    await ui.press({ key: 'tab-exp' })
    await ui.unmount()
  }
})

test('a sidecar file on another machine that names the job id is the same run, not a second one', () => {
  const sidecar = [
    '@@HOST local',
    '@@FILE /home/me/.exp_status/tta--x-sidecar.json',
    line({ id: 'x-sidecar', project: 'tta', stage: 'gate', name: 'x via sidecar', status: 'running', step: 40, total: 100, started: now - 3600, updated: now - 60, slurmJob: '502' }),
  ].join('\n')
  const parsed = parse(WITH_CLUSTER.replace('@@HUB', `${sidecar}\n@@HUB`))
  const host = parsed.hosts.find(one => one.host === 'gpuc')!
  const joined = clusterRuns(parsed.runs, parsed.plans, [{ where: 'gpuc', cluster: host.cluster! }], parsed.notes, now)
  const job502 = joined.runs.filter(run => run.slurm?.id === '502')
  expect(job502.length).toBe(1)
  expect(job502[0]!.name).toBe('x via sidecar')
  expect(job502[0]!.step).toBe(40)
  expect(job502[0]!.slurm!.node).toBe('gpu1')
  // The job's own file wins over a sidecar's: c1 (501) stays the cluster's copy.
  const twice = parse(
    WITH_CLUSTER.replace('@@HUB', `@@HOST local\n@@FILE /h/tta--c1-side.json\n${line({ id: 'c1-side', project: 'tta', stage: 'gate', status: 'running', slurmJob: '501' })}\n@@HUB`),
  )
  const both = clusterRuns(twice.runs, twice.plans, [{ where: 'gpuc', cluster: twice.hosts.find(one => one.host === 'gpuc')!.cluster! }], twice.notes, now)
  expect(both.runs.filter(run => run.slurm?.id === '501').map(run => `${run.where}:${run.id}`)).toEqual(['gpuc:c1'])
})

test('every session reads every project machine: one a project names is fetched at once', { options: { workers: 'local', clusters: '' } }, async ($, on) => {
  const scripts: string[] = []
  const named = STDOUT.replace('{"project": "tta", "title": "TTA 崩塌机理"}', '{"project": "tta", "title": "TTA 崩塌机理", "workers": ["local", "gpu9"], "clusters": ["gpuc"]}')
  const stored = world(on, { stdin: text => scripts.push(text), stdout: named })
  await $.session.start({ cwd: '/home/me/research/tta', surface: 'desktop', isInteractive: true })
  await $.command.run(status(''))
  const fetches = scripts.filter(text => text.includes('@@HUB'))
  expect(fetches.length).toBe(2)
  expect(fetches[0]).not.toContain('gpu9')
  expect(fetches[1]).toContain('for h in local gpu9;')
  expect(fetches[1]).toContain('for h in gpuc;')
  expect(stored.get('fleet')).toEqual({ workers: ['gpu9', 'local'], clusters: ['gpuc'] })
})

test('a new session draws the last fetch at once and leads with its own project', { options: WORKERS }, async ($, on) => {
  const fetched: string[] = []
  const stored = world(on, { stdin: text => fetched.push(text) })
  // Another session fetched a minute ago: its snapshot is shared.
  stored.set('snapshot-v11', {
    runs: [{ id: 'o1', project: 'other', stage: 'a', name: 'other-run', host: 'h', where: 'h', status: 'running', step: 1, total: 9, updated: now - 60 }],
    plans: [
      { project: 'tta', title: 'TTA 崩塌机理', stages: [{ id: 'probe', title: '入口探针', status: 'done' }], status: 'done', updated: 1, where: 'local' },
      { project: 'other', title: '别的项目', stages: [{ id: 'a', title: 'A' }], updated: now, where: 'local' },
    ],
    hosts: [],
    digests: {},
    fetchedAt: now - 60,
    isFetching: false,
  })
  on('session.attach', (_: unknown, e: { clientId: string }) => ({ clientId: e.clientId }))
  await $.session.start({ cwd: '/home/me/research/tta', surface: null, isInteractive: false })
  expect(['after start', fetched.filter(text => text.includes('@@HUB')).length]).toEqual(['after start', 0])
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  expect(['after attach', fetched.filter(text => text.includes('@@HUB')).length]).toEqual(['after attach', 0])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // tta is finished, yet as this session's project it leads, open, above the busier one.
  const texts = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  const at = (word: string) => texts.findIndex(text => text?.includes(word))
  expect(at('TTA 崩塌机理')).toBeGreaterThan(-1)
  expect(at('TTA 崩塌机理')).toBeLessThan(at('别的项目'))
  expect(await ui.find({ type: 'Button', key: 'close-tta' })).toBeTruthy()
  await ui.unmount()
})

test('a run is placed on its GPUs: by its pid in nvidia-smi, or by the GPUs it names', { options: { workers: 'local,gpu7', clusters: '' } }, async ($, on) => {
  const stdout = [
    '@@HOST local',
    `@@FILE ${DIR}/tta.plan.json`,
    line({ kind: 'plan', project: 'tta', title: 'TTA', updated: 1, stages: [{ id: 'gate', title: 'Gate' }] }),
    // Found by its process: pid 4242 runs on GPU 1.
    `@@FILE ${DIR}/tta--a.json`,
    line({ id: 'a', project: 'tta', stage: 'gate', name: 'by-pid', status: 'running', step: 1, total: 9, updated: now, pid: 4242 }),
    // Registered from outside for another machine, naming its GPUs.
    `@@FILE ${DIR}/tta--b.json`,
    line({ id: 'b', project: 'tta', stage: 'gate', name: 'by-flag', status: 'running', step: 1, total: 9, updated: now, host: 'gpu7', gpu: '0,1' }),
    '@@SYS hub 64 1 1000 900',
    '@@ME alice',
    '@@GPU',
    '0, GPU-a, NVIDIA A100, 90, 9000, 81920',
    '1, GPU-b, NVIDIA A100, 95, 9000, 81920',
    '@@APPS',
    'GPU-b,9000,alice,4242',
    '@@HOST gpu7',
    '@@SYS box7 64 1 1000 900',
    '@@GPU',
    '0, GPU-c, NVIDIA A800, 99, 9000, 81920',
    '1, GPU-d, NVIDIA A800, 99, 9000, 81920',
    '@@HUB',
    '',
  ].join('\n')
  world(on, { stdout })
  await $.session.start({ cwd: '/home/me/research/tta', surface: 'desktop', isInteractive: true })
  await $.command.run(status(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^hub:1$/ }))?.text).toBe('hub:1')
  expect((await ui.find({ type: 'Text', text: /^gpu7:0,1$/ }))?.text).toBe('gpu7:0,1')
  await ui.press({ key: 'tab-srv' })
  // On the resources tab each GPU is in the color of the project whose run holds it.
  const alts = (await ui.findAll({ type: 'Svg' })).map(svg => String(svg.props.alt))
  expect(alts.some(alt => alt.includes('1 95% 9G/80G TTA'))).toBe(true)
  expect(alts.some(alt => alt.includes('0 99% 9G/80G TTA；1 99% 9G/80G TTA'))).toBe(true)
  await ui.unmount()
})

test('a run registered from elsewhere is found by its id in a GPU process command line', () => {
  const stdout = [
    '@@HOST local',
    `@@FILE ${DIR}/tta--s1.json`,
    line({ id: 'grid-A_lr3_s1', project: 'tta', stage: 'gate', status: 'running', updated: now }),
    `@@FILE ${DIR}/tta--s2.json`,
    line({ id: 'grid-A_lr3_s2', project: 'tta', stage: 'gate', status: 'running', updated: now }),
    `@@FILE ${DIR}/tta--vague.json`,
    line({ id: 'A1', project: 'tta', stage: 'gate', status: 'running', updated: now }),
    '@@SYS hub 64 1 1000 900',
    '@@HOST gpu7',
    '@@SYS box7 64 1 1000 900',
    '@@GPU',
    '0, GPU-c, NVIDIA A800, 99, 9000, 81920',
    '1, GPU-d, NVIDIA A800, 99, 9000, 81920',
    '@@APPS',
    'GPU-c,9000,me,777,python scripts/sweep.py --exp A --lr 3 --seed 1 --out a,b',
    'GPU-d,9000,me,778,python scripts/sweep.py --exp A --lr 3 --seed 2',
    '@@HUB',
    '',
  ].join('\n')
  const parsed = parse(stdout)
  expect(parsed.hosts[1]!.gpus![0]!.cmds).toEqual(['python scripts/sweep.py --exp A --lr 3 --seed 1 --out a,b'])
  const placed = placeGpus(parsed.runs, parsed.hosts)
  const at = (id: string) => placed.find(run => run.id === id)!
  // Found on gpu7, though its file lives on the hub: the match names the machine too.
  expect([at('grid-A_lr3_s1').host, at('grid-A_lr3_s1').gpus]).toEqual(['gpu7', [0]])
  expect(at('grid-A_lr3_s2').gpus).toEqual([1])
  // An id with fewer than two telling words is never guessed.
  expect(at('A1').gpus).toBeUndefined()
})

test('sessions share one fetch: a fresh shared one is adopted, a stale one is renewed by whoever takes the lock', { options: WORKERS }, async ($, on) => {
  const fetched: string[] = []
  const stored = world(on, { stdin: text => fetched.push(text) })
  on('session.attach', (_: unknown, e: { clientId: string }) => ({ clientId: e.clientId }))
  // Another session holds the lock for a fetch it started a minute ago: this one waits for it.
  stored.set('fetch-lock', { by: 'someone-else', at: now - 60 })
  await $.session.start({ cwd: '/home/me/research/tta', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  expect(fetched.filter(text => text.includes('@@HUB')).length).toBe(0)
  // A lock left by a session that went away (older than three minutes) is taken over.
  stored.set('fetch-lock', { by: 'someone-else', at: now - 600 })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:2' })
  await $.command.run(status(''))
  expect(fetched.filter(text => text.includes('@@HUB')).length).toBeGreaterThanOrEqual(1)
  // The fetch is shared under this version's key, and the lock is let go.
  expect((stored.get('snapshot-v11') as { fetchedAt: number }).fetchedAt).toBeGreaterThan(0)
  expect(stored.get('fetch-lock')).toBeUndefined()
})

test('downloads are found among the processes, and a registered one is measured on disk', () => {
  // The program itself must fetch: a shell or `timeout` around it is not a second download.
  expect(transferOf(9, 0, 0, 0, 'bash -c cd /x; timeout 600 git clone -q https://github.com/a/b')).toBeUndefined()
  expect(transferOf(9, 0, 0, 0, 'timeout 600 git clone -q https://github.com/a/open-instruct')).toBeUndefined()
  const name = (cmd: string) => transferOf(9, 60, 0, 5e6, cmd)?.name
  expect(name('git clone -q https://github.com/allenai/open-instruct.git')).toBe('open-instruct')
  expect(name('curl -sL -o m/model-1.safetensors https://www.modelscope.cn/api/v1/models/x/repo?FilePath=model-00001.safetensors')).toBe('model-1.safetensors')
  expect(name('curl -sL https://www.modelscope.cn/api/v1/models/x/repo?Revision=master&FilePath=model-00001.safetensors')).toBe('model-00001.safetensors')
  expect(name('wget -c https://host/files/ckpt%20v2.tar')).toBe('ckpt v2.tar')
  expect(name('/home/me/.venv/bin/hf download Qwen/Qwen2.5-7B --local-dir /data/q')).toBe('Qwen/Qwen2.5-7B')
  expect(name("/home/me/.venv/bin/python -c from huggingface_hub import snapshot_download; snapshot_download('nvidia/Labs-3B', revision='0d5')")).toBe('nvidia/Labs-3B')
  expect(name('rsync -a gpu7:/data/imagenet/ /data/imagenet/')).toBe('imagenet')
  // A container whose ps counts from a boot long gone: the age is unknown, not 130 years.
  expect(transferOf(9, 4121708512, 10, 20, 'wget https://h/a.bin')!.elapsed).toBe(0)
  expect(bytesText(820_000)).toBe('820K')
  expect(bytesText(3_400_000_000)).toBe('3.4G')

  const out = [
    '@@HOST gpu7',
    `@@FILE ${DIR}/tta--dl.json`,
    line({ id: 'dl', project: 'tta', stage: 'data', name: 'imagenet', kind: 'download', path: '/data/imagenet', status: 'running', total: 1e9, step: 0, pid: 31, updated: now - 7200 }),
    `@@FILE ${DIR}/tta--dl2.json`,
    line({ id: 'dl2', project: 'tta', stage: 'data', name: 'coco', kind: 'download', path: '/data/coco', status: 'running', total: 1e9, pid: 32 }),
    `@@SIZE ${now} 1 ${DIR}/tta--dl.json 400000000`,
    `@@SIZE ${now} 0 ${DIR}/tta--dl2.json 300000000`,
    '@@DL 31 600 1000 2001000 wget -c https://host/imagenet.tar',
    '@@SYS box7 64 1 1000 900',
  ].join('\n')
  const parsed = parse(out)
  const of = (id: string) => parsed.runs.find(run => run.id === id)!
  // Its step is the folder's size, read just now.
  expect([of('dl').step, of('dl').updated, of('dl').status]).toEqual([4e8, now, 'running'])
  // Its process gone with the bytes short: failed, and says why.
  expect([of('dl2').status, of('dl2').note]).toEqual(['failed', '下载进程已退出，未下完'])
  expect(parsed.hosts[0]!.transfers).toEqual([{ pid: 31, tool: 'wget', name: 'imagenet.tar', dir: 'down', elapsed: 600, bytes: 2001000, rate: 2000000 }])
})

test('the downloads a project did not register show above the projects, with their speed', { options: WORKERS }, async ($, on) => {
  const stdout = STDOUT.replace('@@HOST gpu1\n', '@@HOST gpu1\n@@DL 77 1200 0 12000000 /usr/bin/hf download Qwen/Qwen2.5-7B --local-dir /d\n')
  world(on, { stdout })
  await $.session.start({ cwd: '/home/me/research/tta', surface: 'desktop', isInteractive: true })
  await $.command.run(status(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^下载/ }))?.text).toBe('下载 1')
  expect((await ui.find({ type: 'Text', text: /^Qwen/ }))?.text).toBe('Qwen/Qwen2.5-7B 已下 12M · 用时 <30m')
  expect((await ui.find({ type: 'Text', text: /M\/s$/ }))?.text).toBe('12M/s')
  await ui.unmount()
})

// A rented machine as the hub reads it: found by the person's script, reached through a proxy.
const RENTED = [
  '@@HOST ob-train',
  `@@RENT root@ssh.example.com 40022 proxy=127.0.0.1:3128 provider=openbayes since=${now - 3 * 3600} gpu=RTX_5090`,
  '@@FILE /output/.exp_status/tta--r1.json',
  line({ id: 'r1', project: 'tta', stage: 'gate', name: 'rented-run', status: 'running', step: 10, total: 100, started: now - 600, updated: now - 30 }),
  '@@SYS ws-main 16 1 40000 39000',
  '@@ME root',
  '@@GPU',
  '0, GPU-r, NVIDIA GeForce RTX 5090, 80, 20000, 32607',
  '@@APPS',
].join('\n')

test('the hub script asks the rentals script for the machines rented now, and reaches each its own way', () => {
  const script = hubScript(readOptions({ workers: 'local', clusters: '', statusDir: '~/.exp_status' }))
  expect(script).toContain('[ -x ~/.exp_status/rentals.sh ] && timeout 40 ~/.exp_status/rentals.sh')
  expect(script).toContain('cat ~/.exp_status/rentals/*.txt')
  expect(script).toContain('-o "ProxyCommand=nc -X connect -x $px %h %p"')
  expect(script).toContain('StrictHostKeyChecking=no')
  // Status files on a rented machine are read from /output too, which survives a restart.
  expect(script).toContain('for d in ~/.exp_status /output/.exp_status;')
  expect(hubScript(readOptions({ workers: 'local', rentals: 'off' }))).not.toContain('rentals.sh')
  const parsed = parse(`${RENTED}\n@@RENTNOTE OpenBayes 未在中枢登录\n@@HUB\n`)
  expect(parsed.hosts[0]!.rental).toEqual({ provider: 'openbayes', label: 'RTX 5090', since: now - 3 * 3600, seen: 0, target: 'root@ssh.example.com', port: 40022 })
  expect(parsed.rentalNote).toBe('OpenBayes 未在中枢登录')
})

test('a rented machine shows as one of the machines, and once stopped stays a day with its runs ended', { options: WORKERS }, async ($, on) => {
  const extra: { stdout?: string } = { stdout: STDOUT.replace('@@HUB', `${RENTED}\n@@HUB`) }
  world(on, extra)
  await $.session.start({ cwd: '/home/me/research/tta', surface: 'desktop', isInteractive: true })
  await $.command.run(status(''))
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Its run is placed on it, by the alias the script gave it.
  expect((await ui.find({ type: 'Text', text: /^rented-run$/ }))?.text).toBe('rented-run')
  expect((await ui.find({ type: 'Text', text: /^ob-train$/ }))?.text).toBe('ob-train')
  await ui.press({ key: 'tab-srv' })
  expect((await ui.find({ type: 'Text', text: /^● ob-train/ }))?.text).toBe('● ob-train OpenBayes · RTX 5090 · 已开 ~3h')
  // The container hides its processes: its memory is the project's whose run is on it.
  const alts = (await ui.findAll({ type: 'Svg' })).map(svg => String(svg.props.alt))
  expect(alts).toContain('0 80% 20G/32G TTA')
  await ui.unmount()

  // The workspace stopped: the script names it no more.
  extra.stdout = STDOUT
  await $.command.run(status(''))
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-exp' })
  await ui.press({ key: 'detail-tta' })
  expect((await ui.find({ type: 'Text', text: /^rented-run/ }))?.text).toContain('容器已停止')
  await ui.press({ key: 'tab-srv' })
  expect((await ui.find({ type: 'Text', text: /已停止/ }))?.text).toContain('○ ob-train 已停止')
  expect(await ui.find({ type: 'Text', text: /ob-train 连不上/ })).toBeUndefined()
  await ui.unmount()
})

test('a running run whose process is gone ends, and one whose process lives is never lost', () => {
  const out = [
    '@@HOST local',
    `@@FILE ${DIR}/tta--live.json`,
    line({ id: 'live', project: 'tta', stage: 'gate', name: 'live', status: 'running', step: 5, total: 10, pid: 41, started: now - 9000, updated: now - 8 * 3600 }),
    `@@FILE ${DIR}/tta--dead.json`,
    line({ id: 'dead', project: 'tta', stage: 'gate', name: 'dead', status: 'running', step: 5, total: 10, pid: 42, started: now - 9000, updated: now - 600 }),
    `@@FILE ${DIR}/tta--full.json`,
    line({ id: 'full', project: 'tta', stage: 'gate', name: 'full', status: 'running', step: 10, total: 10, pid: 43, started: now - 9000, updated: now - 600 }),
    `@@FILE ${DIR}/tta--reused.json`,
    line({ id: 'reused', project: 'tta', stage: 'gate', name: 'reused', status: 'running', pid: 44, started: now - 9000, updated: now - 600 }),
    `@@FILE ${DIR}/tta--far.json`,
    line({ id: 'far', project: 'tta', stage: 'gate', name: 'far', status: 'running', pid: 45, host: 'gpu7', started: now - 9000, updated: now - 600 }),
    `@@FILE ${DIR}/tta--wait.json`,
    line({ id: 'wait', project: 'tta', stage: 'gate', name: 'wait', status: 'queued', updated: now - 3 * 86400 }),
    `@@ALIVE ${DIR}/tta--live.json 1 ${now - 9100}`,
    `@@ALIVE ${DIR}/tta--dead.json 0 -`,
    `@@ALIVE ${DIR}/tta--full.json 0 -`,
    `@@ALIVE ${DIR}/tta--reused.json 1 ${now - 60}`,
    `@@ALIVE ${DIR}/tta--far.json 0 -`,
    '@@SYS ps 64 1 1000 900',
  ].join('\n')
  const parsed = parse(out)
  const of = (id: string) => parsed.runs.find(run => run.id === id)!
  expect([of('live').status, of('live').alive]).toEqual(['running', true])
  expect([of('dead').status, of('dead').note]).toEqual(['killed', '进程已结束，未上报结果'])
  expect(of('full').status).toBe('done')
  // A process younger than the run took over its pid: the run's own is gone.
  expect(of('reused').status).toBe('killed')
  // A run on another machine is not judged by this one's processes.
  expect([of('far').status, of('far').alive]).toEqual(['running', undefined])
  const opts = readOptions({})
  const view = projects({ runs: parsed.runs, plans: [], hosts: parsed.hosts, digests: {}, fetchedAt: now, isFetching: false }, opts)[0]!
  // Silent for 8 hours, but its process lives: still running. A run queued three days ago is lost.
  expect(view.live.map(run => run.id)).toEqual(['live', 'far'])
  expect(view.lost.map(run => run.id)).toEqual(['wait'])
  expect(view.queued.length).toBe(0)
})

test('a transfer is measured over the sampled seconds, with its children, and knows its direction', () => {
  const parsed = parse(
    [
      '@@HOST local',
      '@@NET 0 0 30000000 3000000 1000 3',
      '@@DL 7 600 100 5000 30100 905000 3 rsync -a /data/ckpt/ gpu7:/backup/ckpt/',
      '@@DL 8 600 0 0 9000000 300000000 3 /usr/bin/hf download Qwen/Qwen2.5-7B',
      '@@SYS ps 64 1 1000 900',
    ].join('\n'),
  )
  expect(parsed.hosts[0]!.net).toEqual({ rx: 10000000, tx: 1000000, speed: 1000 })
  const [up, down] = parsed.hosts[0]!.transfers!
  // An upload: what it read so far, and its rate as the larger side over three seconds.
  expect([up!.dir, up!.bytes, up!.rate]).toEqual(['up', 30100, 300000])
  // A download: what it wrote, not what it read (its own libraries included).
  expect([down!.dir, down!.bytes, down!.rate]).toEqual(['down', 300000000, 100000000])
  // A registered download's folder held 1 GB before it began: that is not its progress.
  const sized = parse(
    [
      '@@HOST local',
      `@@FILE ${DIR}/tta--dl.json`,
      line({ id: 'dl', project: 'tta', stage: 'data', name: 'm', kind: 'download', path: '/d', status: 'running', total: 1e9, base: 1e9, pid: 9 }),
      `@@SIZE ${now} 1 ${DIR}/tta--dl.json 1250000000`,
    ].join('\n'),
  )
  expect(sized.runs[0]!.step).toBe(2.5e8)
})

test('one folder may hold several directions: each leads, and the band counts the others', { options: WORKERS }, async ($, on) => {
  const stdout = STDOUT.replace(
    '@@HOST gpu1b',
    `@@FILE ${DIR}/side--s1.json\n${line({ id: 's1', project: 'side', stage: 'probe', name: 'side-run', status: 'running', step: 1, total: 4, started: now - 600, updated: now - 5 })}\n@@HOST gpu1b`,
  )
  world(on, { stdout, config: { project: 'tta', title: 'TTA 崩塌机理', projects: [{ project: 'side', title: '旁支' }], workers: ['local', 'gpu1'] } })
  expect(projectIds({ project: 'tta', projects: ['side', { project: 'third' }, 'side'] })).toEqual(['tta', 'side', 'third'])
  await $.session.start({ cwd: '/home/me/research/tta', surface: 'desktop', isInteractive: true })
  await $.command.run(status(''))
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.find({ type: 'Text', text: /运行中/ }))?.text).toContain('2 运行中')
  expect((await band.find({ type: 'Text', text: /运行中/ }))?.text).toContain('另 1 个方向在跑')
  await band.unmount()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Both of the folder's projects come before any other.
  const titles = (await pane.findAll({ type: 'Text', text: /^(TTA 崩塌机理|side)/ })).map(one => one.text)
  expect(titles.length).toBeGreaterThanOrEqual(2)
  await pane.unmount()
})

test('the offer to initialize folds to one word, and can be hidden for the folder', { options: { autoInit: false } }, async ($, on) => {
  const stored = new Map<string, unknown>()
  on('command.register', () => ({ value: { command: 'exp' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.read', () => {
    throw new Error('ENOENT')
  })
  on('fs.list', () => ({ value: [{ name: '.git', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }))
  on('store.get', (_, e) => ({ value: stored.get(e.key) }))
  on('store.set', (_, e) => {
    stored.set(e.key, e.value)
    return { value: undefined }
  })
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))

  await $.session.start({ cwd: '/home/me/research/proj', surface: 'desktop', isInteractive: true })
  let ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /^实验 ▸$/ }))?.text).toBe('实验 ▸')
  // The offer is there, drawn only under the pointer.
  expect((await ui.find({ type: 'Button', key: 'exp-init' }))?.props.label).toBe('初始化')
  await ui.press({ key: 'exp-hide' })
  await ui.unmount()
  expect(stored.get('hide-init')).toEqual(['/home/me/research/proj'])
  ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /实验 ▸|未初始化/ })).toBeUndefined()
  await ui.unmount()
})

test('an initialization cc never finished is offered again, not shown as under way for good', { options: { autoInit: false } }, async ($, on) => {
  const stored = new Map<string, unknown>()
  const cwd = '/home/me/research/lab'
  // Asked for two hours ago, in an earlier session; no config was written.
  stored.set(`init:${cwd}`, Math.floor(Date.now() / 1000) - 7200)
  on('command.register', () => ({ value: { command: 'exp' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.read', () => {
    throw new Error('ENOENT')
  })
  on('fs.list', () => ({ value: [{ name: '.git', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }))
  on('store.get', (_, e) => ({ value: stored.get(e.key) }))
  on('store.set', (_, e) => {
    stored.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    stored.delete(e.key)
    return { value: undefined }
  })
  on('clock.every', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd, surface: 'desktop', isInteractive: true })
  let ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /初始化中/ })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'exp-init' }))?.props.label).toBe('初始化')
  // Asked for again: under way, with a way to ask once more or hide it.
  await ui.press({ key: 'exp-init' })
  await ui.unmount()
  ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /初始化中/ }))?.text).toBe('初始化中…')
  expect((await ui.find({ type: 'Button', key: 'exp-init' }))?.props.label).toBe('重新初始化')
  await ui.press({ key: 'exp-hide' })
  await ui.unmount()
  ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /初始化中|实验 ▸/ })).toBeUndefined()
  await ui.unmount()
})

test('a session in a worktree or a subfolder reads the config of its project', async ($, on) => {
  const root = '/home/me/research/lab'
  expect(foldersUp(`${root}/.claude/worktrees/b1`)).toEqual([`${root}/.claude/worktrees/b1`, `${root}/.claude/worktrees`, `${root}/.claude`, root, '/home/me/research'])
  expect(foldersUp('/home/me')).toEqual([])
  on('command.register', () => ({ value: { command: 'exp' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.read', (_, e) => {
    if (e.path === `${root}/.claude/exp-monitor.json`) return { value: line({ project: 'lab', title: 'Lab 项目', workers: ['local'] }) }
    throw new Error('ENOENT')
  })
  on('fs.list', () => ({ value: [] }))
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  await $.session.start({ cwd: `${root}/.claude/worktrees/b1`, surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /初始化/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /Lab 项目/ }))?.text).toContain('Lab 项目')
  await ui.unmount()
})
