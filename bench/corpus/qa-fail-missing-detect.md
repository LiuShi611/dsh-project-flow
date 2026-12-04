---
verdict: "FAIL"
round: 1
issues:
  - id: Q-001
    severity: P0
    location: src/foo.ts:88
    claim: 有检测命令的一条
    detect: node --test test/csv.test.js
    pass: 全部通过
    status: open
  - id: Q-002
    severity: P1
    location: src/bar.ts:10
    claim: 这条没有检测命令——等于没定义，数得出来
    status: open
---

# 质检结论：FAIL

Q-002 缺 detect，这一轮该报「问题缺少可执行定义」。
