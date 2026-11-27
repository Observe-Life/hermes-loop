import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

// v0.7 整理通道：扫盘目录 / 相似度线索 / 结论解析 / 合并落盘 / git 版本 / 写入守卫。
// 与 loop.test.mjs 同款：DSH_HOME 指向临时目录，避免污染真实库。
process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'hermes-loop-merge-tests-'))

const require = createRequire(import.meta.url)
const plugin = require('../src/index.js')
const {
  scanSkillLibrary, charBigrams, jaccardSets, overlapSets, candidatePairs,
  parseMergeConclusion, applyMerge, sha256, setModelInvocation, ensureSkillsRepo, commitSkills,
  MERGE_PROMPT_TEXT,
} = plugin.__internals

const writeSkill = async (root, name, { description = `${name} 的说明`, body = 'body', extra, hidden } = {}) => {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  const fm = [`name: ${JSON.stringify(name)}`, `description: ${JSON.stringify(description)}`]
  if (hidden) fm.push('disable-model-invocation: true')
  await writeFile(join(dir, 'SKILL.md'), `---\n${fm.join('\n')}\n---\n\n${body}\n`)
  if (extra) await mkdir(join(dir, extra), { recursive: true })
  return dir
}

const tempRoot = () => mkdtemp(join(tmpdir(), 'hermes-loop-skills-'))

// ── 扫盘 ─────────────────────────────────────────────────────────────────

test('scanSkillLibrary: 只收 SKILL.md 目录，跳过点目录与无 SKILL.md 的目录', async () => {
  const root = await tempRoot()
  try {
    await writeSkill(root, 'alpha', { description: 'A 说明' })
    await writeSkill(root, 'beta', { description: 'B 说明', hidden: true })
    await mkdir(join(root, '.git'), { recursive: true })
    await mkdir(join(root, 'no-skill-md'), { recursive: true })
    const lib = await scanSkillLibrary(root)
    assert.deepEqual(lib.map((s) => s.name).sort(), ['alpha', 'beta'])
    const beta = lib.find((s) => s.name === 'beta')
    assert.equal(beta.modelInvocable, false)
    assert.equal(beta.description, 'B 说明')
    assert.equal(lib.find((s) => s.name === 'alpha').modelInvocable, true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('scanSkillLibrary: 目录不存在时返回空数组（不抛）', async () => {
  assert.deepEqual(await scanSkillLibrary(join(tmpdir(), 'no-such-skills-root-xyz')), [])
})

test('scanSkillLibrary: 带子目录的技能标记 hasSupportFiles（整理时跳过）', async () => {
  const root = await tempRoot()
  try {
    await writeSkill(root, 'plain')
    await writeSkill(root, 'packaged', { extra: 'references' })
    const lib = await scanSkillLibrary(root)
    assert.equal(lib.find((s) => s.name === 'plain').hasSupportFiles, false)
    assert.equal(lib.find((s) => s.name === 'packaged').hasSupportFiles, true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

// ── 相似度线索 ───────────────────────────────────────────────────────────

test('charBigrams/jaccard/overlap：基本语义', () => {
  // 标点与空白被剥掉后再切二元组：'ab cd' → 'abcd' → ab/bc/cd
  assert.deepEqual([...charBigrams('ab cd')].sort(), ['ab', 'bc', 'cd'])
  assert.equal(jaccardSets(new Set(['a', 'b']), new Set(['a', 'b'])), 1)
  assert.equal(jaccardSets(new Set(), new Set(['a'])), 0)
  assert.equal(overlapSets(new Set(['a', 'b', 'c']), new Set(['a', 'b'])), 1) // 交集 ÷ 较短一方
})

test('candidatePairs: 同类名字优先、按分数降序、受 max 限制', () => {
  const entries = [
    { name: 'DSH插件开发', description: '写 DSH 插件时用：注入、工具注册、热装载' },
    { name: 'DSH插件装前审查', description: '安装第三方 DSH 插件之前做体检' },
    { name: 'DSH插件运行时命令守卫', description: '给 DSH 命令执行环境加安全守卫' },
    { name: '磁盘持续繁忙诊断', description: '排查磁盘灯常亮、读写繁忙' },
  ]
  const pairs = candidatePairs(entries, { floor: 0.2, max: 2 })
  assert.equal(pairs.length, 2)
  assert.ok(pairs[0].score >= pairs[1].score)
  const names = pairs.map((p) => `${p.a}|${p.b}`).join(',')
  assert.match(names, /DSH插件/)
  // 磁盘诊断不该和插件类凑成对
  assert.ok(!pairs.some((p) => p.a === '磁盘持续繁忙诊断' || p.b === '磁盘持续繁忙诊断'))
})

test('candidatePairs: floor 之下不产出，max 截断', () => {
  const entries = [{ name: 'aaa', description: 'x' }, { name: 'bbb', description: 'y' }]
  assert.deepEqual(candidatePairs(entries, { floor: 0.99 }), [])
  assert.equal(candidatePairs([
    { name: 'DSH插件开发', description: '甲' },
    { name: 'DSH插件审查', description: '乙' },
    { name: 'DSH插件维护', description: '丙' },
  ], { floor: 0, max: 1 }).length, 1)
})

// ── 结论解析 ─────────────────────────────────────────────────────────────

const planJson = (plans) => '```json\n' + JSON.stringify({ action: 'merge', plans }) + '\n```'
const plan = (over = {}) => ({
  umbrella: 'DSH插件开发',
  baseHash: 'h1',
  absorb: ['DSH插件装前审查'],
  description: '合并后的伞形描述',
  body: '合并后的正文',
  rationale: '同属插件开发类',
  ...over,
})

test('parseMergeConclusion: 合法计划照常解析，plans 受 maxPlans 截断', () => {
  const text = planJson([plan(), plan({ umbrella: 'DSH插件运行时命令守卫', absorb: ['Shell守卫行为测试'] })])
  const one = parseMergeConclusion(text, { maxPlans: 1, maxMembers: 4 })
  assert.equal(one.action, 'merge')
  assert.equal(one.plans.length, 1)
  assert.equal(one.plans[0].umbrella, 'DSH插件开发')
  assert.deepEqual(one.plans[0].absorb, ['DSH插件装前审查'])
  assert.equal(parseMergeConclusion(text, { maxPlans: 5 }).plans.length, 2)
})

test('parseMergeConclusion: 畸形计划被丢弃；全部畸形则整体 undefined', () => {
  const bad = [
    plan({ umbrella: '带 空格' }),           // 名字非法
    plan({ absorb: [] }),                    // 没有吸收对象
    plan({ absorb: ['DSH插件开发'] }),        // 吸收对象等于伞形
    plan({ absorb: ['a', 'b', 'c', 'd', 'e'] }), // 超过 maxMembers
    plan({ body: '' }),                      // 正文空
    plan({ description: '   ' }),            // 描述空
  ]
  assert.equal(parseMergeConclusion(planJson(bad), { maxPlans: 9, maxMembers: 4 }), undefined)
  const mixed = parseMergeConclusion(planJson([bad[0], plan()]), { maxPlans: 9 })
  assert.equal(mixed.plans.length, 1)
})

test('parseMergeConclusion: nothing 与未知 action', () => {
  const nothing = parseMergeConclusion('```json\n{"action":"nothing","rationale":"都是独立大类"}\n```')
  assert.deepEqual(nothing, { action: 'nothing', rationale: '都是独立大类' })
  assert.equal(parseMergeConclusion('```json\n{"action":"delete"}\n```'), undefined)
  assert.equal(parseMergeConclusion('不是 JSON'), undefined)
})

test('parseMergeConclusion: description 超长被截断（不丢整条计划）', () => {
  const long = 'x'.repeat(900)
  const out = parseMergeConclusion(planJson([plan({ description: long })]), { maxPlans: 1 })
  assert.equal(out.plans[0].description.length, 500)
})

// ── 合并落盘 ─────────────────────────────────────────────────────────────

test('applyMerge: 写伞形、隐藏被吸收者、保留未知 frontmatter 键', async () => {
  const root = await tempRoot()
  try {
    const umbrellaDir = await writeSkill(root, 'umbrella', { description: '老描述', body: '老正文' })
    await writeFile(join(umbrellaDir, 'SKILL.md'),
      '---\nname: "umbrella"\ndescription: "老描述"\nuser-invocable: true\n---\n\n老正文\n')
    await writeSkill(root, 'sibling-a', { body: 'A 正文' })
    await writeSkill(root, 'sibling-b', { body: 'B 正文' })
    const baseHash = sha256(await readFile(join(umbrellaDir, 'SKILL.md'), 'utf8'))
    const out = await applyMerge({
      umbrella: 'umbrella', absorb: ['sibling-a', 'sibling-b'], description: '新描述', body: '新正文', baseHash,
    }, { globalDir: root })
    assert.equal(out.result, 'merged')
    assert.deepEqual(out.absorbed.sort(), ['sibling-a', 'sibling-b'])
    assert.deepEqual((out.archived || []).map((a) => a.path).sort(), ['.archive/sibling-a', '.archive/sibling-b'])
    const merged = await readFile(join(umbrellaDir, 'SKILL.md'), 'utf8')
    assert.match(merged, /新正文/)
    assert.match(merged, /新描述/)
    assert.match(merged, /user-invocable: true/) // 治理键原样保留
    for (const name of ['sibling-a', 'sibling-b']) {
      // v0.8：不再原地隐藏——整目录搬进 .archive，技能列表里彻底消失
      await assert.rejects(() => readFile(join(root, name, 'SKILL.md'), 'utf8'), /ENOENT/)
      const raw = await readFile(join(root, '.archive', name, 'SKILL.md'), 'utf8')
      assert.match(raw, /disable-model-invocation: true/)
      assert.match(raw, /正文/) // 文件仍在、内容未删
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('applyMerge: baseHash 对不上 → cas-conflict；伞形不存在 → umbrella-missing', async () => {
  const root = await tempRoot()
  try {
    await writeSkill(root, 'umbrella', { body: '老正文' })
    await writeSkill(root, 'sibling', { body: 'S 正文' })
    const stale = await applyMerge({
      umbrella: 'umbrella', absorb: ['sibling'], description: 'd', body: 'b', baseHash: 'deadbeef',
    }, { globalDir: root })
    assert.equal(stale.result, 'cas-conflict')
    // 被吸收者不该被隐藏（守卫失败时零副作用）
    assert.doesNotMatch(await readFile(join(root, 'sibling', 'SKILL.md'), 'utf8'), /disable-model-invocation/)
    const missing = await applyMerge({
      umbrella: 'ghost', absorb: ['sibling'], description: 'd', body: 'b', baseHash: 'x',
    }, { globalDir: root })
    assert.equal(missing.result, 'umbrella-missing')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('applyMerge: 被吸收者文件已丢失 → 记进 missing，其余照常', async () => {
  const root = await tempRoot()
  try {
    const dir = await writeSkill(root, 'umbrella', { body: '老正文' })
    await writeSkill(root, 'sibling', { body: 'S 正文' })
    const baseHash = sha256(await readFile(join(dir, 'SKILL.md'), 'utf8'))
    const out = await applyMerge({
      umbrella: 'umbrella', absorb: ['sibling', 'ghost'], description: 'd', body: 'b', baseHash,
    }, { globalDir: root })
    assert.equal(out.result, 'merged')
    assert.deepEqual(out.absorbed, ['sibling'])
    assert.deepEqual(out.missing, ['ghost'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

// ── git 版本 ─────────────────────────────────────────────────────────────

test('ensureSkillsRepo + commitSkills: 初始化、按需提交、无改动不提交', async () => {
  const root = await tempRoot()
  try {
    await writeSkill(root, 'alpha', { body: '一' })
    const repo = await ensureSkillsRepo(root)
    assert.equal(repo.ok, true)
    const first = await commitSkills(root, 'hermes-loop: 首次')
    assert.equal(first.committed, true)
    assert.match(first.sha, /^[0-9a-f]{7,}$/)
    const again = await commitSkills(root, 'hermes-loop: 无改动')
    assert.equal(again.committed, false)
    await writeFile(join(root, 'alpha', 'SKILL.md'), '---\nname: "alpha"\ndescription: "改"\n---\n\n新正文\n')
    const second = await commitSkills(root, 'hermes-loop: 改一处')
    assert.equal(second.committed, true)
    assert.notEqual(second.sha, first.sha)
  } finally { await rm(root, { recursive: true, force: true }) }
})

// ── 整理 prompt ──────────────────────────────────────────────────────────

test('mergePrompt: 中英两版都带硬规矩与输出协议，且组数上限写进提示', () => {
  const zh = MERGE_PROMPT_TEXT.zh(3).join('\n')
  assert.match(zh, /不许删除/)
  assert.match(zh, /skill_open/)
  assert.match(zh, /"plans"/)
  assert.match(zh, /3 组/)
  const en = MERGE_PROMPT_TEXT.en(2).join('\n')
  assert.match(en, /Never delete/)
  assert.match(en, /"plans"/)
  assert.match(en, /2 group/)
})


// ── e2e：目录可见性 / 写入守卫 / 整理路由 ────────────────────────────────

function fakeAgent(finalText) {
  const prompts = []
  const agent = {
    session: {
      seq: 0,
      events: [{ seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: finalText }] } } }],
    },
    followup(message) { prompts.push(message) },
    whenIdle: async () => {},
    cancel() {},
    prompts,
  }
  return agent
}

function setupPlugin(config, services) {
  const handlers = []
  const routes = []
  const infos = []
  const warns = []
  const notices = []
  const ctx = {
    logger: { info: (m) => infos.push(String(m)), warn: (m) => warns.push(String(m)) },
    connection: { requestRejection: () => undefined },
    on: (name, fn) => { handlers.push(fn); return () => {} },
    effect: (fn) => { const d = fn(); return () => { try { if (typeof d === 'function') d() } catch {} } },
    skills: { snapshot: async () => ({ skills: [], complete: true }) },
    settings: undefined,
    ...services,
  }
  ctx.inject = (deps, cb) => { if (deps.includes('webServer')) cb({ webServer: { register: (route) => routes.push(route) } }) }
  plugin.apply(ctx, config)
  return {
    fire: (session, event) => { for (const h of handlers) h(session, event) },
    infos, warns, routes, notices,
  }
}

const completedTurn = { type: 'turn/end', data: { reason: { kind: 'completed' } } }

/** 等某个条件成立（替代固定睡眠，避免慢机漂移）。 */
async function waitFor(check, { timeout = 3000, step = 50 } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    try { if (await check()) return true } catch { /* 继续等 */ }
    await new Promise((r) => setTimeout(r, step))
  }
  return false
}

function fakeRes() {
  const res = { statusCode: null, body: null }
  res.writeHead = (status) => { res.statusCode = status }
  res.end = (b) => { res.body = b }
  return res
}

function postReq(url) {
  const req = new (require('node:events').EventEmitter)()
  req.method = 'POST'
  req.url = url
  return req
}

/** 每个用例独占一个 DSH_HOME，用例结束恢复。 */
async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'hermes-loop-merge-e2e-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try { return await fn(home) } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
}

const seedUsage = async (home, skills) => {
  await mkdir(join(home, 'hermes-loop'), { recursive: true })
  await writeFile(join(home, 'hermes-loop', 'usage.json'), JSON.stringify({
    usage: {},
    catalog: {},
    curator: { runCount: 0, skills },
    merge: {},
  }, null, 2))
}

test('回归：复盘目录改为扫盘后，用户库里的技能都进清单（不再是 6 个内置）', async () => {
  await withHome(async (home) => {
    for (const name of ['DSH插件开发', '远程文件编辑', '磁盘持续繁忙诊断']) {
      await writeSkill(join(home, 'skills'), name, { description: `${name} 的用途` })
    }
    const services = {
      agents: {
        create: async (opts) => {
          const agent = fakeAgent('```json\n{"action":"nothing"}\n```')
          const followup = agent.followup
          agent.followup = (m) => { services.lastPrompt = JSON.stringify(m); followup(m) }
          void opts
          return { agent, dispose: async () => {} }
        },
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only' }, services)
    const session = { id: 'sess-catalog', header: { cwd: home }, deriveMessages: () => [{ role: 'user', content: '随便问一句' }] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 100))
    const ledger = (await readFile(join(home, 'hermes-loop', 'activity.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    const inputs = ledger.find((e) => e.event === 'review-inputs')
    assert.equal(inputs.catalogSize, 3, '目录应包含用户库全部技能（旧实现恒为 6 个内置）')
    // 提示里必须真的带上这三个技能名（此前这条断言写在 lastPrompt 未赋值时恒真）
    assert.ok(services.lastPrompt !== undefined, '复盘提示应当被记录下来')
    for (const name of ['DSH插件开发', '远程文件编辑', '磁盘持续繁忙诊断']) {
      assert.ok(services.lastPrompt.includes(name), `提示里应包含技能名 ${name}`)
    }
  })
})

test('写入守卫：本轮没读过的技能不许 patch，文件保持原样', async () => {
  await withHome(async (home) => {
    const dir = await writeSkill(join(home, 'skills'), '未读技能', { description: 'd', body: '原始正文' })
    const original = await readFile(join(dir, 'SKILL.md'), 'utf8')
    const services = {
      agents: {
        create: async () => ({
          agent: fakeAgent('```json\n' + JSON.stringify({
            action: 'patch', skill: '未读技能', body: '被改的正文', baseHash: sha256(original), baseDescription: 'd',
          }) + '\n```'),
          dispose: async () => {},
        }),
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, services)
    const session = { id: 'sess-unread', header: { cwd: home }, deriveMessages: () => [{ role: 'user', content: '无关内容 zzz' }] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(await readFile(join(dir, 'SKILL.md'), 'utf8'), original, '没读过就不许改')
    assert.ok(t.infos.some((m) => m.includes('never read')), t.infos.join('|'))
  })
})

test('甲方案：已并入的技能照样列进清单（标注归属）；归档后允许重建同名技能', async () => {
  await withHome(async (home) => {
    const umbrellaDir = await writeSkill(join(home, 'skills'), '伞形技能', { description: '伞形说明', body: '伞形正文' })
    // 被吸收者的墓碑文件仍在磁盘上（隐藏态）
    const tombDir = await writeSkill(join(home, 'skills'), '旧碎片', { description: '旧碎片说明', body: '旧碎片正文', hidden: true })
    await seedUsage(home, {
      '伞形技能': { createdAt: new Date().toISOString(), state: 'active' },
      '旧碎片': { createdAt: new Date().toISOString(), state: 'archived', absorbedInto: '伞形技能' },
    })
    const services = {
      agents: {
        create: async () => {
          const agent = fakeAgent('```json\n' + JSON.stringify({ action: 'create', skill: '旧碎片', description: '新说明', body: '新正文' }) + '\n```')
          const followup = agent.followup
          agent.followup = (m) => { services.lastPrompt = JSON.stringify(m); followup(m) }
          return { agent, dispose: async () => {} }
        },
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, services)
    // 等启动对账把"已并入"目录搬进 .archive，避免与 create 抢跑
    await waitFor(async () => {
      await readFile(join(home, 'skills', '.archive', '旧碎片', 'SKILL.md'), 'utf8')
      return true
    })
    const session = { id: 'sess-absorbed-catalog', header: { cwd: home }, deriveMessages: () => [{ role: 'user', content: '随便聊两句' }] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 150))
    // ① 清单里有墓碑条目，且标注了归属（模型事前就知道，不再盲区重建）
    assert.ok(services.lastPrompt.includes('旧碎片'), '清单里应出现已并入的技能名')
    assert.match(services.lastPrompt, /已并入「伞形技能」/, '墓碑行必须写出真实的伞形名')
    assert.ok(!services.lastPrompt.includes('{into}'), '模板占位符不许漏进提示')
    assert.ok(services.lastPrompt.includes('伞形技能'))
    // ② 启动对账把"记录里已并入"的原目录搬进 .archive（v0.8），技能列表不再显示
    assert.match(await readFile(join(home, 'skills', '.archive', '旧碎片', 'SKILL.md'), 'utf8'), /旧碎片正文/)
    // ③ 名字不再是治理对象：磁盘上没有同名目录，重建同名技能被允许（记录随之复位）
    const rebuilt = await readFile(join(home, 'skills', '旧碎片', 'SKILL.md'), 'utf8')
    assert.match(rebuilt, /新正文/)
    assert.match(await readFile(join(umbrellaDir, 'SKILL.md'), 'utf8'), /伞形正文/)
  })
})

test('甲方案：生命周期记录里的"已并入"不再阻断动作（同名字有文件才拒，无文件可正常新建）', async () => {
  await withHome(async (home) => {
    // 只有记录、磁盘上没有同名目录的"已并入"技能
    await seedUsage(home, {
      '空记录技能': { createdAt: new Date().toISOString(), state: 'archived', absorbedInto: '某个伞形' },
    })
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('```json\n' + JSON.stringify({ action: 'create', skill: '空记录技能', description: '新说明', body: '新正文' }) + '\n```'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, services)
    const session = { id: 'sess-empty-record', header: { cwd: home }, deriveMessages: () => [{ role: 'user', content: '随便' }] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 150))
    // 名字不是治理对象：磁盘上没有这个目录，就允许建
    const written = await readFile(join(home, 'skills', '空记录技能', 'SKILL.md'), 'utf8')
    assert.match(written, /新正文/)
    // 建完记录必须复位成活跃——否则下一轮清单/整理池/面板仍把它当墓碑。
    // usage.json 有 5 秒落盘防抖，这里轮询等它写出。
    const usagePath = join(home, 'hermes-loop', 'usage.json')
    let record
    for (let i = 0; i < 60; i += 1) {
      const usage = JSON.parse(await readFile(usagePath, 'utf8'))
      record = usage.curator.skills['空记录技能']
      if (record && record.state === 'active') break
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.equal(record.state, 'active')
    assert.equal(record.absorbedInto, undefined)
  })
})

test('e2e：POST /curator/merge/run 归并同类技能、隐藏被吸收者、记对照表并留 git 提交', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    const umbrellaDir = await writeSkill(root, 'DSH插件开发', { description: '写 DSH 插件的流程', body: '老正文：插件开发步骤' })
    await writeSkill(root, 'DSH插件装前审查', { description: '安装第三方 DSH 插件前体检', body: '体检清单正文' })
    await writeSkill(root, '磁盘持续繁忙诊断', { description: '排查磁盘繁忙', body: '磁盘正文' })
    const baseHash = sha256(await readFile(join(umbrellaDir, 'SKILL.md'), 'utf8'))
    await seedUsage(home, {
      'DSH插件开发': { createdAt: new Date().toISOString(), state: 'active' },
      'DSH插件装前审查': { createdAt: new Date().toISOString(), state: 'active' },
      '磁盘持续繁忙诊断': { createdAt: new Date().toISOString(), state: 'active' },
    })
    const plan = {
      action: 'merge',
      plans: [{
        umbrella: 'DSH插件开发',
        baseHash,
        absorb: ['DSH插件装前审查'],
        description: 'DSH 插件开发与装前审查（含体检清单）',
        body: '合并正文：开发步骤 + 体检清单分节',
        rationale: '同属 DSH 插件类工作',
      }],
    }
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('```json\n' + JSON.stringify(plan) + '\n```'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ curatorMergeEnabled: true, curatorMergeMaxClusters: 2 }, services)
    await new Promise((r) => setTimeout(r, 30))
    const res = fakeRes()
    await t.routes[0].handler(postReq('/hermes-loop/api/curator/merge/run'), res)
    const body = JSON.parse(res.body)
    assert.equal(res.statusCode, 200)
    assert.equal(body.report.applied[0].result, 'merged')
    assert.deepEqual(body.report.applied[0].absorbed, ['DSH插件装前审查'])
    // 伞形被重写
    assert.match(await readFile(join(umbrellaDir, 'SKILL.md'), 'utf8'), /合并正文/)
    // 被吸收者搬进 .archive：技能列表不再显示，文件与正文仍在
    await assert.rejects(() => readFile(join(root, 'DSH插件装前审查', 'SKILL.md'), 'utf8'), /ENOENT/)
    const absorbedRaw = await readFile(join(root, '.archive', 'DSH插件装前审查', 'SKILL.md'), 'utf8')
    assert.match(absorbedRaw, /disable-model-invocation: true/)
    assert.match(absorbedRaw, /体检清单正文/)
    // 对照表落到 usage.json
    const usage = JSON.parse(await readFile(join(home, 'hermes-loop', 'usage.json'), 'utf8'))
    assert.equal(usage.curator.skills['DSH插件装前审查'].absorbedInto, 'DSH插件开发')
    assert.equal(usage.curator.skills['DSH插件装前审查'].state, 'archived')
    // 无关技能没被动过
    assert.doesNotMatch(await readFile(join(root, '磁盘持续繁忙诊断', 'SKILL.md'), 'utf8'), /disable-model-invocation/)
    // git 留了提交（整理前 + 整理后）
    const log = await commitSkills(root, 'noop').then(() => readFile(join(root, '.git', 'logs', 'HEAD'), 'utf8'))
    assert.match(log, /hermes-loop: 整理前快照/)
    assert.match(log, /DSH插件装前审查 并进 DSH插件开发/)
  })
})

test('e2e：整理结论里伞形不属于纳管集 → 拒绝（只动本插件自建的技能）', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    await writeSkill(root, '手写技能', { description: '我手写的', body: '手写正文' })
    await writeSkill(root, '碎片甲', { description: '碎片甲的正文', body: '碎片甲正文' })
    await writeSkill(root, '碎片乙', { description: '碎片乙的正文', body: '碎片乙正文' })
    await seedUsage(home, {
      碎片甲: { createdAt: new Date().toISOString(), state: 'active' },
      碎片乙: { createdAt: new Date().toISOString(), state: 'active' },
    })
    const plan = {
      action: 'merge',
      plans: [{ umbrella: '手写技能', baseHash: 'x', absorb: ['碎片甲'], description: 'd', body: 'b', rationale: 'r' }],
    }
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('```json\n' + JSON.stringify(plan) + '\n```'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ curatorMergeEnabled: true }, services)
    await waitFor(async () => {
      await readFile(join(home, 'skills', '.archive', '已并入者', 'SKILL.md'), 'utf8')
      return true
    })
    const res = fakeRes()
    await t.routes[0].handler(postReq('/hermes-loop/api/curator/merge/run'), res)
    const body = JSON.parse(res.body)
    assert.equal(body.report.applied[0].result, 'refused')
    assert.equal(body.report.applied[0].reason, 'umbrella-not-consolidatable')
    assert.doesNotMatch(await readFile(join(root, '手写技能', 'SKILL.md'), 'utf8'), /合并正文/)
    assert.doesNotMatch(await readFile(join(root, '碎片甲', 'SKILL.md'), 'utf8'), /disable-model-invocation/)
  })
})


// ── 评审 R1 的回归用例（阻断项与主要项）────────────────────────────────

test('打开器：超长正文截断返回时不得登记为已读（B1 回归）', async () => {
  const { makeSkillOpenerTool } = plugin.__internals
  const root = await tempRoot()
  try {
    await writeSkill(root, 'big', { body: 'x'.repeat(70 * 1024) })
    await writeSkill(root, 'small', { body: '小正文' })
    const readSet = new Set()
    const tool = makeSkillOpenerTool({ readSet, root })
    if (tool === undefined) return // 宿主 dsh-tools 不可用：打开器整体缺席，跳过
    const bigOut = await tool.execute({ name: 'big' })
    assert.match(String(bigOut), /read: partial/)
    assert.equal(readSet.has('big'), false, '截断的读取不算读到全文')
    const smallOut = await tool.execute({ name: 'small' })
    assert.match(String(smallOut), /read: full/)
    assert.equal(readSet.has('small'), true)
    await assert.rejects(() => tool.execute({ name: '../etc' }))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('整理：正文超过送达上限的技能不进可整理池（B1 回归）', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    // 两个 13K 正文的同类技能：超过 12K 送达上限 → 一个都不该进池
    await writeSkill(root, 'DSH插件开发', { description: '插件开发', body: '甲'.repeat(13 * 1024) })
    await writeSkill(root, 'DSH插件审查', { description: '插件审查', body: '乙'.repeat(13 * 1024) })
    await seedUsage(home, {
      'DSH插件开发': { createdAt: new Date().toISOString(), state: 'active' },
      'DSH插件审查': { createdAt: new Date().toISOString(), state: 'active' },
    })
    let created = 0
    const services = {
      agents: { create: async () => { created += 1; return { agent: fakeAgent('{"action":"nothing"}'), dispose: async () => {} } } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ curatorMergeEnabled: true }, services)
    await new Promise((r) => setTimeout(r, 30))
    const res = fakeRes()
    await t.routes[0].handler(postReq('/hermes-loop/api/curator/merge/run'), res)
    const body = JSON.parse(res.body)
    assert.equal(body.report.pool, 0, '超长正文不该进池（否则会以"读过"名义被合并）')
    assert.equal(created, 0, '池里不够两个就不该浪费一次模型调用')
  })
})

test('整理：已并入的技能不能被当作伞形（M2 回归）', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    const absorbedDir = await writeSkill(root, '已并入者', { description: 'ds', body: '旧正文', hidden: true })
    await writeSkill(root, '甲技能', { description: '甲说明', body: '甲正文' })
    await writeSkill(root, '乙技能', { description: '乙说明', body: '乙正文' })
    await seedUsage(home, {
      已并入者: { createdAt: new Date().toISOString(), state: 'archived', absorbedInto: '别的伞形' },
      甲技能: { createdAt: new Date().toISOString(), state: 'active' },
      乙技能: { createdAt: new Date().toISOString(), state: 'active' },
    })
    const plan = {
      action: 'merge',
      plans: [{ umbrella: '已并入者', baseHash: 'x', absorb: ['甲技能'], description: 'd', body: 'b', rationale: 'r' }],
    }
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('```json\n' + JSON.stringify(plan) + '\n```'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ curatorMergeEnabled: true }, services)
    await waitFor(async () => {
      await readFile(join(home, 'skills', '.archive', '已并入者', 'SKILL.md'), 'utf8')
      return true
    })
    const res = fakeRes()
    await t.routes[0].handler(postReq('/hermes-loop/api/curator/merge/run'), res)
    const body = JSON.parse(res.body)
    assert.equal(body.report.applied[0].result, 'refused')
    assert.equal(body.report.applied[0].reason, 'umbrella-not-consolidatable')
    assert.doesNotMatch(await readFile(join(home, 'skills', '.archive', '已并入者', 'SKILL.md'), 'utf8'), /^b$/m)
  })
})

test('git：技能目录落在别的仓库里时建嵌套仓库，提交范围不出技能目录（M3 回归）', async () => {
  const outer = await tempRoot()
  const { execFileSync } = require('node:child_process')
  try {
    execFileSync('git', ['-C', outer, 'init', '-q'])
    execFileSync('git', ['-C', outer, 'config', 'user.name', 't'])
    execFileSync('git', ['-C', outer, 'config', 'user.email', 't@t'])
    await writeFile(join(outer, 'secret.txt'), 'outer secret\n')
    execFileSync('git', ['-C', outer, 'add', '-A'])
    execFileSync('git', ['-C', outer, 'commit', '-qm', 'init'])
    const skills = join(outer, 'skills')
    await writeSkill(skills, 'alpha', { body: '一' })
    const repo = await ensureSkillsRepo(skills)
    assert.equal(repo.ok, true)
    assert.equal(repo.initialized, true, '外仓库内应新建嵌套仓库，而不是复用外层')
    const commit = await commitSkills(skills, 'hermes-loop: 测试')
    assert.equal(commit.committed, true)
    // 外层仓库：只应看到嵌套仓库目录本身是未跟踪项，绝不出现被暂存/提交的文件
    const outerStatus = execFileSync('git', ['-C', outer, 'status', '--porcelain'], { encoding: 'utf8' })
    assert.equal(outerStatus.trim(), '?? skills/', `外层仓库被动到了：${outerStatus}`)
    const outerFiles = execFileSync('git', ['-C', outer, 'ls-files'], { encoding: 'utf8' })
    assert.equal(outerFiles.split('\n').filter(Boolean).includes('skills/alpha/SKILL.md'), false)
    const nestedFiles = execFileSync('git', ['-C', skills, 'ls-files'], { encoding: 'utf8' })
    assert.match(nestedFiles, /alpha\/SKILL\.md/)
    assert.doesNotMatch(nestedFiles, /secret\.txt/)
  } finally { await rm(outer, { recursive: true, force: true }) }
})


test('写入守卫：注入被截断（>8K）的 suspect 不许凭全文哈希 patch（R2 阻断回归）', async () => {
  await withHome(async (home) => {
    const body = '正文'.repeat(5000) // 10000 字符，大于注入上限 8192
    const dir = await writeSkill(join(home, 'skills'), '长文技能', { description: '长文技能说明', body })
    const original = await readFile(join(dir, 'SKILL.md'), 'utf8')
    assert.ok(original.length > 8192, '用例前提：正文超过注入上限')
    const services = {
      agents: {
        create: async () => ({
          agent: fakeAgent('```json\n' + JSON.stringify({
            action: 'patch', skill: '长文技能', body: '只剩一点的正文', baseHash: sha256(original), baseDescription: '长文技能说明',
          }) + '\n```'),
          dispose: async () => {},
        }),
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, services)
    // 转写里出现技能名 → 它会被选为 suspect，但注入只有前 8K
    const session = { id: 'sess-long', header: { cwd: home }, deriveMessages: () => [{ role: 'user', content: '继续完善 长文技能 吧' }] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(await readFile(join(dir, 'SKILL.md'), 'utf8'), original, '截断注入不算读到全文，不许改写')
    assert.ok(t.infos.some((m) => m.includes('never read')), t.infos.join('|'))
  })
})

test('整理：同一轮两条 plan 里，已被用作伞形的技能不能再被吸收（R2 小项回归·真实缺陷形态）', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    const aDir = await writeSkill(root, '甲伞形', { description: '甲说明 插件开发', body: '甲正文' })
    const bDir = await writeSkill(root, '乙技能', { description: '乙说明 插件开发', body: '乙正文' })
    await writeSkill(root, '丙技能', { description: '丙说明 插件开发', body: '丙正文' })
    await seedUsage(home, {
      甲伞形: { createdAt: new Date().toISOString(), state: 'active' },
      乙技能: { createdAt: new Date().toISOString(), state: 'active' },
      丙技能: { createdAt: new Date().toISOString(), state: 'active' },
    })
    const aHash = sha256(await readFile(join(aDir, 'SKILL.md'), 'utf8'))
    const cHash = sha256(await readFile(join(root, '丙技能', 'SKILL.md'), 'utf8'))
    // 真实缺陷形态：plan1 把乙并进甲；plan2 再把甲并进丙。若不放行集合，甲会被隐藏，
    // 而丙的正文是模型按合并前的甲写的——乙的内容随甲一起从模型视野消失。
    const plan = {
      action: 'merge',
      plans: [
        { umbrella: '甲伞形', baseHash: aHash, absorb: ['乙技能'], description: 'd1', body: '甲被合并后的正文', rationale: 'r1' },
        { umbrella: '丙技能', baseHash: cHash, absorb: ['甲伞形'], description: 'd2', body: '丙的正文', rationale: 'r2' },
      ],
    }
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('```json\n' + JSON.stringify(plan) + '\n```'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ curatorMergeEnabled: true, curatorMergeMaxClusters: 2 }, services)
    await new Promise((r) => setTimeout(r, 30))
    const res = fakeRes()
    await t.routes[0].handler(postReq('/hermes-loop/api/curator/merge/run'), res)
    const applied = JSON.parse(res.body).report.applied
    assert.equal(applied[0].result, 'merged')
    assert.equal(applied[1].result, 'refused')
    assert.equal(applied[1].reason, 'nothing-consolidatable-to-absorb')
    // 甲（本轮伞形）必须仍然可见：被隐藏就等于乙的内容从模型视野消失
    const aRaw = await readFile(join(aDir, 'SKILL.md'), 'utf8')
    assert.match(aRaw, /甲被合并后的正文/)
    assert.doesNotMatch(aRaw, /disable-model-invocation/)
    // 乙被 plan1 吸收并搬进 .archive（技能列表不再显示）
    await assert.rejects(() => readFile(join(bDir, 'SKILL.md'), 'utf8'), /ENOENT/)
    assert.match(await readFile(join(root, '.archive', '乙技能', 'SKILL.md'), 'utf8'), /disable-model-invocation/)
  })
})

test('整理：文件已被隐藏（disable-model-invocation）的技能不能当伞形', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    const hiddenDir = await writeSkill(root, '隐藏技能', { description: '隐藏说明', body: '隐藏正文', hidden: true })
    await writeSkill(root, '丁技能', { description: '丁说明', body: '丁正文' })
    await writeSkill(root, '戊技能', { description: '戊说明', body: '戊正文' })
    await seedUsage(home, {
      隐藏技能: { createdAt: new Date().toISOString(), state: 'active' }, // 记录是 active，但文件已隐藏
      丁技能: { createdAt: new Date().toISOString(), state: 'active' },
      戊技能: { createdAt: new Date().toISOString(), state: 'active' },
    })
    const plan = {
      action: 'merge',
      plans: [{ umbrella: '隐藏技能', baseHash: sha256(await readFile(join(hiddenDir, 'SKILL.md'), 'utf8')), absorb: ['丁技能'], description: 'd', body: 'b', rationale: 'r' }],
    }
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('```json\n' + JSON.stringify(plan) + '\n```'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ curatorMergeEnabled: true }, services)
    await new Promise((r) => setTimeout(r, 30))
    const res = fakeRes()
    await t.routes[0].handler(postReq('/hermes-loop/api/curator/merge/run'), res)
    const applied = JSON.parse(res.body).report.applied
    assert.equal(applied[0].result, 'refused')
    assert.equal(applied[0].reason, 'umbrella-not-consolidatable')
  })
})


test('审计：review-inputs-partial 只记真正被截断注入的 suspect（R4 nit 回归）', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    await writeSkill(root, '短技能', { description: '短技能说明', body: '短正文' })
    await writeSkill(root, '长技能', { description: '长技能说明', body: '长'.repeat(9000) })
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('```json\n{"action":"nothing"}\n```'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only', suspectsTopN: 3 }, services)
    // 转写同时提到两个技能 → 两个都进 suspect，其中长技能被截断注入
    const session = { id: 'sess-partial', header: { cwd: home }, deriveMessages: () => [{ role: 'user', content: '短技能 和 长技能 都看看' }] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 120))
    const ledger = (await readFile(join(home, 'hermes-loop', 'activity.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    const inputs = ledger.find((e) => e.event === 'review-inputs')
    assert.deepEqual(inputs.suspects.sort(), ['短技能', '长技能'].sort(), '两个都该进 suspect')
    const partial = ledger.find((e) => e.event === 'review-inputs-partial')
    assert.ok(partial !== undefined, '截断注入应留一条审计')
    assert.deepEqual(partial.partial, ['长技能'], '只记截断的那个，不能把未截断的也算进去')
  })
})

test('总开关：插件 enabled=false 时，整理与巡检的手动入口都返回 plugin-disabled', async () => {
  await withHome(async (home) => {
    await writeSkill(join(home, 'skills'), '甲技能', { description: '甲', body: '甲正文' })
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('{"action":"nothing"}'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ enabled: false, curatorMergeEnabled: true }, services)
    await new Promise((r) => setTimeout(r, 30))
    const mergeRes = fakeRes()
    await t.routes[0].handler(postReq('/hermes-loop/api/curator/merge/run'), mergeRes)
    assert.equal(JSON.parse(mergeRes.body).report.skipped, 'plugin-disabled')
    const curatorRes = fakeRes()
    await t.routes[0].handler(postReq('/hermes-loop/api/curator/run'), curatorRes)
    assert.equal(JSON.parse(curatorRes.body).report.skipped, 'plugin-disabled')
  })
})


test('墓碑：已并入的技能不进 suspect 全文注入，只出现在清单标注里（承重过滤）', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    await writeSkill(root, '伞形技能', { description: '伞形说明', body: '伞形正文' })
    // 墓碑文件仍是可见态（边界：部分失败/手改），但记录写着已并入
    await writeSkill(root, '旧碎片', { description: '旧碎片说明', body: '旧碎片正文', hidden: true })
    await seedUsage(home, {
      '伞形技能': { createdAt: new Date().toISOString(), state: 'active' },
      '旧碎片': { createdAt: new Date().toISOString(), state: 'archived', absorbedInto: '伞形技能' },
    })
    const services = {
      agents: {
        create: async () => {
          const agent = fakeAgent('```json\n{"action":"nothing"}\n```')
          const followup = agent.followup
          agent.followup = (m) => { services.lastPrompt = JSON.stringify(m); followup(m) }
          return { agent, dispose: async () => {} }
        },
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'log-only', suspectsTopN: 3 }, services)
    await waitFor(async () => {
      await readFile(join(home, 'skills', '.archive', '旧碎片', 'SKILL.md'), 'utf8')
      return true
    })
    const session = { id: 'sess-tomb-suspect', header: { cwd: home }, deriveMessages: () => [{ role: 'user', content: '旧碎片 这事 伞形技能' }] }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 150))
    const ledger = (await readFile(join(home, 'hermes-loop', 'activity.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    const inputs = ledger.find((e) => e.event === 'review-inputs')
    assert.equal(inputs.absorbedCatalog, 1, '清单里应记录到一条墓碑')
    assert.ok(!(inputs.suspects || []).includes('旧碎片'), '墓碑不参与 suspect 全文注入')
    assert.ok(services.lastPrompt.includes('旧碎片'), '但它要在清单里作为标注出现')
    assert.match(services.lastPrompt, /已并入「伞形技能」/)
  })
})

test('renderAbsorbedLine：占位符全替换（含 {state}），描述里的 $ 不被当成替换模式', () => {
  const { renderAbsorbedLine } = plugin.__internals
  const template = '- {name}: {desc}（已并入「{into}」{state}…请先 skill_open 打开「{into}」）'
  const out = renderAbsorbedLine(template, {
    name: '甲', description: "含 $& 与 $' 的描述", into: '伞形', hidden: false,
  }, '（当前仍可见）')
  assert.ok(!/\{(name|desc|into|state)\}/.test(out), '模板占位符必须全部替换')
  assert.equal(out.split('「伞形」').length - 1, 2, '两处都应替换成真实伞形名')
  assert.ok(out.includes('（当前仍可见）'), '可见态要如实标注')
  assert.ok(out.includes("含 $& 与 $' 的描述"), '描述原样保留，不被替换模式解释')
  const hiddenOut = renderAbsorbedLine(template, { name: '乙', description: 'd', into: '伞形', hidden: true }, '（不应出现）')
  assert.ok(!hiddenOut.includes('不应出现'), '隐藏态不应插入可见提示')
})

test('git：目录属主与运行用户不一致时仍能建库提交（R4 生产缺陷回归）', { skip: typeof process.getuid !== 'function' || process.getuid() !== 0 ? '需要 root 才能模拟属主差异' : false }, async () => {
  const root = await tempRoot()
  try {
    await writeSkill(root, 'alpha', { body: '一' })
    // 模拟本机实况：技能目录属主 1001，进程以 root 运行
    const { execFileSync } = require('node:child_process')
    execFileSync('chown', ['-R', '1001:1001', root])
    const repo = await ensureSkillsRepo(root)
    assert.equal(repo.ok, true, `建库失败：${repo.error}`)
    const commit = await commitSkills(root, 'hermes-loop: 属主不一致回归')
    assert.equal(commit.committed, true, `提交失败：${commit.error}`)
    assert.match(commit.sha || '', /^[0-9a-f]{7,}$/)
    const log = execFileSync('git', ['-c', `safe.directory=${root}`, '-C', root, 'log', '--oneline'], { encoding: 'utf8' })
    assert.match(log, /属主不一致回归/)
    // 生产组合再加一层：符号链接指向属主不一致的目录（N2 回归）
    const linkParent = await tempRoot()
    const link = join(linkParent, 'owner-link')
    const { symlinkSync } = require('node:fs')
    try {
      symlinkSync(root, link, 'dir')
      const linkRepo = await ensureSkillsRepo(link)
      assert.equal(linkRepo.ok, true, `属主+符号链接下建库失败：${linkRepo.error}`)
      // 经链接再改一处，确保这次提交有内容可提交（上一段已提交过基线）
      await writeSkill(root, 'gamma', { body: '三' })
      const linkCommit = await commitSkills(link, 'hermes-loop: 属主+符号链接回归')
      assert.equal(linkCommit.committed, true, `属主+符号链接下提交失败：${linkCommit.error}`)
    } finally { await rm(link, { force: true }); await rm(linkParent, { recursive: true, force: true }) }
  } finally { await rm(root, { recursive: true, force: true }) }
})


test('墓碑已归档：打开器读不到、patch 被拒（v0.8 语义，取代 v0.7 的"可读后 patch"）', async () => {
  await withHome(async (home) => {
    await writeSkill(join(home, 'skills'), '伞形技能', { description: '伞形说明', body: '伞形正文' })
    const tomb = await writeSkill(join(home, 'skills'), '旧碎片', { description: '旧碎片说明', body: '旧碎片正文', hidden: true })
    await seedUsage(home, {
      '伞形技能': { createdAt: new Date().toISOString(), state: 'active' },
      '旧碎片': { createdAt: new Date().toISOString(), state: 'archived', absorbedInto: '伞形技能' },
    })
    const baseHash = sha256(await readFile(join(tomb, 'SKILL.md'), 'utf8'))
    const registered = []
    const openerErrors = []
    const notices = []
    const services = {
      agents: {
        create: async (opts) => {
          opts.setup({ tools: { restrict() {}, register(tool) { registered.push(tool) } } })
          if (registered.length > 0) {
            try { await registered[0].execute({ name: '旧碎片' }) } catch (e) { openerErrors.push(String(e && e.message || e)) }
          }
          const agent = fakeAgent('```json\n' + JSON.stringify({
            action: 'patch', skill: '旧碎片', body: '补进墓碑的新正文', baseHash, baseDescription: '旧碎片说明',
          }) + '\n```')
          return { agent, dispose: async () => {} }
        },
      },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ turnInterval: 1, cooldownMinutes: 0, mode: 'auto' }, services)
    // 等启动对账把它搬进 .archive：之后打开器按名字再也读不到
    const archived = await waitFor(async () => {
      await readFile(join(home, 'skills', '.archive', '旧碎片', 'SKILL.md'), 'utf8')
      return true
    })
    assert.equal(archived, true, '已并入的遗留目录应被对账搬进 .archive')
    const session = {
      id: 'sess-tomb-patch',
      header: { cwd: home },
      deriveMessages: () => [{ role: 'user', content: '无关内容 zzz' }],
      append: (_type, message) => { notices.push(message.content?.[0]?.text || '') },
    }
    t.fire(session, completedTurn)
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(registered.length, 1, '复盘 agent 必须拿到只读打开器')
    assert.ok(openerErrors.length > 0, '打开器读归档里的墓碑应当报错（不可见、不可改）')
    // 正文没有被改：patch 在"没读过"守卫处被拒
    assert.doesNotMatch(await readFile(join(home, 'skills', '.archive', '旧碎片', 'SKILL.md'), 'utf8'), /补进墓碑的新正文/)
    assert.ok([...t.infos, ...t.warns].some((m) => m.includes('never read')), [...t.infos, ...t.warns].join('|'))
    const ledger = (await readFile(join(home, 'hermes-loop', 'activity.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(ledger.find((e) => e.event === 'write-tombstoned'), undefined, 'v0.8 起墓碑不可 patch，不该再有该审计')
  })
})

test('git：技能根经符号链接到达时仍能建库提交（R4 符号链接缺陷回归，非 root 可跑）', async () => {
  const real = await tempRoot()
  const linkParent = await tempRoot()
  const link = join(linkParent, 'skills-link')
  const { symlinkSync, realpathSync } = require('node:fs')
  try {
    await writeSkill(real, 'beta', { body: '二' })
    symlinkSync(real, link, 'dir')
    assert.equal(realpathSync(link), realpathSync(real))
    const repo = await ensureSkillsRepo(link)
    assert.equal(repo.ok, true, `符号链接下建库失败：${repo.error}`)
    const commit = await commitSkills(link, 'hermes-loop: 符号链接回归')
    assert.equal(commit.committed, true, `符号链接下提交失败：${commit.error}`)
  } finally {
    await rm(link, { force: true })
    await rm(real, { recursive: true, force: true })
    await rm(linkParent, { recursive: true, force: true })
  }
})


test('v0.8：恢复把技能从 .archive 搬回技能根目录并摘掉隐藏标记', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    const umbrellaDir = await writeSkill(root, '伞形技能', { description: '伞形说明', body: '伞形正文' })
    await writeSkill(root, '待并技能', { description: '待并说明', body: '待并正文' })
    await seedUsage(home, {
      '伞形技能': { createdAt: new Date().toISOString(), state: 'active' },
      '待并技能': { createdAt: new Date().toISOString(), state: 'active' },
    })
    const baseHash = sha256(await readFile(join(umbrellaDir, 'SKILL.md'), 'utf8'))
    const plan = {
      action: 'merge',
      plans: [{ umbrella: '伞形技能', baseHash, absorb: ['待并技能'], description: 'd', body: '合并正文', rationale: 'r' }],
    }
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('```json\n' + JSON.stringify(plan) + '\n```'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ curatorMergeEnabled: true }, services)
    await new Promise((r) => setTimeout(r, 30))
    await t.routes[0].handler(postReq('/hermes-loop/api/curator/merge/run'), fakeRes())
    // 合并后：根目录没有它，归档里有它
    await assert.rejects(() => readFile(join(root, '待并技能', 'SKILL.md'), 'utf8'), /ENOENT/)
    assert.match(await readFile(join(root, '.archive', '待并技能', 'SKILL.md'), 'utf8'), /disable-model-invocation: true/)
    // 恢复：搬回根目录 + 摘掉标记
    const restoreRes = fakeRes()
    await t.routes[0].handler(jsonPost('/hermes-loop/api/curator/restore', { name: '待并技能' }), restoreRes)
    const restored = JSON.parse(restoreRes.body)
    assert.equal(restored.ok, true, JSON.stringify(restored))
    const back = await readFile(join(root, '待并技能', 'SKILL.md'), 'utf8')
    assert.doesNotMatch(back, /disable-model-invocation/)
    assert.ok(back.includes('待并正文'))
  })
})

function jsonPost(url, body) {
  const req = new (require('node:events').EventEmitter)()
  req.method = 'POST'
  req.url = url
  const data = JSON.stringify(body)
  process.nextTick(() => { req.emit('data', Buffer.from(data)); req.emit('end') })
  return req
}


test('v0.8.1：归档目录已有同名副本时不覆盖，新的归档改用带时间戳的冲突目录', async () => {
  const root = await tempRoot()
  try {
    const dir = await writeSkill(root, 'umbrella', { body: '老正文' })
    await writeSkill(root, 'sib', { body: '被吸收正文' })
    // 预置一份旧的归档副本（模拟历史归档）
    await mkdir(join(root, '.archive', 'sib'), { recursive: true })
    await writeFile(join(root, '.archive', 'sib', 'SKILL.md'), '---\nname: "sib"\ndescription: "旧归档"\n---\n\n旧归档正文\n')
    await writeFile(join(root, '.archive', 'sib', 'notes.txt'), '历史附件\n')
    const baseHash = sha256(await readFile(join(dir, 'SKILL.md'), 'utf8'))
    const out = await applyMerge({
      umbrella: 'umbrella', absorb: ['sib'], description: 'd', body: '新正文', baseHash,
    }, { globalDir: root })
    assert.equal(out.result, 'merged')
    // 旧归档副本必须原样保留
    assert.equal(await readFile(join(root, '.archive', 'sib', 'notes.txt'), 'utf8'), '历史附件\n')
    assert.match(await readFile(join(root, '.archive', 'sib', 'SKILL.md'), 'utf8'), /旧归档正文/)
    // 新的归档落在带时间戳的目录里
    const { readdir } = require('node:fs/promises')
    const entries = await readdir(join(root, '.archive'))
    const conflictDir = entries.find((n) => n.startsWith('sib-') === true)
    assert.ok(conflictDir !== undefined, `应出现冲突目录，实际：${entries.join(',')}`)
    assert.match(await readFile(join(root, '.archive', conflictDir, 'SKILL.md'), 'utf8'), /被吸收正文/)
    assert.deepEqual(out.archived.map((a) => a.name), ['sib'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('v0.8.1：恢复时根目录已有同名技能 → 拒绝（409），两边都不动', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    await writeSkill(root, '旧技能', { description: '旧', body: '旧正文', hidden: true })
    await seedUsage(home, { '旧技能': { createdAt: new Date().toISOString(), state: 'archived', absorbedInto: '某伞形' } })
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('{"action":"nothing"}'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({}, services)
    await waitFor(async () => {
      await readFile(join(root, '.archive', '旧技能', 'SKILL.md'), 'utf8')
      return true
    })
    // 用户在插件之外重建了同名技能
    await writeSkill(root, '旧技能', { description: '新的', body: '用户新写的正文' })
    const res = fakeRes()
    await t.routes[0].handler(jsonPost('/hermes-loop/api/curator/restore', { name: '旧技能' }), res)
    assert.equal(res.statusCode, 409, res.body)
    assert.match(await readFile(join(root, '旧技能', 'SKILL.md'), 'utf8'), /用户新写的正文/)
    assert.match(await readFile(join(root, '.archive', '旧技能', 'SKILL.md'), 'utf8'), /旧正文/)
  })
})

test('v0.8.1：对账只搬"确实被隐藏过"的遗留目录；总开关关闭时不动盘', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    // ① 用户重建的同名技能（没有隐藏标记，记录里却有 absorbedInto）→ 释放记录，不搬
    await writeSkill(root, '重建技能', { description: 'd', body: '用户正文' })
    // ② 总开关关闭时，即使是被隐藏过的遗留目录也不搬
    await writeSkill(root, '遗留技能', { description: 'd', body: '旧正文', hidden: true })
    await seedUsage(home, {
      重建技能: { createdAt: new Date().toISOString(), state: 'archived', absorbedInto: '甲伞形' },
      遗留技能: { createdAt: new Date().toISOString(), state: 'archived', absorbedInto: '甲伞形' },
    })
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('{"action":"nothing"}'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ enabled: false }, services)
    void t
    await new Promise((r) => setTimeout(r, 400)) // 总开关关闭时对账直接返回：给足时间后再断言"没搬"
    // 总开关关闭：两个都留在原地
    assert.match(await readFile(join(root, '遗留技能', 'SKILL.md'), 'utf8'), /旧正文/)
    assert.match(await readFile(join(root, '重建技能', 'SKILL.md'), 'utf8'), /用户正文/)
  })
})

test('v0.8.1：总开关开启时，未隐藏的同名重建技能被释放记录、不被搬走', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    await writeSkill(root, '重建技能', { description: 'd', body: '用户正文' })
    await seedUsage(home, { 重建技能: { createdAt: new Date().toISOString(), state: 'archived', absorbedInto: '甲伞形' } })
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('{"action":"nothing"}'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    setupPlugin({}, services)
    // 等对账真正处理过（记录被释放），再断言目录没被搬走
    const released = await waitFor(async () => {
      const usage = JSON.parse(await readFile(join(home, 'hermes-loop', 'usage.json'), 'utf8'))
      return usage.curator.skills['重建技能'] !== undefined && usage.curator.skills['重建技能'].absorbedInto === undefined
    })
    assert.equal(released, true, '对账应释放重建技能的吸收记录')
    const usageAfter = JSON.parse(await readFile(join(home, 'hermes-loop', 'usage.json'), 'utf8'))
    assert.equal(usageAfter.curator.skills['重建技能'].state, 'active', '释放后状态要复位成 active')
    assert.match(await readFile(join(root, '重建技能', 'SKILL.md'), 'utf8'), /用户正文/)
    let inArchive = true
    try { await readFile(join(root, '.archive', '重建技能', 'SKILL.md'), 'utf8') } catch { inArchive = false }
    assert.equal(inArchive, false, '没有隐藏标记的目录不能被对账搬走')
  })
})


test('v0.8.2：归档冲突后点恢复，搬回的是本次并进去的那一份（按 archivePath 定位）', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    const umbrellaDir = await writeSkill(root, '伞形技能', { description: '伞形说明', body: '伞形正文' })
    await writeSkill(root, '被并技能', { description: '被并说明', body: '本次被并的正文' })
    // 历史归档同名副本（旧内容）
    await mkdir(join(root, '.archive', '被并技能'), { recursive: true })
    await writeFile(join(root, '.archive', '被并技能', 'SKILL.md'), '---\nname: "被并技能"\ndescription: "旧归档"\n---\n\n历史旧副本\n')
    await seedUsage(home, {
      '伞形技能': { createdAt: new Date().toISOString(), state: 'active' },
      '被并技能': { createdAt: new Date().toISOString(), state: 'active' },
    })
    const baseHash = sha256(await readFile(join(umbrellaDir, 'SKILL.md'), 'utf8'))
    const plan = {
      action: 'merge',
      plans: [{ umbrella: '伞形技能', baseHash, absorb: ['被并技能'], description: 'd', body: '合并正文', rationale: 'r' }],
    }
    const services = {
      agents: { create: async () => ({ agent: fakeAgent('```json\n' + JSON.stringify(plan) + '\n```'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    }
    const t = setupPlugin({ curatorMergeEnabled: true }, services)
    await new Promise((r) => setTimeout(r, 30))
    await t.routes[0].handler(postReq('/hermes-loop/api/curator/merge/run'), fakeRes())
    // 冲突：历史归档保留，本次落在带时间戳目录
    assert.match(await readFile(join(root, '.archive', '被并技能', 'SKILL.md'), 'utf8'), /历史旧副本/)
    // 恢复：应搬回"本次被并"的那份，而不是历史旧副本
    const res = fakeRes()
    await t.routes[0].handler(jsonPost('/hermes-loop/api/curator/restore', { name: '被并技能' }), res)
    assert.equal(res.statusCode, 200, res.body)
    assert.match(await readFile(join(root, '被并技能', 'SKILL.md'), 'utf8'), /本次被并的正文/)
    assert.doesNotMatch(await readFile(join(root, '被并技能', 'SKILL.md'), 'utf8'), /历史旧副本/)
    // 历史归档仍在
    assert.match(await readFile(join(root, '.archive', '被并技能', 'SKILL.md'), 'utf8'), /历史旧副本/)
  })
})


test('v0.8.3：归档冲突 + 冷启动后恢复，仍搬回本次并进去的那一份（跨重启回归）', async () => {
  await withHome(async (home) => {
    const root = join(home, 'skills')
    const umbrellaDir = await writeSkill(root, '伞形技能', { description: '伞形说明', body: '伞形正文' })
    await writeSkill(root, '被并技能', { description: '被并说明', body: '本次被并的正文' })
    await mkdir(join(root, '.archive', '被并技能'), { recursive: true })
    await writeFile(join(root, '.archive', '被并技能', 'SKILL.md'), '---\nname: "被并技能"\ndescription: "旧归档"\n---\n\n历史旧副本\n')
    await seedUsage(home, {
      '伞形技能': { createdAt: new Date().toISOString(), state: 'active' },
      '被并技能': { createdAt: new Date().toISOString(), state: 'active' },
    })
    const baseHash = sha256(await readFile(join(umbrellaDir, 'SKILL.md'), 'utf8'))
    const plan = {
      action: 'merge',
      plans: [{ umbrella: '伞形技能', baseHash, absorb: ['被并技能'], description: 'd', body: '合并正文', rationale: 'r' }],
    }
    const mkServices = () => ({
      agents: { create: async () => ({ agent: fakeAgent('```json\n' + JSON.stringify(plan) + '\n```'), dispose: async () => {} }) },
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    })
    const first = setupPlugin({ curatorMergeEnabled: true }, mkServices())
    await new Promise((r) => setTimeout(r, 30))
    await first.routes[0].handler(postReq('/hermes-loop/api/curator/merge/run'), fakeRes())
    // 模拟重启：同一个 DSH_HOME 再起一个插件实例（触发启动对账）
    const second = setupPlugin({ curatorMergeEnabled: true }, mkServices())
    // 等启动对账真正跑过（可观测：usage.json 里该记录仍有 archivePath 且指向本次副本）
    const reconciled = await waitFor(async () => {
      const usage = JSON.parse(await readFile(join(home, 'hermes-loop', 'usage.json'), 'utf8'))
      const rec = usage.curator.skills['被并技能'] || {}
      return typeof rec.archivePath === 'string' && rec.archivePath.startsWith('.archive/被并技能-')
    })
    assert.equal(reconciled, true, '启动对账后记录里的 archivePath 仍应指向本次副本')
    const res = fakeRes()
    await second.routes[0].handler(jsonPost('/hermes-loop/api/curator/restore', { name: '被并技能' }), res)
    assert.equal(res.statusCode, 200, res.body)
    assert.match(await readFile(join(root, '被并技能', 'SKILL.md'), 'utf8'), /本次被并的正文/, '冷启动后恢复也必须拿本次副本')
    assert.match(await readFile(join(root, '.archive', '被并技能', 'SKILL.md'), 'utf8'), /历史旧副本/)
  })
})


test('安全约束：源码里不许出现"删除技能目录"的调用（只搬不删）', async () => {
  const src = await readFile(new URL('../src/index.js', import.meta.url), 'utf8')
  // 只允许删除 .archive 下的冲突副本；任何针对技能根目录/活目录的 rm 都视为越界
  const forbidden = [
    /rm\s*\(\s*join\(globalDir,\s*name\)/,
    /rm\s*\(\s*live\b/,
    /rm\s*\(\s*join\(root,\s*name\)/,
    /\bunlink\s*\(/,
  ]
  for (const pattern of forbidden) {
    assert.doesNotMatch(src, pattern, `源码出现删除技能目录的调用：${pattern}`)
  }
  // 搬走是唯一手段：确认归档确实用 rename
  assert.match(src, /fsP\.rename\(live,\s*dest\)|fsP\.rename\(join\(globalDir,\s*name\)/, '归档必须通过 rename 搬走')
})
