# 信号件写件方协议（`.done` 单入口）

适用范围：所有向 relay watch 目录投 `.done` 信号件的写件方（执行方 Agent、脚本、人工）。
对应卡：CARD-DEDUPE-01 P1。本协议不改变 relay 行为，只约束「谁来写、怎么写」。

## 1. 唯一写入口

`.done` 只允许经由 `dsh-handoff-relay\tools\write-signal.mjs` 写入。

```
node tools/write-signal.mjs --channel <channel> --name <文件名> --title "<标题>" [--evidence "<依据>"] [--body <正文文件>]
```

写件方**不得**再用 `Set-Content`／`>`／`Out-File`／追加写入等方式直接落 `.done`。
理由（CARD-DEDUPE-01 实测）：两次事故都是同一路径被写两次——k1 投出后又新建同字节件（ctime 差 36 秒），k2 把原文件原位覆盖（ctime 不变、mtime 前移 42 分 37.8 秒）。协议文本挡不住手写，只有把写动作收进一个入口才可能机械拦住。

## 2. 一次性写，写前查两处

放行前按顺序检查：

1. **源目录**：`<signals-root>\<channel>\<name>` 已存在 ⇒ 拒绝（`REFUSED-EXISTS`，退出码 2），目标不动。
2. **已投副本**：`<delivered-root>\<dirKey>\<name>` 任一存在且 **sha256 与本次正文相同** ⇒ 拒绝（`REFUSED-DELIVERED`，退出码 3）。

**不查 `dedupe.json`**：执行方对 relay state 目录的读权限未经证实（CARD-DEDUPE-01 未证第 5 条），依赖它会把「有权读」当成前提。`delivered\` 副本与台账同源，能覆盖同一场景且只读即可。

## 3. 原子落盘

正文先写入同目录临时名 `.tmp-<pid>-<ts>`，再 `rename` 到目标名：

- 写中进程被 kill，最坏只留 `.tmp-*`，不会留半截 `.done`；
- 工具每次启动只清理 **mtime 早于 60 秒**的自己前缀（`.tmp-`）残留——无条件清理会删掉并发进程正在写的临时件，使其 `rename` 失败；
- 目标文件出现时内容已完整，relay 不会读到半截件。

### 3.1 默认正文形态（带写入口出处）

未传 `--body` 时，CLI 生成：

```
<标题>

- 写入入口：write-signal.mjs
- 写入时间：<ISO 8601，含时区，如 2026-12-03T04:30:00+08:00>
- 依据：<--evidence 的值，可选>

<!-- DONE -->
```

「写入入口／写入时间」两行是**取证锚点**：CARD-DEDUPE-01 判定写件方用的就是形态特征（settler 的 `signalBody` 固定含「完成时间」，手写件没有），带出处的件不会再被误判成手写件。传 `--body` 时以传入正文为准，CLI 不注入这两行。

## 4. 退出码与输出（唯一可核面）

| 退出码 | 输出首行 | 含义 |
| --- | --- | --- |
| 0 | `WROTE <path> <sha256>` | 落盘成功，`sha256` 为正文摘要 |
| 2 | `REFUSED-EXISTS <path> <sha256>` | 源目录已有同名件，目标未改动 |
| 3 | `REFUSED-DELIVERED <path> <sha256>` | 已投副本存在同 sha，未写 |
| 1 | `USAGE …` | 缺参数 |

另首行固定打印 `ROOTS signals=<…> delivered=<…>`，便于事后核对本次实际使用的根目录。

## 5. 路径与覆盖

- 默认 `signals-root`＝`C:\dsh-relay\signals`（watch 目录根）。
- 默认 `delivered-root`＝`%USERPROFILE%\.dsh\profiles\desktop\dsh-handoff-relay\delivered`（relay state 下的已投区；实测 `C:\dsh-relay\delivered` 不存在，故不以它为默认）。
- 两者都可用 `--signals-root`／`--delivered-root` 覆盖，自测用临时目录，避免污染线上信号目录。

## 6. 强制力从哪来（如实写）

文档本身没有强制力。当前只有三层：

1. **入口唯一**：写件方按本协议调用 CLI，`REFUSED-*` 是可核的失败面；
2. **验收判据**（CARD-DEDUPE-01 P1 卡面）：连跑两轮源目录无新增滞留件、`relay.log` 不再逐轮刷同一件、已投件在 `delivered\` 有副本且台账有行；
3. **事后抽查**：比对 `delivered\` 副本 ctime/sha 与台账，发现同路径二次写即回退到本协议。

「谁读这份协议」：写件方不会主动读 relay 仓的 docs。落地方式是把它挂到派单必读处（`relay-session-binding` skill 的写件节 + 派单模板一行指针），该文本由群 admin 审定后写入，不由本仓自行改。

## 7. 已知边界

- `REFUSED-DELIVERED` 只挡**字节完全相同**的重发；正文改一个字就会放行——这是有意的：改稿是合法行为，重复投同一份不是。
- 已投名的历史滞留件（如 `ch1-k1.done`）不属本协议管辖，由 CARD-DEDUPE-01 单独备份后移出。
- 本协议与 CLI **不进包**：`package.json` 的 `files`／`exports` 均不含 `tools/`，0.6.9 tgz 不受影响。
