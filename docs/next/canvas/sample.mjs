// A synthetic discussion replayed through the real ledger, not a hand-written UI snapshot.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine } from '../../../host/engine.js'
import { openStore } from '../../../host/store.js'
import { parseConversationOutput } from '../../../host/converse.js'

export async function sample(run) {
  const dir = await mkdtemp(join(tmpdir(), 'ink-board-'))
  try {
    let now = Date.UTC(2026, 11, 18)
    const engine = new Engine({ sessionId: 'example', store: await openStore(dir,'example'), now: () => ++now })
    const empty = engine.backstageSnapshot()
    const say = async text => {
      await engine.observe({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
      await engine.queue
      return 'U-' + engine.state.observations.at(-1).seq
    }
    const first = await say('有人说设置完就不知道该点哪儿了。会不会是新手引导太复杂？')
    const second = await say('还有人说想先自己用一用，等上手了再邀请同事。')
    const third = await say('刚看了三份访谈和一段录屏。几个人都做完了设置，却在邀请同事那一页停住了。')
    const compile = data => {
      const utterances = engine.state.observations.map(e => ({ id: 'U-' + e.seq, role: e.kind, text: e.text }))
      const branches = engine.listBranches().map(b => ({ branch: b.id, inquiry: b.inquiry }))
      const parsed = parseConversationOutput(JSON.stringify(data), utterances, [], branches)
      if (!parsed) throw new Error('Invalid sample')
      return engine.applyConversationCompile(parsed)
    }
    for (const [label, question, ref, premise, decisionImpact] of [
      ['首次设置', '完成设置后，大家为什么停在了下一步？', first, '用户在设置后停住了。', '决定先精简设置，还是改下一步入口。'],
      ['邀请同事', '不打算立刻邀请同事的人，能找到跳过入口吗？', second, '有人想先独自试用。', '决定是否让单人试用成为默认选项。'],
    ]) {
      const branch = await engine.openBranch({ label, summary: question, premise, createdBy: 'ink' })
      await compile({ inquiry: { branch: branch.id, refs: [ref], question, decisionImpact, materials: ['unavailable.md'] } })
    }
    await compile({
      judgment: { branch: 'B-1', prior: '设置步骤可能太多，可以先简化流程。', evidence: '三份访谈和一段录屏中，用户都完成了设置，却停在邀请同事这一步。',
        change: '先让「独自试用」更容易找到，暂时保留原有设置步骤。', unknown: '样本很少，还不能确定其他人也遇到同样的困难。', verdict: 'refuted', refs: [third] },
      connection: { from: 'B-1', target: 'B-2', reason: '停在邀请页，可能与想先独自试用有关。还要验证入口是否容易找到。', refs: [second, third] },
    })
    return await run({ engine, dir, empty, first, second, third, compile })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
