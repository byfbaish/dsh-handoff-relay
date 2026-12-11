[English](README.md)

# dsh-handoff-relay

当前版本 **0.6.9** —— 0.5.0 以来的完整变更见 [CHANGELOG.md](CHANGELOG.md)。

一个零依赖插件：监控一个或多个目录，当目录里的文件被判定为「已完成」时，
向该目录对应的目标会话发送恰好一条通知。

`watches` 里的每一项各自启动一个 `fs.watch`，并各自保存自己的
`(size, mtimeMs)` 快照与标记状态，因此各个目标之间互不干扰。

取名 **relay** 是因为它做的正是「把一条已就绪的信号点到点转达到某个会话」；
刻意避开会让人以为能起构建 / 跑命令的字眼——`trigger` 会被误读成能触发动作。

## 配套关系

本插件是三个配套项目中的一个。

```mermaid
graph LR
  ID["dsh-identity-resolve 0.1.0<br/>身份解析 — 唯一真源"]
  RL["dsh-handoff-relay 0.6.9<br/>目录监听 → 一条通知"]
  HOST["DS-Bot（上游，第三方）<br/>Bot / 群 / 会话 / 插件注入点"]
  ID -->|"地址语义<br/>群名:Bot · Bot@主身<br/>E_ADDR_INVALID · E_SESSION_UNRECORDED"| RL
  HOST --- RL
  HOST --- ID
```

- **地址语义**来自 `dsh-identity-resolve`，那是唯一真源。本包在 `identity.js`
  内置一份副本，因为本包以自包含 tgz 装进宿主 profile，运行期拿不到解析器
  的检出目录。那份副本是**有意镜像，不是分叉**：文件头写明替换条件——待解析器
  按正规流程发布后，本文件整体替换为 `import { resolveInSnapshot } …`。在此之前
  两边逐条对照，`identity.js` 跟随解析器的代码与错误码命名。
- **宿主**：[DS-Bot](https://github.com/Fei2411/DS-Bot)，第三方上游仓。本插件
  依赖它的 Bot / 群 / 会话模型与插件注入点（`cordis.patch.yml`）；本仓不改上游
  代码，也不改宿主安装。
- **配置**在 `cordis.patch.yml` 的 `watches` 段（字段见后文）。每个 watch 的目标
  可以写死 `targetSessionId`，也可以写身份地址 `targetIdentity`——例如
  `大肥鱼@主身`、`DSH 插件组:大肥鱼`——在启动时解析一次、每次投递再解析一次，
  所以换会话段不需要重启。

## 「已完成」如何判定

- **静默期**：文件在 `stableMs` 毫秒内（默认 `5000`）不再变化，即判定为已完成。
  文件仍在被写入时，计时器会不断重置，期间不发送任何通知。
- **完成规则（每条 watch 独立）**：每条 watch 可配置一个 `done` 规则；命中文件尾部
  4 KB 时立即投递，无需等待静默期。**未命中也不影响投递**——静默期到期后照常按
  `stableMs` 投递，`done` 只是加速，不是投递的前提。

`done` 有四种状态，只靠「键在不在 / 值是什么键」区分：

| `done` 取值 | 行为 |
|---|---|
| 省略 | 默认文本规则 `{ text: '<!-- DONE -->' }` |
| `{ text: '...' }` | 尾部 4 KB 内出现该文本即提前投递 |
| `{ regex: '...' }` | 尾部 4 KB 内匹配该正则即提前投递 |
| `null` | 关闭完成规则，只按 `stableMs` 投递 |

正则固定以 `m` 标志编译，且只扫文件尾部 4 KB；模式串长度上限 200 字符，含嵌套量词
（如 `(a+)+`）的模式会被拒绝。超长、含嵌套量词或编译失败时，**只关闭这一条 watch 的
完成规则**（写一条带该 watch `dir` 的警告），该 watch 退回只按 `stableMs` 投递，
其余 watch 不受影响。

稳定判定是精确的：每次文件系统事件都会记录 `(size, mtimeMs)` 并重置一个
时长为 `stableMs` 的静默计时器；计时器到期后会再读一次文件状态，只有当
**两个值都没变**才投递。只要有一个变了，就重新计时——不投递、也不排队。

同一个内容快照下，每个文件最多投递一次；重复的文件系统事件不会产生重复通知。

## 通知发给谁

每条 watch 只能指定一个目标：`targetSessionId`（会话 id）或 `targetTitle`
（会话标题的一部分）。两个都写、或都不写，该条 watch 会被跳过并写一条警告——
插件不猜哪个优先。

`targetTitle` 按**包含匹配**（区分大小写）：`简报` 也会命中 `周简报`。它**每次
投递前都重新解析、不缓存**。命中 0 条或多条都不投递，只写一条警告，写明是哪条
watch、找的是什么标题、命中几条（有歧义时列出候选）。**不做 `cwd` 兜底**——插件
不会去猜「最近活跃的那个会话」。

把某条 watch 的 `exact` 设为 `true`，就要求标题**完全相等**而不是包含：此时标题必须
正好是 `周简报`，`周简报 A` 不再命中。`exact` 只接受布尔值；写成非布尔（比如字符串
`"true"`）会报错并**跳过整条 watch**——该条既不投递，也不退回包含匹配。省略 `exact`
则保持上面的包含匹配行为。

通知是一条用户消息，默认文本形如
`文件 <绝对路径> 已就绪（触发=stable|DONE），请继续。`，收件方可以按该路径直接读文件。
如果目标会话尚未加载，则写一条警告日志，不发送任何消息。

### 文件通道的 @ 只过闸，不决定收件人

往被 watch 的目录里放文件时，正文里的 @ 只用来过 mention 闸（`@<本群成员>` 或 `@所有人`），**不改变收件人**——收件人由该条 watch 的 `targetIdentity` 写死。例如 `dsh-plugins-project\bridge\to-group` 绑的是 `DSH 插件组:大肥鱼`，所以往那里丢一件首行写 `@QA` 的文件，仍然注进 大肥鱼 的会话，QA 收不到。

要点名让人干活：走工具 `relay_deliver`（`target` 里带收件人），或在群里 @ 对方。文件通道只能当闸用，不能当路由。

已知差异：文件通道（往 `bridge\` 目录丢件）**不做「发给自己」提示**。该通道只能拿到目录归属标签 `fromRole`，不是身份证明（见 `index.js:1026`），同名角色不等于同会话；工具通道走 `exec.agent.id` 才是可信来源。将来要做，前提是件头之外另有一个可信来源标识。另：宿主侧 `message_bot` 没有自指提示，插件改不到；relay 只提示不拦，给自己留便签是合法用法。

## 工具：relay_deliver（0.6.0 起）

一条投递现在也是工具：不必先往目录里放文件再等 watch，调用时直接给「目标地址 + 标题 + 正文」。文件方式仍然保留，两者共用同一套落盘、身份头、去重与归档逻辑。

| 参数 | 必填 | 约束 |
| --- | --- | --- |
| `target` | 是 | `<群名>:<Bot>` 或 `<Bot>@主身`，原样匹配、不 trim、不做模糊补全 |
| `subject` | 是 | 单行标题，≤120 字符；同一目标下它参与幂等键 |
| `body` | 是 | 要交的正文，无字符上限，护栏 1 MiB（1,048,576 字节），禁 NUL |
| `kind` | 否 | `ASK`／`NOTICE`／`REPORT`／`OK`／`RED`，缺省 `REPORT` |
| `inReplyTo` | 否 | 回程用：填要回的那件的 `Relay-Msg-Id`（也接受 `Reply-To: relay:<id>` 原样粘贴）或 `Relay-Short-Id`；**缺省＝不带**，即和 0.6.8 完全一样的一次新投递 |
| `mention` | 否 | 群地址要过 @ 闸时的收件人名字（`@` 由工具补，正文里含 `@<名字>` 亦可）；缺省不参与 |

`inReplyTo` 的默认值就是空：不传它时，0.6.9 的调用者可见结果与 0.6.8 逐字一致（件内也不会多出任何凭据行）。传了但查不到对应件时不会丢件，按原地址照投并在 `relay.log` 记 `reply-warn reason=unknown-in-reply-to`；查到则改道给原件的发件会话，并记 `reason=target-override`。

返回 `{ ok, code, reason, field, message, delivered, target, targetTitle, deduped, inlined }`：`delivered` 是落到 watch 目录的绝对路径，`deduped: true` 表示同参数重复调用、没有再次投递。预期失败不抛异常，直接回 `code`（`E_ADDR_INVALID`／`E_SESSION_UNRECORDED`／`E_ARGS_INVALID`／`E_BODY_TOO_LARGE`／`E_NO_ROUTE`／`E_DELIVER_FAILED`／`E_MENTION_REQUIRED`／`E_MENTION_NOT_IN_BODY`／`E_MENTION_UNKNOWN`／`E_MENTION_FULLWIDTH`）。群地址缺 @ 或 @ 的人不在本群名单上时直接拒投，不会静默落盘。

**可直接复制的调用参数**（交给任意 Bot，或直接在工具面板里粘贴）：

> 示例里的 `target` 是本机**已配置 watch** 的地址：它绑了两条 watch（`…\.batch\night\bridge\to-plugin-group`、`…\dsh-plugins-project\bridge\to-group`），命中配置里靠前的一条。换成没配置的目标会回 `E_NO_ROUTE`，此时先给该目标加一条 `watches` 再用——工具不会自己造目录。

```json
{
  "target": "DSH 插件组:大肥鱼",
  "subject": "复核请求：relay 0.6.1 实机投递",
  "body": "已装 0.6.1（热加载，无需重启），请按 docs/stage3-install-and-verify.md 第 1 条执行一次 tool-deliver，回传 relay.log 行原文。",
  "kind": "ASK"
}
```

**一句话版本**（发给你正在对话的 Bot）：

```text
用 relay_deliver 给「DSH 插件组:大肥鱼」发一条 ASK：subject 写「复核请求：relay 0.6.1 实机投递」，body 写「已装 0.6.1（热加载，无需重启），请按 docs/stage3-install-and-verify.md 第 1 条执行一次 tool-deliver，回传 relay.log 行原文。」
```

目标没在 `watches` 里配置过时，工具不会自己造目录，而是回 `E_NO_ROUTE` 并列出最多 5 个可用目标（形如 `目录尾段 → 地址`）；把该目标加进 `watches` 后即可投递。成功投递会在 `relay.log` 写一行 `dsh-handoff-relay tool-deliver target=relay-xxxxxxx.md dir=… deduped=false`。

## 为什么叫 relay

直到我想让它随时能找到我，才发现不是。

界面上的同一个助手，底下是两个会话、两个不同的 session id：上下文不共享，只共享记忆；而通知工具只允许私聊那个发消息。

于是我搭了两道桥。第一道，具体的事写进一个外部 Markdown，记忆里只留索引。第二道，用我们那晚正在做的插件：一个目录对一个会话，文件写完，就把一句话送过去。

我本来只想提醒它一句，消息被网络吃掉了。它没有等——自己发现这个插件正好能当桥，自己排了验证，把链路跑通。

桥通了，第一句话却只带文件名、不带路径。接收的一侧找不到文件，以为输入被塞了东西——像被夺舍。它没有照做，而是先问发生了什么。

所以它叫 relay：不生产消息，不决定谁该说话，只在某个地方真写完了，把信号送到该醒的上下文。现在那句话带绝对路径。

完整设计随想：[`docs/why-relay.md`](./docs/why-relay.md)。

## 已知差异（回程，0.6.9）

- **回程台账只有一份，在各自的 `stateDir` 里。** 每个 profile／实例各自维护
  `reply-index.jsonl`。`In-Reply-To` 里的 id 若是在另一个实例的 `stateDir` 里发的，
  这里查不到，按件内地址投递——**跨实例回程不保证**。
- **台账是缓存，不是账本。** 手工删掉它，老件仍然可读，但件里的 `Relay-Msg-Id`
  不再解析得到目标：投递退回「按地址投」，并落一行 `reply-warn reason=unknown-in-reply-to`。
- **id 的唯一性只到「单进程单 `stateDir`」这一层。** 同一 `stateDir` 内由单进程单调
  发放、并避让台账里已有的 id；两个实例在同一毫秒发出同一 base 仍可能撞，台账被手工
  改过则这层兜底失效。
- **`replyNotice = false` 等于放弃回程**：那些件没有凭据块，也就没有 `In-Reply-To`
  处理，只能按地址回。

## 安装

`dsh-handoff-relay` 是一个 DSH profile 的插件 bundle。它没有任何运行时依赖，
一条命令行就能装完——不需要手动改 profile 的 `package.json`，也不需要手动改 bundle 列表。

### 从插件市场安装

`dsh-handoff-relay` 已发布到 npm（当前版本见仓库 Releases 页），应用内插件市场按包名就能
搜到它：在市场里搜索 `dsh-handoff-relay` 即可安装。命令行也可以直接用包名装：

```bash
dsh plugin --profile desktop add dsh-handoff-relay
```

### 用命令行安装

`dsh plugin` 会把参数转发给 profile 目录里的 `pnpm`，所以必须指明 profile
（`desktop`、`web` 等，和你启动时用的是同一个）：

```bash
# from a local checkout: give the absolute path of the directory that holds package.json
git clone https://github.com/byfbaish/dsh-handoff-relay.git D:/plugins/dsh-handoff-relay
dsh plugin --profile desktop add D:/plugins/dsh-handoff-relay

# or straight from GitHub
dsh plugin --profile desktop add github:byfbaish/dsh-handoff-relay
```

两种写法在 macOS/Linux 与 Windows 上都可用；路径要给绝对路径，因为命令实际在
profile 目录里执行。

然后设置配置。本包自带补丁层（`package.json` 的 `dsh.bundle.patch`）负责插入插件行；
profile 的 `cordis.patch.yml` 通过匹配同一个 `id` 覆盖该行的 `config`：

```yaml
stableMs: 5000
watches:
  - dir: 'D:\path\to\inbox'
    targetSessionId: '<session id>'
    done: { text: '<!-- DONE -->' }
```

把上面这段放到该行的 `config:` 键下：

```yaml
- id: dsh-handoff-relay
  name: dsh-handoff-relay
  config:
    # the block above goes here
```

重启宿主，让 bundle 与配置生效。每条 watch 的目标必须指向当前存在的会话：
用 `targetSessionId` 时，宿主重启后会话 id 会变化，每次重启后都需要重新接线；
改用 `targetTitle` 就没有这个问题——标题跨重启不变。

### 更新

重新执行一次安装命令，然后重启宿主：

```bash
dsh plugin --profile desktop add github:byfbaish/dsh-handoff-relay
```

本地检出的情形：在该检出目录里 `git pull` 后重启；若没生效，再执行一次 `add` 命令。
要固定某个版本就带下面的 tag，但以仓库 Releases 页为准：发版后取那里当前最新的 tag。

```bash
dsh plugin --profile desktop add github:byfbaish/dsh-handoff-relay#v0.6.9
```

也可以用 npm 安装：

```bash
npm i dsh-handoff-relay@0.6.9
```

0.4.0 不可用（设置卡缺入口）。当前版本 0.6.9；0.5.0 以来的全部变更见
[CHANGELOG.md](CHANGELOG.md)。

### 卸载与查看状态

```bash
dsh plugin --profile desktop remove dsh-handoff-relay
```

重启宿主，然后删掉 profile 的 `cordis.patch.yml` 里本插件那一行——包不在了，
这行配置只会被忽略，删掉只是为了文件干净。

查看某个 profile 装了什么、以及合成后的插件树：

```bash
dsh plugin --profile desktop list --depth 0
dsh --dump-config --profile desktop
```

前者列出该 profile 的依赖；后者打印合成后的 profile 树并直接退出，不会启动应用。

### 配置字段

- `watches` —— 监控项数组，长度至少 1；每一项都必须给出 `dir`，并在
  `targetSessionId` 与 `targetTitle` 中**恰好选一个**。每个 `dir` 必须是已存在的
  绝对路径目录。缺 `dir`、两个目标字段都写或都不写、或目录不可读的那一条会被跳过，
  并在日志里写明跳过了哪一项；其余监控项照常启动。插件只响应文件系统事件，从不轮询。
- `watches[].targetSessionId` —— 接收通知的会话 id。与 `targetTitle` **二选一**；
  id 在宿主重启后会变化，所以每次重启后都要重新接线。
- `watches[].targetTitle` —— 目标会话标题的一部分，按**包含匹配**（区分大小写，
  `简报` 会命中 `周简报`）。与 `targetSessionId` **二选一**：都写或都不写，该条
  watch 会被跳过并告警。每次投递前都重新解析；命中 0 条或多条都不投递、只告警；
  不做 `cwd` 兜底。
- `watches[].exact` —— 标题匹配模式，只接受布尔值。省略或 `false`：包含匹配
  （即上面的行为，保持不变）。`true`：要求标题完全相等。写成非布尔值（比如字符串
  `"true"`）会报错并**跳过整条 watch**——既不投递，也不退回包含匹配；警告会点名
  该 watch 与该字段。
- `stableMs` —— 静默窗口，单位毫秒，所有监控项共用（默认 `5000`）。文件的
  `(size, mtimeMs)` 持续这么久不变即判定为已完成。不支持为单项单独覆盖。
- `watches[].done` —— 每条 watch 的完成规则，四种状态：
  - 省略 → 默认文本规则 `{ text: '<!-- DONE -->' }`；
  - `{ text: '...' }` → 尾部 4 KB 内文本命中；
  - `{ regex: '...' }` → 尾部 4 KB 内正则命中（`m` 标志，≤ 200 字符，拒绝嵌套量词；
    模式无效时只关闭这一条 watch 的完成规则并写警告）；
  - `null` → 关闭完成规则，只按 `stableMs` 投递。

  `done` 是唯一的完成规则设置。

加载期会校验每条 watch 的目标（id 或标题）现在能否解析到：能解析就正常启动；
解析不到则写一条带该 watch `dir` 与目标的警告，该 watch 仍然启动，其余 watch 照常
工作。解析结果不缓存——每次投递前都重新解析。

**`targetSessionId` 必须指向当前存在的会话；宿主重启后会话 id 会变化，每次重启后
都需要重新接线。用 `targetTitle` 的 watch 不需要重新接线。**

## 设置页

从 `0.5.0` 起可用：插件会在宿主的插件设置页里贡献一张卡片，可直接增删行、绑定目录与会话。
运行期的唯一真相仍然是 `cordis.patch.yml` 里的 `watches`。

卡片入口较深：**插件 → 已安装 → dsh-handoff-relay → 打开其 README 页 → 页面里「包含的组件」一节 → 点击 `Handoff Relay`** 即进入设置页。

- 每条 watch 一行：目录、目标会话（文本输入，保存前校验是否存在）、完成规则、`exact`。
- 可以新增、编辑、删除行；保存时把整个 `watches` 数组写回 `cordis.patch.yml`，
  文件里的其它内容保持不动。
- 保存**不会热更新**正在运行的 relay。**重启 DSH 后新的 watches 才生效**——
  本版本不做热更新。

## 目录框沿颜色

绿 = 目录存在且可读；红 = 目录不存在 / 不可读 / 指到了文件；灰 = 宿主未提供目录核验（此态不阻止保存）。

保存时若目录不可读，行内会出现红字提示「目录当前不可读，保存后需确认」，**但不阻止保存**。路径存在性由 `GET /handoff-relay/probe` 在主进程判定，仅读 `stat`/`access`，不列举目录内容。

## 启动期有限重扫

加载时解析不到目标的 watch 会自动重试有限次：3 次，大约在启动后 1 秒 / 5 秒 / 15 秒，
全部落在 21 秒窗口内（`RETRY_DELAYS_MS = [1000, 5000, 15000]`、
`MAX_SCAN_ATTEMPTS = 3`、`MAX_SCAN_WINDOW_MS = 21000`）。每次尝试向 `relay.log`
追加一行 INFO：

```
rescan#1 dir=<dir> result=not-found
rescan#2 dir=<dir> result=resolved
```

第一次成功就立即补投待投文件，并取消剩余尝试。三次全失败就停止重试——没有常驻
定时器，也没有轮询循环。加载时就能解析到的 watch 不会重扫，常规投递成功仍不写
`relay.log`。

### 增删 watch 走热加载，但生效有滞后

改 `watches` 不必重启宿主：插件会被就地重新装载、重新读配置。重新装载不是即时的，
实测滞后可到数分钟（证据：`relay.log` `2026-11-23T04:17:10.568Z 启动 10/10`，而当日
`restart.log` 只有 `12:24:00` 一次宿主重启）。所以不要以「改完立刻没反应」判定配置
失效：先看有没有新的 `启动 N/N 个 watch` 行，等足滞后时间再下结论。

## 配置

| 字段 | 含义 |
|---|---|
| `watches` | 监控项数组，长度至少 1。必填。 |
| `watches[].dir` | 要监控的目录，绝对路径。必填。 |
| `watches[].targetSessionId` | 接收通知的会话 id。与 `targetTitle` 二选一，必选其一。 |
| `watches[].targetTitle` | 目标会话标题的一部分（包含匹配，区分大小写）；每次投递前重新解析；命中 0 条或多条都不投递。与 `targetSessionId` 二选一，必选其一。 |
| `watches[].exact` | 标题匹配开关，布尔值。省略/`false` = 包含匹配；`true` = 标题完全相等；非布尔值报错并跳过整条 watch。 |
| `stableMs` | 静默窗口，单位毫秒，所有监控项共用。默认 `5000`。 |
| `message` | 可选消息模板；支持 `{path}`（被投递文件的绝对路径）、`{file}`（文件名）、`{reason}`、`{size}`、`{mtimeMs}`、`{body}`（文件正文，内联）。默认模板内联正文，收方不必再读一次。 |
| `inlineMaxChars` | `{body}` 内联字符上限，默认 `4000`；超限时正文换成一句说明并保留绝对路径。 |
| `watches[].done` | 每条 watch 的完成规则：省略=默认文本，`{ text }`、`{ regex }` 或 `null`（关闭）。 |

## 测试

```
node index.test.mjs
```

使用真实临时目录与真实静默窗口；预期每一条都报 `PASS`，汇总以
`RESULT: PASS` 结尾。

## 许可证

MIT —— 见 [LICENSE](LICENSE)。
