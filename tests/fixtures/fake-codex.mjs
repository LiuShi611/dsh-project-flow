/**
 * 假的 codex：输出一串预设的 JSONL，用来测解析链。
 *
 * 真 codex 要花钱、要联网、要几十秒。而适配器里真正容易错的是
 * 「事件怎么解、工具边界怎么配对、退出码怎么翻成 stopReason」——这些
 * 只要事件流一样就能验，不必真调模型。
 *
 * 剧本从环境变量 FAKE_CODEX_SCRIPT 读，取值：
 *   ok        正常一轮，带一次命令执行
 *   noturn    没有 turn.completed（模拟中途断线）
 *   fail      退出码 1
 *   hang      一直不说话（测超时/取消）
 */
const mode = process.env.FAKE_CODEX_SCRIPT ?? 'ok'

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

emit({ type: 'thread.started', thread_id: 'fake-thread' })
emit({ type: 'turn.started' })

if (mode === 'ok') {
  emit({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: '我来看一下工作目录。' } })
  emit({
    type: 'item.started',
    item: {
      id: 'i1',
      type: 'command_execution',
      command: 'echo hi',
      aggregated_output: '',
      exit_code: null,
      status: 'in_progress',
    },
  })
  // 故意中间停一会儿：真 codex 跑命令就是这个节奏，这里要验的是
  // 「命令已经 started、还没 completed」这段时间能不能被认出来。
  setTimeout(() => {
    emit({
      type: 'item.completed',
      item: {
        id: 'i1',
        type: 'command_execution',
        command: 'echo hi',
        aggregated_output: 'hi\n',
        exit_code: 0,
        status: 'completed',
      },
    })
    emit({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: '做完了，hello.txt 里写的是 ok。' } })
    emit({ type: 'turn.completed', usage: { input_tokens: 1000, output_tokens: 50, cached_input_tokens: 200 } })
    process.exit(0)
  }, 120)
} else if (mode === 'noturn') {
  emit({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: '说到一半' } })
  process.exit(0)
} else if (mode === 'fail') {
  process.stderr.write('something went wrong\n')
  process.exit(1)
} else if (mode === 'hang') {
  // 什么都不发，等被杀
  setInterval(() => {}, 1000)
}
