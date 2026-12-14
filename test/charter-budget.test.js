/**
 * 章程预算与结构守卫。
 * 背景：2026-12-14 章程从 2,317 字（18 行逐条规则）瘦身成方法论式三问流程。
 * 目标：不再回到「每条规则一句话」的膨胀；硬不变量必须在场。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'host', 'prompt.js'), 'utf8')

function charterText() {
  const match = source.match(/const CHARTER = `([\s\S]*?)`\n/u)
  assert.ok(match !== null, 'prompt.js 里找不到 CHARTER 模板串')
  return match[1]
}

test('章程预算：≤1,200 字、≤12 行，保持索引级长度', () => {
  const charter = charterText()
  assert.ok(charter.length <= 1200, `章程 ${charter.length} 字，超过 1,200 字上限`)
  assert.ok(charter.split('\n').length <= 12, `章程 ${charter.split('\n').length} 行，超过 12 行上限`)
})

test('章程是方法论结构：三问流程 + 收尾边界 + 记忆，不是逐条工具清单', () => {
  const charter = charterText()
  assert.match(charter, /1\) 证据/, '缺第 1 问：证据够不够')
  assert.match(charter, /2\) 该谁做/, '缺第 2 问：该谁做')
  assert.match(charter, /3\) 用户现在需要什么/, '缺第 3 问：用户现在需要什么')
  assert.match(charter, /收尾与边界/u)
  assert.match(charter, /记忆/u)
})

test('章程保留硬不变量：面向用户 / 证据 / 分级派发 / 纠偏 / 副作用 / 提交门 / 开环', () => {
  const charter = charterText()
  for (const needle of [
    '用户',
    'L3 是索引不是全集',
    'ink_jobs',
    'writeScopes',
    'steer',
    'cancel',
    '跨文件、长跑',
    '默认同意只授权方向',
    '有外部副作用的东西默认关',
    '对外提交必须用户说',
    '一结论一卡',
    '开环只留真正未结',
    '没有告别就承认断了',
  ]) {
    assert.ok(charter.includes(needle), `章程缺少硬不变量：${needle}`)
  }
})

test('章程不再重复工具用法清单（那些由 ink_* 描述承载）', () => {
  const charter = charterText()
  for (const stale of [
    'ink_branch', 'ink_inbox open', 'ink_recall', 'ink_commit', 'ink_epoch',
    'intent.agreed', '工具纪律：纯讨论零记账',
  ]) {
    assert.equal(charter.includes(stale), false, `章程还在写具体工具用法：${stale}，应交给工具描述`)
  }
})
