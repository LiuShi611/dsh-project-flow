---
verdict: "FAIL"
round: 1
issues:
  - id: Q-001
    severity: P0
    location: src/foo.ts:88
    claim: 任务书要求支持引号内的逗号，实际直接按逗号切了
    evidence: 见 diff 第 88 行
    detect: node --test test/csv.test.js
    pass: 引号内逗号不被切开
    status: open
  - id: Q-002
    severity: P1
    location: 缺失：README.md 的用法一节
    claim: 任务书要求写用法，实际没写
    evidence: README 只有一句标题
    detect: node -e "process.exit(require('fs').readFileSync('README.md','utf8').includes('用法')?0:1)"
    pass: README 里能找到「用法」
    status: open
  - id: Q-003
    severity: P2
    location: src/foo.ts:12
    claim: 函数名和任务书里写的不一致，调用方会找不到
    evidence: 任务书写 toMarkdown，实现是 convert
    detect: npm run lint
    pass: 没有命名相关的报错
    status: open
---

# 质检结论：FAIL

三条，都不影响构建，但都不是任务书要的样子。
