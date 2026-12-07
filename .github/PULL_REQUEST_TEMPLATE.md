改了什么东西，一句话说清。不用写长。

## 为什么改

对应哪个 issue（`#12` 这样写），或者一句话说清动机。

## 改了什么

- 
- 

## 自检

- [ ] `npm test` 45 套全绿
- [ ] 改了判定逻辑（`gate.mjs` / `checks/` / `issues/` / `prompts/rules.mjs` / `watchdog.mjs`）的话，`npm run bench` 也全绿
- [ ] 新增文件进了 `package.json` 的 `files`
- [ ] 没有写死本机路径、用户名、临时目录
- [ ] 改了行为的话，CHANGELOG 加了一条（没改 version）

## 有没有改判定逻辑

**有 / 没有**（不确定的话，看 `gate.mjs`、`checks/`、`issues/`、`prompts/rules.mjs`、`watchdog.mjs` 这几个路径动没动）

改了的请说一下影响面：哪些情况下结论会变，是变严还是变松。

## 没做 / 做不了

有的话写在这里，别憋着等人问。