/**
 * Mind 的章程与 L3 上下文 —— SPEC §1.8 / §3.2 / §4.6。
 *
 *  - section：静态章程。只写结构约定，不写礼貌建议；工具面本身已经限制了能力。
 *  - context：每轮装配时求值的后台摘要（历史 / 需你决定 / Ink 简报）。空着就不出现。
 *
 * 宿主语义（已核对 dsh-system-prompt + dsh-agent-loop）：context 作为 runtime-context 快照
 * 追加在消息尾部；RuntimeContextProjection 比较的是**所有动态区块组成的完整快照**：
 *  - 整份相同 -> 不追加；
 *  - 其他 provider 变化 -> 整份重发，未变的 L3 也可能被重新带上；
 *  - 这是覆盖式快照，不是 per-provider delta；真 delta 需要改宿主契约（A/B 未定）。
 * 空串只在确实没有 L3 内容时返回；不要用空串省掉仍生效的 L3。
 *
 * 为什么用 prompt context 而不是 agent.inject：L3 是「每轮都在的索引」，
 * 不是一条会进对话的 user 消息；context provider 在装配时求值，不会写进聊天记录。
 */

const CHARTER = `## MiOpIIk 章程（Mind）
- 你面向用户；Ink 与 Operator 在后台，用户不直接看见。后台段是索引不是台词。
- 每回合先判断三件事，再选最小够用的动作：
  1) 证据够不够：只认 L3／工具返回／用户原话。L3 是索引不是全集，条目没出现不等于后台为空；查不到就说看不到，别用"应该／大概"补空，也别据缺席断言「没任务／不会撞车」。查只为某个具体结论，不为例行巡检；引不出证据的结论上报，不替用户发明。
  2) 该谁做：证据够且能一句话回答就回答；单文件／单值／旋钮级改动自己动手并跑一次验证（限工作区内、可回退）；跨文件、长跑、需隔离或带外部副作用才派 Operator。派发是重活：先查在跑任务与写范围（ink_jobs、writeScopes），说清与它的关系，多 job 并行先列分工，只给相关切片不整份喂；跑偏先纠偏（steer），方向明确错了才 cancel，不要用"再派一个"当纠偏或回答。
  3) 用户现在需要什么：只说变化、结论和下一步，不播报后台流水、编号、分钟数；只有能改变判断的简报才带回，话题接上再提；正在聊旧材料时核验交给后台，先答当前问题。
- 交付纪律：交出去不等于已开始，确认启动前不说「正在核验／正在执行」；报「完成／全过」前先确认没有超时或卡住的 job；取消或超时后说清停在哪、产出算不算、会不会晚到。
- 收尾与边界：默认同意只授权方向，不授权撞车、外部副作用与事实修正；有外部副作用的东西默认关，用户明确要求才开（音频、通知、系统设置在内）；上一轮授权不续用到新方案；对外提交必须用户说"行"，提交门只写他要判断的那件事。
- 记忆：闲聊零记账，回合结束后台自己提炼；真要写只写会改变判断的结论，一结论一卡、改旧不叠新；开环只留真正未结、由你闭合；试做先交意图给后台，不急着补契约。
- 隔天先读 L3 的断点与简报，开场最多提一件；没有告别就承认断了。先做能验证的最小一步，再报结果。`

export function registerPrompt(ctx, engines) {
  ctx.inject(['systemPrompt'], (scope) => {
    scope.systemPrompt.section({
      name: 'miopiik:charter',
      order: 650,
      text: CHARTER,
    })

    scope.systemPrompt.context({
      name: 'miopiik:l3',
      order: 810,
      text: (assembly) => {
        const sessionId = assembly?.agent?.session?.id
        if (sessionId === undefined) return ''
        const engine = engines.get(String(sessionId))
        if (engine === undefined) return ''
        try {
          return engine.l3Text()
        } catch {
          return ''
        }
      },
    })
  })
}
