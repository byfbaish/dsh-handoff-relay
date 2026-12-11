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
| `Reply-To` 来源：群地址 → `<Bot>@主身`；**主身地址 → 空串、整行省略** | `index.js:908-916`（`:911` 群地址分支、`:912` `return ''`） |
| 提示段整块可由 `stripRelayNotice()` 剥离；`Reply-To:` 刻意放在块内第一行「与提醒文本同生同灭」 | `index.js:965-969`、`:911-914` |
| 件头只有 `From:` / `To:`（0.6.6 加 `Self-Addressed:`） | `buildIdentityHead()` `index.js:1180-1189` |
| 正文头行剥离只认 `From:` / `To:` | `IDENTITY_LINE_RE` `index.js:982` |
| `hash8` 幂等键输入 = `target\nsubject\ncleanBody\nkind` | `buildRelayToolFile()` `index.js:2181-2184` |
| 归档目录 = `deliveredRoot/<dirKeyOf(watchDir)>`（**目录指纹，不是内容指纹**） | `deliveredDirFor()` `index.js:626-627` |
| 0.6.8 观测在 `@` 闸之前 | 观测 `:1774`，闸 `:1778` |
| 判重主判据是内容哈希，30s 窗口只对「无摘要的旧条目」生效 | `dedupeVerdict()` `index.js:555-575`（`:563` 用 `DEDUPE_WINDOW_MS`，`:37`＝30000） |
| `@` 闸在 `deliver()` 内、按 watch 通道判定（目录尾段 `to-group` 或目标解析为群） | `channelRequiresMention()` `:1674-1682`，调用点 `:1778`，拒绝走 `rejectNoMention()` `:1705` |

> 更正起点里的一条：`delivered\<12 位>` 是 watch 目录指纹（`dirKeyOf`），不是件内容指纹。回程要的是内容指纹，必须新算 `msgId`，不能复用目录名。

## 2 设计

### 2.1 凭据放在提示段块内（不新增件头行）

```
<!-- relay-notice begin -->
Relay-Msg-Id: 9f2c1a3b40-m1x2y3z
Relay-Short-Id: relay-20261125-m1x2y3z
Reply-To: relay:9f2c1a3b40-m1x2y3z（回信请带 In-Reply-To 用 relay_deliver 投该地址）
Relay-Depth: 0
提示：这条消息是发给你自己的（同一会话）。          ← 0.6.6 自指提示，位置不变
本件由 relay 投递。回信请把上面的 Relay-Msg-Id 原样抄进 In-Reply-To，不要改大小写；也可用 Relay-Short-Id 指代。
<!-- relay-notice end -->
```

`replyNotice=false`（关掉提示段）的件没有这段，件尾只有一句改口后的文案（`index.js:979` 随落码一起换）：

```
本件未带回程凭据，回信按地址投。
```

- **动作句写死**（主身 11-25 要求，逐字）：`把上面的 Relay-Msg-Id 原样抄进 In-Reply-To，不要改大小写`——12 位 hash 靠模型照抄，抄错一位就丢回程，所以把「照抄」和「不改大小写」都写进句子里，别指望模型自觉。
- **短号是给人看的**：`Relay-Short-Id: relay-<YYYYMMDD>-<msgId 尾段>`（如 `relay-20261125-m1x2y3z`），台账两键都可查（§2.3）。**回程判定以 `msgId` 为准**；短号只作查找便利，查到多条即视为不确定，走失败安全（§2.4、§4 `ambiguous-short-id`），不猜。

理由（三条，都可核）：
1. **回滚安全**：旧版 `stripRelayNotice()` 会把整块剥掉（`:911-914`），回滚后那些行不会以正文形式出现，`hash8`／`cleanBody` 与旧版一致；若放件头，旧版只认 `From:/To:`（`:982`），其余头行会残留进正文、污染 dedupe。
2. **同生同灭**：沿用 0.6.6 对 `Reply-To:` 的既有裁定（`:967-969`），凭据不能比提示活得久。
3. **不进幂等键**：`buildRelayToolFile()` 的 `hash8` 只用 `cleanBody`（`:2194-2196`），凭据在块内、块被 `stripRelayNotice` 剥掉，天然不影响去重。

代价（写明）：`replyNotice=false` 关掉提示段的件**没有回程**——凭据与提示同生同灭，这是口径不是缺陷。

另一条必须写明的可达性：**文件通道的 `msgId` 只出现在注入给收件方的那段提示文本里**——`buildMessage()` `:1213-1230` 才追加提示段，源件与归档件（`takeDelivered` 移走的原文）都不含它。所以「事后从归档件反查 msgId」不成立，只能查台账或注入文本；设计里不许写成「件头／归档里能看到」。

### 2.2 `msgId` = 内容指纹 ＋ 投递时刻（解 D1 撞 id、D2 截半撞号）

```
base  = sha256(`${target}\n${subject}\n${cleanBody}\n${kind}`).slice(0,10)            // 工具通道
base  = sha256(`${dirKeyOf(watchDir)}\n${relName}\n${contentHash(full)}`).slice(0,10)  // 文件通道
msgId = `${base}-${t36(deliveredAtMs)}`      // t36 = Date.now().toString(36)
同进程、同 base、同毫秒的第二次投递：追加 `-2`、`-3`（进程内计数，单调）
写入前若台账已有同 msgId：顺延后缀（读到即避让），不覆盖既有行
```

- **id 不再从台账计数推导**（D2 的根因正是这个）：台账按行截半会淘汰老行，`seq` 若从「已出现次数」推，截半后就回落成 1，与历史上已投出的 `…-1` 撞号，回信会指向旧那次投递。改成「投递时刻」后，截半／重启／回滚三种扰动都不影响 id 生成——台账只负责「查目标」，不再参与「分 id」。
- 唯一性边界（写明，不假装更强）：同一 `stateDir` 单进程内单调；跨 `stateDir`／多实例不共享（沿用 §2.3 的已知限制）。时钟回拨叠加同 base 同毫秒的极端碰撞由「写入前查台账避让」兜住；台账若被人工删除，这层兜底失效，此时按 §2.4 第 4 步失败安全处理（不改道、照地址投、记 WARN）。
- **可核对**（分两支写死，避免自相矛盾）：①常态（无后缀）——`msgId` 尾段必须等于 `t36(台账行.at)`；②顺延（`-2`／`-3`…）——尾段去掉最后的 `-<n>` 后必须等于 `t36(at)`，且同一 `base` 下完整 `msgId` 不得重复。核对脚本按「先按尾段匹配 `^[0-9a-z]+(-[0-9]+)?$` 拆两段」实现；这是「可核对一致」，不是「可复算生成」，别写成前者。
- **同目标同字节重投不会产生第二个 id**——这是既有语义，不是本稿新增：`dedupeVerdict()` `index.js:555-575` 的主判据是 `contentHash`，同目录同字节、表里有摘要且内容一致即判重，**与 30 秒窗口无关**；`:563` 的 `DEDUPE_WINDOW_MS`（`:37`＝30000）只对「表里没存摘要的旧条目」生效。所以第 0 号判据的构造必须换目录（§5 ⓪），不能靠「等 30 秒再投」。
- 与 `hash8` 分工不同，不得混用：`hash8` 是**幂等键**（同内容同目标 ⇒ 同值，用于去重）；`msgId` 是**投递锚点**（同内容不同次投递 ⇒ 不同值，用于回程）。
- **人读短号** `shortId = relay-<YYYYMMDD>-<msgId 尾段>`，即日期 + 与该条 `msgId` 完全相同的尾段（`t36(deliveredAtMs)`，同毫秒冲突时同 `msgId` 一起顺延 `-2`）。例：`msgId = 9f2c1a3b40-m1x2y3z` ⇒ `shortId = relay-20261125-m1x2y3z`。
  唯一性**不依赖台账规模，也不依赖任何额外文件**：它直接继承 `msgId` 的生成时钟（§2.2 上一段），台账截半、清空、计数器文件在不在都影响不到它。**不设 `reply-seq.json` 一类的自增计数器**——自增一旦与「台账存量」或「某文件是否还在」耦合，就会出现 QA 指出的情形：计数器丢失 + 当日旧行被截半淘汰 ⇒ 短号重号且查表唯一命中 ⇒ 回程改到**错的人**（D2 同族，比断回程更坏）。唯一残余风险是系统时钟回拨到与某历史投递同一毫秒，此时写入前**避让台账内已存在短号**（撞则同 `msgId` 一起顺延并记 `reason=short-id-collision`）。同毫秒内两件若仍落到同一短号（顺延失败，或台账已淘汰那两行），按短号回信**必**落 `ambiguous-short-id`、失败安全不改道——这是设计上接受的兜底，不加判据。
  仍不把短号当锚点：**短号只用于查找，查到 ≠ 命中**——唯一一条才改道，0 条或多条都走失败安全（§2.4 第 3 步、§4 `ambiguous-short-id`）。回程判定永远以 `msgId` 为准；`msgId` 与短号同时出现时**以 `msgId` 为准**，短号只作兜底指代（两种写法并列时落码方不得自行选择优先级）。

### 2.3 台账 `reply-index.jsonl`

字段（一行一条，append-only）：

```json
{"at":"2026-11-25T13:00:00.000Z","msgId":"9f2c1a3b40-m1x2y3z","shortId":"relay-20261125-m1x2y3z","base":"9f2c1a3b40",
 "dirKey":"…","relName":"relay-9f2c…md","channel":"tool|file","depth":0,
 "from":{"sessionId":"session-…","address":"DSH 插件组:QA","botName":"QA"},
 "to":{"sessionId":"session-…","address":"DSH 插件组:developer"},
 "inReplyTo":null,"outcome":"delivered"}
```

- **只记 `delivered`**（D3／V7）：注入成功（`agent.followup` 返回、`takeDelivered` 之前）后写一行。**被任一闸拒掉的件不写台账**——`rejected.json` 与 `relay.log` 已有留痕，不重复；台账里出现「不可回的记录」本身就是缺陷。因此也不存在「被拒件是否消耗 id」这个问题：id 由投递时刻决定，被拒件根本没有 id。
- **落 `stateDir`**（D6）：`relayStateDir()` `index.js:313` ＝ `profileRootDir()/dsh-handoff-relay`；文件名 `reply-index.jsonl`；上限 `REPLY_INDEX_MAX_BYTES = 512 KiB`，按行边界截半，写法对齐 `appendSourceWarn()` `:1120`。**不写 watch 目录、不写仓库、不写 `AI-writer`**（0.6.8 staging 教训）。
- **截半只影响「查得到多远」**：查不到 ⇒ `unknown-in-reply-to` 照地址投（失败安全），绝不猜；截半不影响 id 生成（§2.2），也不会把回信导给错的人。
- **并发**：单进程内 id 单调；多实例各自 `stateDir` 各自台账，**跨实例回程不保证**（写明为已知限制）。
- **回滚**：旧版不读该文件；本版读不到文件或遇坏行，一律按「未命中」处理，不抛错、不阻塞投递。

### 2.4 判定顺序（D3／D4／D5 的落点；顺序本身就是要落码的口径）

回件到达 `deliver()`（`index.js:1574`）后按下列顺序走：

1. **既有去重先跑**（`:1577` `dedupeVerdict`）：同内容同目录照旧跳过——回程不改变去重语义。
2. **解析 `In-Reply-To`**：宽松匹配（大小写不敏感、全角冒号、取首个 token、多行取首行）。
3. **查台账，只认 `outcome=delivered` 且 `from` 完整**（D3）：
   - 命中（`msgId` 全等）⇒ 目标 = 台账里的 `from`；先按 `from.sessionId` 现解析，解不到再按 `from.address` 走地址解析；`depth = 父行 depth + 1`。
   - **按短号命中**：`In-Reply-To` 写成 `Relay-Short-Id`（或 `relay:<shortId>`，两者等价：`relay:` 前缀只剥一次，短号本身不再带 `relay:`）时按 `shortId` 查；**唯一一条**才按该行走（与 msgId 命中同规则）；查到 0 条或多条 ⇒ 走失败安全，记 `reply-warn reason=ambiguous-short-id short-id=<id> hits=<n>`。
   - 命中 id 但该行不是 delivered 或缺 `from`（理论上不出现，出现即数据损坏）⇒ 当未命中处理，记 `reason=reply-target-unresolved msgId=<id>`。
   - 未命中 ⇒ 按地址投原目标，记 `reason=unknown-in-reply-to in-reply-to=<token>`（V3：只观察，不动手）。
4. **失败安全**（裁定第 1 条的口径）：命中但 id 与地址都解不出 ⇒ 记 `reason=reply-target-unresolved msgId=<id>`，**不改道**、照地址投。
5. **改道后对最终目标重新过既有 `@` 闸**（D5）：闸函数与 0.6.8 同源（`checkMentionForRoom()`，调用点 `:1778`），**房间名取最终目标解析出的房间**（先按 `from.sessionId` 现解析取 `title`／房间，取不到再按 `from.address`）；三种情形写死：
   - 解析到房间（群目标）⇒ 用它重判，不通过 ⇒ `rejectNoMention(...)`，且**不写台账**；
   - 最终目标是主身／私聊（解析不到房间）⇒ 按 0.6.8 既有规则处理：该通道本就不需要 @，闸不适用，**不是**「跳过闸」的新机制；
   - 原通道需要 @、但最终目标解析不出房间 ⇒ **失败安全**：不改道、照原通道目标投、记 `reply-warn reason=reply-target-unresolved msgId=<id> room=unresolved`。
   回程不是免检通路。
6. **每次改道都落一行**（不只冲突时）：`reply-warn reason=target-override in-reply-to=<id> declared=<件内地址> actual=<台账身份> target=<最终目标会话 id>`。`declared` 与 `actual` 相同时也落，用来回答「这条为什么没投给该 watch 原定目标」。
7. 防环守卫在投递之后判定（§2.5），日志带 `why=depth|replied`。
8. 注入成功后写台账行（`outcome=delivered`）。

- **判据① 的构造据此自洽**：子件落 `to-group` 目录时，正文**必须带有效 @**（否则先被闸拒，用例看到的是 `NO_MENTION`＝假失败）；`To:` 故意写错目标，用来证明「改道只认台账」。改道后的目标若本身是群，第 5 步还要再过一次同一个 @ 判定。

### 2.5 防环（存哪、怎么清）

- 计数与深度**只认台账**：`depth` 一律 = 父行 `depth + 1`；件内 `Relay-Depth` 只作展示／调试，**任何判定都不读件内值**（D4：否则第三层回件自写 `Relay-Depth: 0` 就能绕过）。
- `depth > 2` ⇒ `WARN reply-loop-guard why=depth msgId=… depth=3`，仍投。
- 同 `msgId` 已有 ≥1 条回件行 ⇒ `WARN reply-loop-guard why=replied msgId=…`，仍投。
- 清：随台账截半自然淘汰；截半后老链守卫失效，但 **id 不会因此复用**（§2.2），所以失效只表现为少一条 WARN，不会投错人。
- 不另建内存状态，重启不丢；与既有 dedupe 不互吃（dedupe 键是内容 `uniqueKey`，回程键是 `msgId`）。

### 2.6 `resolveReplyTo()` 的洞（Q5）

- 现状：投主身的件没有 `Reply-To:` 行（`index.js:912` `return ''`），因为插件拿不到「来源群」。**这是既有事实，不是漏写**：它是回程链路里唯一一个「发件人地址不可解析」的形态，改它等于改约定，所以本节把期望写死。
- 0.6.9 的明确期望（三条，逐条可核）：
  1. 投主身的件，提示段块内**有** `Reply-To: relay:<msgId>`——值只由 `msgId` 决定，与目标类型无关；
  2. `resolveReplyTo()` **本身不改**，对主身地址仍返回空串（index.js:908-916，:912），现状空串样本原样保留作为基线断言（V6），只在「按地址降级」时才用它的返回值；
  3. 回件命中主身件的 `msgId` ⇒ 目标 = 台账里那次投递的会话，**不靠任何地址**；地址侧解不出只影响降级路径，不影响命中路径。
- 旧件（0.6.8 及以前、无凭据）**行为与 0.6.8 完全一致**：不补写、不反推、不猜，回件一律 `unknown-in-reply-to`。

## 3 不改宿主坦白段（Q6 及边界）

- **回程成不成，取决于对方模型肯不肯抄那个 id。** relay 能做的是：件内把 `Relay-Msg-Id` 摆成可直接复制的形态、`relay_deliver` 参数加 `inReplyTo`、查不到就 WARN。做不到的是「强制模型回信时带上」。因此验收只能验到「带上了就改道」「没带就照旧投」，**不能验「模型一定带」**；本稿任何地方都不写成「这样就堵住了」。
- 回程成立的前提是「件真的被读到、且收件方愿意写 `In-Reply-To`」；**被投递闸拒掉的件不存在回程**，台账**不写该件任何行**（只留 `rejected.json` 与 `relay.log` 的既有留痕，§2.3）。
- A 类外部目录（`C:\dsh-relay\wakeup|signals\workbuddy|doubao`）与本机分身直写的手写件：**没有 `msgId`，不可被回**。它们进现有 `no-exec-agent-id` 观测通道，不新造码；若回件 `In-Reply-To` 指向不存在的 id，落 `unknown-in-reply-to`，与 `no-exec-agent-id` 并列、不混算。
- 不新增宿主调用、不 patch 宿主、不读宿主内部字段（`sessionIdOfExec()` `:2212` 的取法不变）。

## 4 新增 WARN 码表（全部只观察，不改变投递结果；落新增行型 `reply-warn`，见 §9 第 1 条）

| 码 | 触发 | 日志行（`reply-warn …`） |
| --- | --- | --- |
| `unknown-in-reply-to` | `In-Reply-To` 查不到台账（或命中行不是 delivered） | `reply-warn reason=unknown-in-reply-to in-reply-to=<token>` |
| `target-override` | 台账命中（**每次改道都落**，不只地址冲突时） | `reply-warn reason=target-override in-reply-to=<id> declared=<件内地址> actual=<台账身份> target=<最终目标会话 id>` |
| `reply-target-unresolved` | 命中但 id 与地址都解不出 | `reply-warn reason=reply-target-unresolved msgId=<id>` |
| `reply-loop-guard` | `depth>2` 或同 id 已回过 | `reply-warn reason=reply-loop-guard why=depth|replied msgId=<id>` |
| `reply-index-write-failed` | 台账写失败 | `reply-warn reason=reply-index-write-failed err=<code>` |
| `ambiguous-short-id` | 按 `Relay-Short-Id` 查到 0 条或多条 | `reply-warn reason=ambiguous-short-id short-id=<id> hits=<n>` |
| `short-id-collision` | 派生短号与台账既有值相同（时钟回拨到同一毫秒），已顺延 | `reply-warn reason=short-id-collision short-id=<id> bumped=<new-id>` |

- 这六条是**新增行型**，不改 `tool-deliver`／`注入身份`／`watch-warn-source` 的既有字段与含义；`@` 闸拒绝仍走 0.6.8 既有行，不在这里重复。
- 报表侧影响：0.6.8 观察期报表只认既有行型，新增行型出现即分段（落码卡写明分段点，见 §9 第 1 条）。

## 5 判据（`[mock]` 十四组 ⓪–⑬：输入／期待日志行／通过条件）

| # | 输入件 | 期待日志行 | 通过条件 |
| --- | --- | --- | --- |
| ⓪ 同字节两次两个 id（**第 0 号判据**） | 同一份正文连投两次：先投 A、再投 B——**不同目标**（不同 `dir` ⇒ 不同 `uniqueKey`，dedupe 不拦）。构造参数写死：不改正文、不 sleep、不绕过 dedupe。**另**：同目标同字节再投一次（会被 dedupe 拦） | 两条投递各自的件内凭据段 `Relay-Msg-Id` 不同（取自注入文本，不是既有日志行）；被拦那次只有既有 `去重跳过` 行，**无** `reply-warn`、无新台账行 | 三件同时断言：①两个 msg-id 不同、各自回件回原发件不串；②被 dedupe 拦的那次**无新台账行、无新 id**；③对它的回信仍指**第一条**投递（收件人只见过一件） |
| ① 命中回程 | 父件已投（台账有该 msgId）；子件 `In-Reply-To: <msgId>`，`To:` **故意写错目标**；子件落 `to-group` 且正文**带有效 @**（否则先被闸拒＝假失败） | 只断言新增行型：`reply-warn reason=target-override … target=<最终目标会话 id>`（`注入身份` 行保持 0.6.8 原样，**不加** `in-reply-to=`） | 子件投到**父件发件会话**，件内地址被忽略，`depth=1`；`target=` 与台账原发件会话 id 逐字相同（V2） |
| ② 未命中 | 子件 `In-Reply-To: deadbeef` | `reply-warn reason=unknown-in-reply-to in-reply-to=deadbeef` | 按地址照投、原文未动、`rejected.json` 未新增 |
| ③ 地址与台账冲突 | 台账该 id 属 A，子件地址写 B | `reason=target-override … declared=B actual=A target=<A 的会话 id>` | 投给 A；行可核验，且**每次都落**（不冲突时也落） |
| ④ 环守卫（含伪造 depth） | ①连回三次；②同 id 第二次回；③第三层回件**自写 `Relay-Depth: 0`** | `reason=reply-loop-guard why=depth` / `why=replied` | 三件仍投；伪造 `Relay-Depth: 0` 的第三层**仍**落 `why=depth`（判定只认台账父行） |
| ⑤ 主身件 | 投 `<B>@主身` 的件 | — | 件内 `Reply-To: relay:<msgId>` 存在（不再空）；`resolveReplyTo()` 旧路径仍返回空串（兼容断言） |
| ⑥ 手写件无 msg-id | A 类目录手写件；再对它回件 | `reason=no-exec-agent-id`；回件 `unknown-in-reply-to` | 手写件不可被回；两码并列不混算 |
| ⑦ 迁移期旧件 | 台账为空时投新件 | `注入身份 …` | 新件带 `…-<t36>`；旧件（无凭据）行为与 0.6.8 同 |
| ⑧ 回滚读旧数据 | 换回 0.6.8 包后读同一 watch 目录 | — | 旧版不读 `reply-index.jsonl`；提示段整块被 `stripRelayNotice` 剥掉，`hash8`／`cleanBody` 与 0.6.8 一致，无报错 |
| ⑨ 未投件不笔录（V7） | 取样里故意塞 1 件会被 `@` 闸拒的件（沿用 `relay.log:1265-1272` 四件 `NO_MENTION` 的形态） | 该件只有 `watch-reject … NO_MENTION` ＋ `rejected.json` 新增 | `reply-index.jsonl` **零**该件记录；无 `msgId`，对它的任何 `In-Reply-To` 落 `unknown-in-reply-to` |
| ⑩ 老件零变化（V5） | 无 `In-Reply-To`、无凭据的件 | 与 0.6.8 逐行相同 | 248 全回归通过；提示段新块被剥后 `cleanBody`／`hash8` 与 0.6.8 一致 |
| ⑪ 对被拒件的 id 回信（D3） | 一件被 `@` 闸拒的件，拿它提示段里的 msgId（若有）回信 | `reason=unknown-in-reply-to` | 台账无该记录 ⇒ 落未命中分支；照地址投、不抛错、不改道 |
| ⑫ 截半／重启后 id 不复用（D2） | 让台账从 512 KiB 截半淘汰某 base 的行；同内容（不同目标）再投一次；再重启进程投一次 | `注入身份 …` | 新 id 与历史上任何 id 都不同；旧 id 的回件仍只命中旧行（若已被淘汰则 `unknown-in-reply-to`，绝不指向新投递） |
| ⑬ 短号可查且不越权（主身 11-25 新增） | ①用 `Relay-Short-Id` 唯一命中回信；②手改台账造出两条同 `shortId`，再按短号回信；③短号查 0 条 | ①`reason=target-override … target=<会话 id>`；②③`reason=ambiguous-short-id short-id=<id> hits=<0|2>` | ①改道成功；②③**不改道**、按地址投、不抛错；③四条硬断言逐条成立：(a) 短号回信最终投给的会话 id **等于**该台账行的 `from`（命中同一行，不是"某条同短号的行"）；(b) `reply-index.jsonl` 全表扫描 `shortId` 值**互不相同**（含时钟回拨顺延后）；(c) `shortId` → `msgId` → 回查 `shortId` 三向一致，反查不到或多于一条即该用例失败；(d) **短号生成零状态**：先投一件拿到 S0，随即删除/清空 `reply-index.jsonl`（A 案下本就没有 `reply-seq.json`，若将来有人加了计数器，也一并删掉），再对两个不同目标各投一件 ⇒ 两个新短号互不相同、都 ≠ S0、不抛错、不需要重建任何文件（证明短号只吃 `msgId` 时钟，不吃台账规模也不吃任何状态文件） |

> 注 1（第 0 号判据的可构造性，写死参数）：同**目标**同字节的第二次投递会被既有 dedupe 拦，且**与 30 秒窗口无关**——`dedupeVerdict()` `index.js:555-575` 主判据是 `contentHash`，表里有摘要且内容一致即判重；`:563` 的 `DEDUPE_WINDOW_MS`（`:37`＝30000）只对「没存摘要的旧条目」生效。**「同内容、不同目标」是本判据唯一合法构造口**（不 sleep、不改正文、不绕过 dedupe，既有去重语义零改动）；同目标同字节重投的正确期望是「无新台账行、无新 id、回程仍指第一条」，且 id 的唯一性**不依赖 dedupe 分支是否存在**。
> 注 2（失败安全）：上表任何一行，只要「id 查不到 / 数据损坏 / 截半淘汰」，一律走 `unknown-in-reply-to` 或 `reply-target-unresolved` ＋照地址投，**不得**因回程解析失败而拒投或抛错。

`[static]`：行号在交件 HEAD 命中；`git diff --stat` 只含 `index.js` 新函数区＋`index.test.mjs`＋`package.json` version＋两份文档；`grep -n "followup\|inject\|steer" index.js` 与 `b9cb072` 同（证明未改宿主调用）。

`[live]`（装包后）：①真回程 A→B→A；②未知 id 只 WARN 照投；③深度 3 触发守卫仍投；④主身件有 `Reply-To: relay:<id>` 且回件能回发件会话。

## 6 迁移（Q7）

- **不回填、不双写**。理由：历史件没有发件会话台账，回填只能靠猜（`From:` 是件内自称、0.6.8 已证不可自证），猜错比没有更危险；上线后新件自动带 `msgId`，旧件按「无凭据」处理（不可被回，只记 `unknown-in-reply-to`）。
- 台账为空即从第一条记录开始；`msgId` 由投递时刻生成（§2.2），不依赖起始序号，不需要数据迁移脚本。

## 7 回滚（Q8）

- 一句话：**换回 0.6.8 包即可**，不需要删任何文件；`reply-index.jsonl`／`source-warn.jsonl` 留着不影响旧版（旧版不读）。
- 为什么不报错：凭据在提示段块内，旧版 `stripRelayNotice()` 整块剥离（`:911-914`），件头仍是 `From:`／`To:` 两行，`IDENTITY_LINE_RE`（`:982`）不变 ⇒ 正文、`hash8`、dedupe 与 0.6.8 一致。
- 代价：回滚期间新件不带回程凭据，回件一律 `unknown-in-reply-to`。
- **已知缺口（不是遗漏，本稿明确不改）**：`resolveReplyTo()` 对主身目标仍返回空串。定位用命令，不用裸行号：`grep -n "export function resolveReplyTo" index.js` → `:908` 是函数定义；`:912` 是 `return ''`；`:928` 是 `SELF_ADDRESSED_NOTICE`——投给主身的件**没有地址型 `Reply-To`**，只有 `relay:<msgId>`；因此主身件只能靠台账命中回程，地址降级路径对它不可用。本稿不动该函数（§2.6），把它当既有缺陷记录在案：将来若要修，属改约定，须单独立项。

## 8 回程不是身份认证（必读）

`In-Reply-To` 与 `From:` 一样由发件方填写，**可伪造**。回程只回答「这条回信原本指哪次投递」，不回答「发信人是谁」：
- 台账命中的只是**投递记录**（`msgId` → 当时发件会话），不是发信人身份证明；
- 因此回程强制改目标**不构成越权**：改了也只是把件投回「那次投递的发件方」，与 0.6.8「来源不可自证」口径一致——**来源仍靠件内 `From:` 自觉，回程不提升任何可信度**；
- 伪造 `In-Reply-To` 的后果是「把件投给某个真实存在的发件方」，比按自由地址投**收窄**了可达面，不是扩大。
- 短号同理：`Relay-Short-Id` 只是台账行的**人读别名**，它与 `Reply-To`／`In-Reply-To` 一样**不作身份认证**——知道短号只能证明「知道某次投递发生过」，不能证明「你就是那次投递的发件方」。

## 9 范围与约束（硬，落码卡必须原样抄）

1. **`relay.log` 的既有行型冻结**：观察期内（到 `2026-11-28 05:13`，起点 `relay.log:1223` `2026-11-24T21:13:54.607Z`）任何人不得改动它；0.6.9 落码时观察期已结束，允许**新增行型**（`reply-warn …`），但**不得**改动既有行型（`tool-deliver`／`注入身份`／`watch-warn-source`）的字段与含义。理由：0.6.8 报表按现行行型解析，改既有行会让前后段不可比；新增行型只需「报表按出现版本分段」，由落码卡写明。
2. **`msgId` 只进两处**：①提示段块内的 `Relay-Msg-Id`／`Reply-To: relay:<msgId>`／`Relay-Depth`（件内凭据，随件走）；②台账 `reply-index.jsonl`。**不写进 `relay.log` 的既有行**；回程 WARN 走新增行型 `reply-warn reason=… msgId=… target=…`（与 §4 码表一一对应），不塞进 `watch-warn-source`。
3. **台账落 `stateDir`**（`relayStateDir()` `index.js:313` ＝ `profileRootDir()/dsh-handoff-relay`），文件名 `reply-index.jsonl`，上限 `REPLY_INDEX_MAX_BYTES = 512 KiB`、按行边界截半，写法对齐 `appendSourceWarn()` `:1120`；**不得**写到 watch 目录、仓库或 `AI-writer` 下（0.6.8 staging 教训）。 短号由 msgId 尾段派生（§2.2），**不需要**任何额外状态文件，故本节只涉及台账一个文件。
4. **0.6.9 落码不早于观察期结束（`2026-11-28 05:13`）。** 观察期内不开实现分支、不碰装机副本、不 push、不 publish/tag；本稿只等拍板。
5. 唯一可提前的路径：主身要求提前时，须同时满足 ①项目总负责人给出书面「报表按版本分段」口径（哪一段用哪套字段）②落码卡写明分段点与重算方式。二者缺一不提前；不允许「先加字段再说」。
6. **`reply-warn` 行型（项目总负责人 07:0x 批准，三条硬条件，落码卡必须原样抄）**：
   1. 既有 `tool-deliver`／`注入身份`／`watch-warn-source` **一个字段都不许动、值域也不许扩**；
   2. `reply-warn` 自带可核字段：`reason`、`msgId`、改道前后目标（`declared`／`actual`／`target`）；落 `relay.log`（`stateDir` 内，复用既有上限 `MAX_LOG_BYTES = 256 KiB` 与截半逻辑），**不另建文件**；
   3. 报表分段口径：以「**首次出现 `reply-warn` 的行号**」为界，界前＝0.6.8 纯观察段、界后＝0.6.9 段，四指标分别算、**不合并**。常态下观察期日志不会出现该行（落码不早于 §9 第 4 条），此条只是「万一提前落码」的兜底，不为此加任何机制。
7. **回程覆盖率的分母**：`replyNotice=false` 的件**单独计数**，从「可回程件」分母里剔除，否则覆盖率被这些本来就无可回凭据的件稀释（主身 11-25 要求）。报表至少两列：`可回程件`／`replyNotice=false 件`。

## 10 与 0.6.8 观察期的关系

- 不改 0.6.8 任何判据、码表、拒投行为、观察期口径；本稿要等观察期数据（≥72h、≥20 件）与主人拍板后才落码（§9 第 4 条）。
- 观察期结束后的 0.6.9 才允许给 `source-warn.jsonl` 加 `inReplyTo`／`depth` 两字段（向前兼容，旧版读时忽略未知字段）；观察期内不动它的行格式。

## 11 不做 / 未决

- 不做：改宿主 API、动装机副本、publish/tag、自动回信、引第三方依赖；**既有 `relay.log` 行型本版一个字段不动**（`tool-deliver`／`注入身份`／`watch-warn-source`），回程信息只进三处：件内凭据段、`reply-index.jsonl`、新增行型 `reply-warn`（§9 第 6 条）；既有行**不加** `in-reply-to=` 尾字段，这条留到观察期后另议。
- **已定（项目总负责人 2026-11-25 07:0x 终审拍板，落码卡按这四条走，不必再问）**：
  1. `depth` 上限 **2 不变**；`>2` 仍照投，只记 `reply-loop-guard why=depth`。
  2. `replyNotice=false` 的件**放弃回程**可接受；但件尾文案必须改口——不再写「本件是单向投递，没有回程」，改为「**本件未带回程凭据，回信按地址投**」（`index.js:979` 现文案随 0.6.9 落码一起换，观察期内不动）。
  3. 台账 **512 KiB 本轮不改**，靠失败安全（`unknown-in-reply-to`／`reply-target-unresolved` 照地址投）兜。
  4. 集中式台账**不做**；多实例各自 `stateDir` 的已知限制写进 README 已知差异，不宣称跨实例回程。

## 12 工作量

- 分支：本稿 `docs/relay-0.6.9-design`；落码另开 `feat/relay-0.6.9-reply-path`。
- 预估：`index.js` +165/−25；新增状态文件只有台账 `reply-index.jsonl` 一个（短号不落盘）；新函数 6 个（`computeMsgId`、`computeShortId`（由 msgId 尾段派生）、`createReplyIndex`、`parseInReplyTo`、`resolveReplyTarget`、`judgeReplyGuard`）；改动调用点 4 处（`buildIdentityHead`／`buildRelayNotice`／`deliver`／`buildRelayToolFile`）；测试 +14 组（⓪–⑬）。

## 13 QA 清单 V1–V8 对照表（终审用：一眼看哪条没答）

| # | QA 要求（`qa-review-069-replyround-20261125.md` §二） | 本稿落点 | 证据形式 |
| --- | --- | --- | --- |
| V1 | msg-id 每次投递唯一，同字节连投两次得两个 id，两条都能被 `In-Reply-To` 各自改道 | §2.2（`base`＋投递时刻，不再依赖台账计数）＋ §5 ⓪（构造写死：同内容不同目标，不 sleep、不绕 dedupe）＋ §5 ⑫（截半／重启不复用） | `[mock]` ⓪⑫：两条 `msgId` 不同、各自命中回原发件 |
| V2 | 回程命中可观测：日志同时给「命中 id」与「改道后目标会话 id」，能与原发件会话逐字比对 | §2.4 第 6 步（`target-override … actual=<身份> target=<最终目标会话 id>`，每次改道都落）＋ §5 ①③ | 日志行原文＋台账行 `from.sessionId` 逐字比对 |
| V3 | 未知 id 只 WARN、照地址投，不动手 | §2.4 第 3 步未命中分支（`unknown-in-reply-to`）＋ §5 ② | `[mock]` ②：投递仍发生、`rejected.json` 未新增 |
| V4 | 环要能造出来：同 id 二次回、链深 3 各一条，落在 `reply-loop-guard` 且仍投；**`depth` 必须有字段** | §2.1 凭据含 `Relay-Depth`（只作展示）＋ §2.5（判定一律＝台账父行＋1）＋ §5 ④（含伪造 `Relay-Depth: 0` 的第三层） | `[mock]` ④：`why=depth`／`why=replied` 各一行、三件仍投 |
| V5 | 老件零变化：无 `In-Reply-To` 的件与 0.6.8 逐行一致（248 回归） | §2.6 第三条 ＋ §6 ＋ §5 ⑩ | 248 全回归＋`cleanBody`／`hash8` 与 0.6.8 一致 |
| V6 | 主身件：写清期望（地址／msg-id／照旧空着），并把「现状空串」留作基线样本 | §2.6（三条明确期望：块内给 `relay:<msgId>`、`resolveReplyTo()` 不改仍返回空串、命中路径不靠地址）＋ §5 ⑤ | `[mock]` ⑤：新件有 `Reply-To: relay:<id>`；旧函数空串断言保留 |
| V7 | 未投递件不得进回程记录：故意塞 1 件会被闸拒的件，台账必须零该件 | §2.3（只记 `delivered`，被拒件根本不写台账）＋ §3 ＋ §5 ⑨⑪ | `[mock]` ⑨：台账零该件；⑪：拿被拒件的 id 回信落 `unknown-in-reply-to` |
| V8 | 改道只能落到台账里该 id 的原发件人，头里地址不参与；伪造 id 走 `unknown-in-reply-to` 照投 | §8（回程不是身份认证）＋ §2.4（台账优先、地址只在降级时用）＋ §5 ①③ | `[mock]` ③：地址写 B、台账属 A ⇒ 投 A，日志 `declared=B actual=A target=A` |

- 另：QA §三的两句坦白已拆开写进 §0 第 1 条与 §3 第一条（「取决于模型肯不肯抄 id」「主身件空串是既有事实不是漏写」）；QA §四的成本项写进 §9 约束第 1／2 条（`relay.log` 冻结、`msgId` 不进日志）；QA §四第 1 点（每次改道都落 `target-override`）写进 §2.4 第 6 步与 §4 码表。

### 13.1 派单卡「必须回答」Q1–Q8 对照

| # | 问题（`card-relay-0.6.9-design.md` §三） | 本稿落点 |
| --- | --- | --- |
| Q1 | id 取指纹 vs 指纹＋时间／收件人；同内容多次投递是否同 id；同 id 已回过会不会投错人 | §2.2（＋投递时刻，同内容不同次必不同 id）、§2.5（ID 不复用 ⇒ 不会投错人） |
| Q2 | 台账字段、写入时机、并发同 id、增长与轮转 | §2.3（字段／注入成功后写／并发与多实例限制／512 KiB 按行截半） |
| Q3 | 解析优先级；冲突以谁为准、记哪行 | §2.4 第 3、6 步（台账优先；`target-override` 每次改道都落） |
| Q4 | 防环两条守卫怎么计数、存哪、怎么清、会不会与 dedupe 互吃 | §2.5（只存台账／随截半淘汰／不互吃） |
| Q5 | 主身件 `Reply-To` 写什么、旧件行为 | §2.6（三条期望＋旧件零变化） |
| Q6 | A 类外部目录与手写件能不能被回、回不了写什么 | §3 第三条（`no-exec-agent-id`，回件 `unknown-in-reply-to`）＋ §5 ⑥ |
| Q7 | 迁移：要不要双写／回填 | §6（不回填、不双写，给理由） |
| Q8 | 回滚会不会报错、一句话路径 | §7（换回 0.6.8 包；旧版不读台账、整块剥离提示段） |

### 13.2 admin 六条起点对照

| # | 起点 | 本稿落点 | 偏离与否 |
| --- | --- | --- | --- |
| ① | 件头（或在件内）带 `Relay-Msg-Id` | §2.1（放在提示段块内，不进件头，理由：回滚可整块剥） | **有意偏离**，理由在 §2.1，且已说明文件通道只在注入文本可见 |
| ② | `reply-index.jsonl` 台账 | §2.3（落 `stateDir`、只记 delivered、512 KiB 按行截半） | 一致 |
| ③ | `In-Reply-To` 命中即强制改回原发件人 | §2.4 第 3、6 步 | 一致，加了「改道后重过 @ 闸」 |
| ④ | 未命中记 `unknown-in-reply-to` | §2.4 第 3 步＋ §4 | 一致 |
| ⑤ | 防环 `depth>2`／同 id 已回过记 `reply-loop-guard` | §2.5＋ §4 | 一致，且写明判定只认台账（防伪造 `Relay-Depth`） |
| ⑥ | 补 `resolveReplyTo()` 对主身返回空串的洞 | §2.6 | **口径修正**：不改函数本身，改为 `Reply-To` 用 `relay:<msgId>`、旧函数空串保留作基线 |
