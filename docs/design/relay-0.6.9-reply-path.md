# relay 0.6.9 设计稿：真回程（Relay-Msg-Id ＋ In-Reply-To）

状态：**设计稿，未落码、未开实现分支、未改装机副本**。0.6.8 处在观察期，本稿只报主人拍板。
基线：本稿挂在 `master` @ `49b34a1`（按派单卡要求）；文中所有 `index.js` 行号指向 **`b9cb072`（0.6.8 Stage W 交件版本）**——0.6.8 尚未进 master，行号须在该 ref 上核，不在本分支 HEAD 上核。

---

## 0 结论先行

**本版做的是「约定＋台账解析」的回程，不是通道级回程。**

- 能做到：件内带 `Relay-Msg-Id` / `Reply-To: relay:<msgId>` / `Relay-Depth`；回件带 `In-Reply-To: <msgId>` 时 relay 查台账**把目标强制改回原发件会话**，忽略地址解析；查不到 id 照旧按地址投并记 `unknown-in-reply-to`；防环两条守卫只记不拒。
- 做不到（不改宿主就永远做不到，不写成能）：
  1. **不能自动把模型回复带回发件人**——宿主 `send/followup/steer/inject` 都不带返回地址（`index.js:971-972` 注释写死）；回程只在模型**主动写** `In-Reply-To` 时成立。
  2. **不能阻止模型把回信写到自己频道**——只能靠件内可见的凭据与动作句降低概率，取决于模型是否读。
  3. **不能保证原发件会话还在**——`sessionId` 会轮换（0.6.7 已证）；只能同时存 id＋地址，回复时二次解析，解不到降级。
  4. **不能强制外部 Agent 守格式**——豆包／WorkBuddy 不认 `In-Reply-To` 就没有回程，只能宽松解析。
  5. **`Reply-To`／`In-Reply-To` 都不是身份认证**——见 §7。

一句话：把「回信该投给谁」从「模型自己猜地址」变成「relay 按 id 查台账」；宿主不会因此长出返回通道。

## 1 现状取证（`b9cb072`）

| 事实 | 位置 |
| --- | --- |
| 单向投递的定性注释 | `index.js:971-972` |
| 提示段文案「本件是单向投递，没有回程；回信必须另投一次」 | `index.js:979` |
| `Reply-To` 来源：群地址 → `<Bot>@主身`；**主身地址 → 空串、整行省略** | `index.js:921-929`（`:919` 注释、`:925` `return ''`） |
| 提示段整块可由 `stripRelayNotice()` 剥离；`Reply-To:` 刻意放在块内第一行「与提醒文本同生同灭」 | `index.js:965-969`、`:911-914` |
| 件头只有 `From:` / `To:`（0.6.6 加 `Self-Addressed:`） | `buildIdentityHead()` `index.js:1180-1189` |
| 正文头行剥离只认 `From:` / `To:` | `IDENTITY_LINE_RE` `index.js:982` |
| `hash8` 幂等键输入 = `target\nsubject\ncleanBody\nkind` | `buildRelayToolFile()` `index.js:2181-2184` |
| 归档目录 = `deliveredRoot/<dirKeyOf(watchDir)>`（**目录指纹，不是内容指纹**） | `deliveredDirFor()` `index.js:626-627` |
| 0.6.8 观测在 `@` 闸之前 | 观测 `:1774`，闸 `:1778` |

> 更正起点里的一条：`delivered\<12 位>` 是 watch 目录指纹（`dirKeyOf`），不是件内容指纹。回程要的是内容指纹，必须新算 `msgId`，不能复用目录名。

## 2 设计

### 2.1 凭据放在提示段块内（不新增件头行）

```
<!-- relay-notice begin -->
Relay-Msg-Id: 9f2c1a3b40-1
Reply-To: relay:9f2c1a3b40-1（回信请带 In-Reply-To 用 relay_deliver 投该地址）
Relay-Depth: 0
提示：这条消息是发给你自己的（同一会话）。          ← 0.6.6 自指提示，位置不变
本件由 relay 投递。本件是单向投递，没有回程；回信必须另投一次。
<!-- relay-notice end -->
```

理由（三条，都可核）：
1. **回滚安全**：旧版 `stripRelayNotice()` 会把整块剥掉（`:911-914`），回滚后那些行不会以正文形式出现，`hash8`／`cleanBody` 与旧版一致；若放件头，旧版只认 `From:/To:`（`:982`），其余头行会残留进正文、污染 dedupe。
2. **同生同灭**：沿用 0.6.6 对 `Reply-To:` 的既有裁定（`:967-969`），凭据不能比提示活得久。
3. **不进幂等键**：`buildRelayToolFile()` 的 `hash8` 只用 `cleanBody`（`:2194-2196`），凭据在块内、块被 `stripRelayNotice` 剥掉，天然不影响去重。

代价（写明）：`replyNotice=false` 关掉提示段的件**没有回程**——凭据与提示同生同灭，这是口径不是缺陷。

### 2.2 `msgId` = 内容指纹 ＋ 投递序号（解 Q1 的撞 id 问题）

```
base     = sha256(`${target}\n${subject}\n${cleanBody}\n${kind}`).slice(0,10)     // 工具通道
base     = sha256(`${dirKeyOf(watchDir)}\n${relName}\n${contentHash(full)}`).slice(0,10)  // 文件通道
msgId    = `${base}-${seq}`        // seq = 该 base 在台账里已出现的次数 + 1
```

- **同内容多次投递不再同 id**：第一次 `…-1`，第二次 `…-2`。回程按 `msgId` 精确定位到「哪一次投递、发给谁」，不会因为「同内容后来又投给了别人」把回信投给错的人。这是本稿对「指纹当 id」那处雷的直接处置。
- 与既有 dedupe 的关系：内容相同且未被投递的件本来就会被现有 dedupe 拦下（`deduped=true` 不重新注入、不写新台账行），所以 `seq>1` 只出现在「同一内容确实又投了一次、且目标或时序不同」的场合。
- `seq` 只在台账里计数，不依赖时间；重启后从 `reply-index.jsonl` 读回继续。
- `base` 算不出（正文不可读）⇒ 不写凭据行，也不写「未知」（沿用 `:972` 的理由：写未知会被读成「有回程、地址待补」）。

### 2.3 台账 `reply-index.jsonl`

字段（一行一条，append-only）：

```json
{"at":"2026-11-25T13:00:00.000Z","msgId":"9f2c1a3b40-1","base":"9f2c1a3b40","seq":1,
 "dirKey":"…","relName":"relay-9f2c…md","channel":"tool|file","depth":0,
 "from":{"sessionId":"session-…","address":"DSH 插件组:QA","botName":"QA"},
 "to":{"sessionId":"session-…","address":"DSH 插件组:developer"},
 "inReplyTo":null,"outcome":"delivered"}
```

- **写入时机**：注入成功（`agent.followup` 返回、`takeDelivered` 之前）之后写 `outcome=delivered`；被 `@` 闸或既有闸拒的件写 `outcome=rejected:<code>` 但**不写 `from/to`**（未投的件没有可回目标，回应 Q3 与「别把未投的记成可回」）。
- **并发同一 `msgId`**：单进程内 `seq` 由内存计数＋台账读回保证单调；多进程/多实例各自 stateDir 各自台账，**跨实例回程不保证**（写明为已知限制，不假装支持）。
- **增长与轮转**：`REPLY_INDEX_MAX_BYTES = 512*1024`，与 `appendSourceWarn()`（`:1120`）同一截半写法（按行边界），不 fsync。512 KiB ≈ 1,700 条。

### 2.4 判定顺序（回件到达时）

1. 解析件内 `In-Reply-To:`（宽松：大小写不敏感、全角冒号、取首个 token、多行取第一行）。
2. 查台账取 `from`：
   - 命中 → 目标 = `from`；先按 `from.sessionId` 现解析，解不到再按 `from.address` 走地址解析；`depth = 父 depth + 1`。
   - 命中但与件内地址冲突 → **台账优先**，记 `WARN reply-target-override in-reply-to=<id> declared=<件内地址> actual=<台账身份>`（可核验行）。
   - 未命中 → 按地址投，记 `WARN unknown-in-reply-to in-reply-to=<token>`。
   - 命中但两侧都解不出 → 记 `WARN reply-target-unresolved msgId=<id>`，降级按地址投。
3. 防环守卫（只记不拒，见 §2.5）在**投递之后**判定，日志行带 `outcome`。

### 2.5 防环（存哪、怎么清）

- 计数存台账本身：同一 `msgId` 的回件行数＝已回次数；`depth` 取自父记录＋1。**不另建内存状态**，重启不丢。
- `depth > 2` ⇒ `WARN reply-loop-guard reason=depth msgId=… depth=3`，仍投。
- 同 `msgId` 已有 ≥1 条回件 ⇒ `WARN reply-loop-guard reason=replied msgId=…`，仍投。
- 清：随台账截半自然淘汰，不主动清（截半后老链的守卫失效，写明）。
- 与既有 dedupe 不互吃：dedupe 键是内容 `uniqueKey`，回程键是 `msgId`（含 seq），两套独立。

### 2.6 `resolveReplyTo()` 的洞（Q5）

- 现状：投主身的件没有 `Reply-To:` 行（`:925` `return ''`），因为插件拿不到「来源群」。
- 回程落地后**不再需要地址**：`Reply-To` 统一写 `relay:<msgId>`，与目标类型无关；地址只在「按地址投」时用。
- 旧函数保留供降级路径，`:919` 注释随之改写；**旧件没有该行时行为与 0.6.8 完全一致**（不补写、不反推、不猜）。

## 3 不改宿主坦白段（Q6 及边界）

- 回程成立的前提是「件真的被读到、且收件方愿意写 `In-Reply-To`」；**被投递闸拒掉的件不存在回程**，台账只记 `outcome=rejected:<code>`、不记 `from/to`。
- A 类外部目录（`C:\dsh-relay\wakeup|signals\workbuddy|doubao`）与本机分身直写的手写件：**没有 `msgId`，不可被回**。它们进现有 `no-exec-agent-id` 观测通道，不新造码；若回件 `In-Reply-To` 指向不存在的 id，落 `unknown-in-reply-to`，与 `no-exec-agent-id` 并列、不混算。
- 不新增宿主调用、不 patch 宿主、不读宿主内部字段（`sessionIdOfExec()` `:2212` 的取法不变）。

## 4 新增 WARN 码表（全部只观察，不改变投递结果）

| 码 | 触发 | 日志行 |
| --- | --- | --- |
| `unknown-in-reply-to` | `In-Reply-To` 查不到台账 | `watch-warn-source … reason=unknown-in-reply-to in-reply-to=<token>` |
| `reply-target-override` | 台账命中且与件内地址不同 | `… reason=reply-target-override declared=<地址> actual=<身份>` |
| `reply-target-unresolved` | 命中但 id 与地址都解不出 | `… reason=reply-target-unresolved msgId=<id>` |
| `reply-loop-guard` | `depth>2` 或同 id 已回过 | `… reason=reply-loop-guard why=depth|replied msgId=<id>` |
| `reply-index-write-failed` | 台账写失败 | `… reason=reply-index-write-failed err=<code>` |

## 5 判据（`[mock]` 八组：输入／期待日志行／通过条件）

| # | 输入件 | 期待日志行 | 通过条件 |
| --- | --- | --- | --- |
| ① 命中回程 | 父件已投（台账有 `…-1`）；子件 `In-Reply-To: …-1`，`To:` **故意写错目标** | `注入身份 … in-reply-to=…-1` | 子件投到**父件发件会话**，件内地址被忽略，`depth=1` |
| ② 未命中 | 子件 `In-Reply-To: deadbeef` | `reason=unknown-in-reply-to in-reply-to=deadbeef` | 按地址照投、原文未动、`rejected.json` 未新增 |
| ③ 地址与台账冲突 | 台账 `…-1` 属 A，子件地址写 B | `reason=reply-target-override declared=B actual=A` | 投给 A；冲突行可核验 |
| ④ 环守卫 | ①连回三次；②同 `…-1` 第二次回 | `reason=reply-loop-guard why=depth` / `why=replied` | 两件仍投、各只有一行守卫日志 |
| ⑤ 主身件 | 投 `<B>@主身` 的件 | — | 件内 `Reply-To: relay:<msgId>` 存在（不再空）；`resolveReplyTo()` 旧路径仍返回空串（兼容断言） |
| ⑥ 手写件无 msg-id | A 类目录手写件；再对它回件 | `reason=no-exec-agent-id`；回件 `unknown-in-reply-to` | 手写件不可被回；两码并列不混算 |
| ⑦ 迁移期旧件 | 台账为空时投新件 | `注入身份 …` | 新件带 `…-1`；旧件（无凭据）行为与 0.6.8 同 |
| ⑧ 回滚读旧数据 | 换回 0.6.8 包后读同一 watch 目录 | — | 旧版不读 `reply-index.jsonl`；提示段整块被 `stripRelayNotice` 剥掉，`hash8`／`cleanBody` 与 0.6.8 一致，无报错 |

`[static]`：行号在交件 HEAD 命中；`git diff --stat` 只含 `index.js` 新函数区＋`index.test.mjs`＋`package.json` version＋两份文档；`grep -n "followup\|inject\|steer" index.js` 与 `b9cb072` 同（证明未改宿主调用）。

`[live]`（装包后）：①真回程 A→B→A；②未知 id 只 WARN 照投；③深度 3 触发守卫仍投；④主身件有 `Reply-To: relay:<id>` 且回件能回发件会话。

## 6 迁移（Q7）

- **不回填、不双写**。理由：历史件没有发件会话台账，回填只能靠猜（`From:` 是件内自称、0.6.8 已证不可自证），猜错比没有更危险；上线后新件自动带 `msgId`，旧件按「无凭据」处理（不可被回，只记 `unknown-in-reply-to`）。
- 台账为空即从 `seq=1` 起算；不需要数据迁移脚本。

## 7 回滚（Q8）

- 一句话：**换回 0.6.8 包即可**，不需要删任何文件；`reply-index.jsonl`／`source-warn.jsonl` 留着不影响旧版（旧版不读）。
- 为什么不报错：凭据在提示段块内，旧版 `stripRelayNotice()` 整块剥离（`:911-914`），件头仍是 `From:`／`To:` 两行，`IDENTITY_LINE_RE`（`:982`）不变 ⇒ 正文、`hash8`、dedupe 与 0.6.8 一致。
- 代价：回滚期间新件不带回程凭据，回件一律 `unknown-in-reply-to`。

## 8 回程不是身份认证（必读）

`In-Reply-To` 与 `From:` 一样由发件方填写，**可伪造**。回程只回答「这条回信原本指哪次投递」，不回答「发信人是谁」：
- 台账命中的只是**投递记录**（`msgId` → 当时发件会话），不是发信人身份证明；
- 因此回程强制改目标**不构成越权**：改了也只是把件投回「那次投递的发件方」，与 0.6.8「来源不可自证」口径一致——**来源仍靠件内 `From:` 自觉，回程不提升任何可信度**；
- 伪造 `In-Reply-To` 的后果是「把件投给某个真实存在的发件方」，比按自由地址投**收窄**了可达面，不是扩大。

## 9 与 0.6.8 观察期的关系

- 不改 0.6.8 任何判据、码表、拒投行为、观察期口径；本稿要等观察期数据（≥72h、≥20 件）与主人拍板后才可能落码。
- 新增字段只在 0.6.9：`source-warn.jsonl` 允许新增 `inReplyTo`／`depth` 两字段（向前兼容，旧版读时忽略未知字段）。

## 10 不做 / 未决

- 不做：改宿主 API、动装机副本、publish/tag、自动回信、引第三方依赖、改 `relay.log` 既有行格式（只加 `in-reply-to=` 尾字段）。
- 未决（请拍）：①`depth` 上限 2 是否够；②`replyNotice=false` 的件放弃回程是否接受；③台账按 512 KiB 截半是否够（≈1,700 条）；④`seq` 撞号在多实例场景下不保证，是否需要集中式台账（建议不要）。

## 11 工作量

- 分支：本稿 `docs/relay-0.6.9-design`；落码另开 `feat/relay-0.6.9-reply-path`。
- 预估：`index.js` +150/−25；新函数 5 个（`computeMsgId`、`createReplyIndex`、`parseInReplyTo`、`resolveReplyTarget`、`judgeReplyGuard`）；改动调用点 4 处（`buildIdentityHead`／`buildRelayNotice`／`deliver`／`buildRelayToolFile`）；测试 +8 组。
