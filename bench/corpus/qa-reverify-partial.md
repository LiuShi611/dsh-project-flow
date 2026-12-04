---
verdict: "FAIL"
round: 2
issues:
  - id: Q-001
    severity: P0
    location: src/foo.ts:88
    claim: 任务书要求支持引号内的逗号，实际直接按逗号切了
    detect: node --test test/csv.test.js
    pass: 引号内逗号不被切开
    status: open
  - id: Q-002
    severity: P1
    location: README.md
    claim: 任务书要求写用法，实际没写
    detect: npm run lint
    pass: README 里能找到「用法」
    status: closed
  - id: Q-003
    severity: P2
    location: src/foo.ts:12
    claim: 函数名和任务书里写的不一致
    detect: npm run lint
    pass: 没有命名相关的报错
    status: open
---

# 质检结论：FAIL（第 2 轮）

Q-002 关了。Q-001 还在，Q-003 还在。
