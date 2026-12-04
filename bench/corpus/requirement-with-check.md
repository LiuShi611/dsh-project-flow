---
checks:
  - req: 1
    cmd: "node --test test/csv.test.js"
    exit: 0
  - req: 2
    cmd: "npm run lint"
    exit: 0
---

# 需求

## 用户要求

1. CSV 转 Markdown 表格，引号内的逗号不算分隔
2. 代码要过 lint
