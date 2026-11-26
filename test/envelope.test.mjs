// hermes-loop 修复回归测试：用真实校验器 validateStoredEvents 验证消息信封
// ① 证伪对照：旧裸载荷（缺 role）必须被拒收（复现原故障）
// ② 修复验证：createUserMessage 完整信封必须通过校验
// ③ 插件源码加载自检：模块能 require、makeUserMessage 兜底可用
import { zstdDecompressSync } from 'node:zlib'
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'

const req = createRequire('/data/profiles/web/node_modules/@weibaohui/hermes-loop/src/index.js')
const { validateStoredEvents } = req('@deepseek-ai/dsh-session-persistence')
const llm = req('@deepseek-ai/dsh-llm')

let pass = 0, fail = 0
const t = (name, fn) => {
  try { fn(); console.log('PASS', name); pass++ } catch (e) { console.log('FAIL', name, '|', e.message); fail++ }
}

// ① 证伪：旧写法（裸载荷，即修复前的插件行为）——必须被校验器拒收
const oldEvent = { type: 'user/message', seq: 9, time: Date.now(), surfaceOp: 'append', data: { content: [{ type: 'text', text: 'prompt' }], source: { kind: 'user' } } }
t('旧裸载荷被拒收（复现原故障）', () => {
  try {
    validateStoredEvents({ id: 't' }, [oldEvent], undefined)
  } catch (e) {
    if (e.name === 'SessionPersistenceCorruptionError') return
    throw e
  }
  throw new Error('旧载荷竟然通过了校验——测试失效')
})

// ② 修复：createUserMessage 完整信封——必须通过
const fixedEvent = { type: 'user/message', seq: 9, time: Date.now(), surfaceOp: 'append', data: llm.createUserMessage({ content: [{ type: 'text', text: 'prompt' }], source: { kind: 'user' } }) }
t('完整信封通过真实校验器', () => {
  validateStoredEvents({ id: 't' }, [fixedEvent], undefined)
})

// ③ 兜底信封（dsh-llm 加载失败时的内联构造）——必须通过
const fallbackEvent = { type: 'user/message', seq: 9, time: Date.now(), surfaceOp: 'append', data: { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'prompt' }], source: { kind: 'user' } } }
t('兜底内联信封通过真实校验器', () => {
  validateStoredEvents({ id: 't' }, [fallbackEvent], undefined)
})

// ④ 插件源码加载自检 + 通知信封（makeUserMessage 包 plugin 来源）
t('插件源码 require 自检', () => {
  const plugin = req('/data/plugins/hermes-loop-src/src/index.js')
  if (typeof plugin.apply !== 'function') throw new Error('插件模块加载异常')
})
const noticeEvent = { type: 'user/message', seq: 0, time: Date.now(), surfaceOp: 'append', data: llm.createUserMessage({ content: [{ type: 'text', text: '结论回显' }], source: { kind: 'plugin', plugin: 'hermes-loop', form: 'notice', summary: 'x' } }) }
t('通知消息信封通过真实校验器', () => {
  validateStoredEvents({ id: 't' }, [noticeEvent], undefined)
})

// ⑤ 真实坏会话样本的坏事件确实卡在校验（对原故障的直接复现）
// 存量坏会话被隔离/清理后本用例跳过（样本文件不再存在），不算失败
const BAD_SAMPLE = '/data/sessions/--root-home--/hermes-loop-review-09aa63ae-1455-46e3-898f-624cdd68c5a2/session.v4.jsonl.zstd'
t('真实坏会话整链被拒收（直接复现）', () => {
  if (!existsSync(BAD_SAMPLE)) { console.log('  （样本已清理，跳过）'); return }
  const lines = zstdDecompressSync(readFileSync(BAD_SAMPLE)).toString().split('\n').filter(Boolean)
  const events = lines.map(l => JSON.parse(l)).filter(e => typeof e.seq === 'number')
  try {
    validateStoredEvents({ id: 'x' }, events, undefined)
  } catch (e) {
    if (e.name === 'SessionPersistenceCorruptionError') return
    throw e
  }
  throw new Error('坏会话竟然通过——测试失效')
})

console.log(`\n结果: ${pass} 过 / ${fail} 挂`)
process.exit(fail === 0 ? 0 : 1)
