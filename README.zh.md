# Paperflow

**由 Assay 管理工作区，由 Paperflow 提供持久 AI4S 研究运行时。**

Paperflow 把一个 [Assay](https://github.com/X-T-E-R/assay) 工作区变成 AI4S 研究运行时。它提供：

1. **一个 Assay archetype**（`paperflow`）——研究方向的目录形态与约定：inbox、sources、evidence、data、code、figures、manuscript。
2. **统一运行时 CLI**（`paperflow`）——安全初始化、持久 run、provider/evidence 诊断、AI 包检疫、claims 账本和语义路径角色。

其余一切刻意留给别人做。工作区生命周期（init、check、update、ADR、迭代、知识沉淀）属于 `assay` CLI；写作、图表、文献管理属于你搭配的其他 skill——它们通过路径角色找到自己的领地，而不是硬编码路径。

## 搜索边界

Paperflow 是项目目录与语义路径层，不是搜索引擎，也不内置来源目录库。Paper
Search CLI X 负责检索、标识符解析、引用扩展、透明评估、来源 provenance 与
私有搜索历史。新 Paperflow 工作区自带根级 `paper-search.toml`；其中的
Paperflow context 把 Paper Search 的 run root 对齐到项目拥有的
`search_runs` 角色。从工作区任意子目录直接运行 Paper Search，完整 durable
run 都只写一次，无需目标参数，也无需逐次导入。

Paper Search 只读取自己的 TOML，不读取 `paperflow.yaml`。Paperflow 通过
`paperflow search history`、`show` 与 `candidates` 直接读取同一批 mounted
run。Mounted run 是恢复权威，但检索命中仍是待审阅候选，不会自动进入
`source_ledger`、`bibliography` 或 Zotero。Paperflow 与 Zotero 互补；未来可
在 accept/keep 阶段把选中身份同步到配置好的 collection。
`paperflow search backfill` 只用于一次性接收旧导出 run。

## 三条不变量

Paperflow 只守三个承诺：

1. **原始数据保持原始。** `data/raw/` 永不原地编辑。
2. **AI 输出先检疫再采信。** `paperflow intake` 把 AI 生成的包隔离到 `inbox/ai-packages/`，附带安全清单（sha256、二进制策略、zip-slip 防护、大小限额）。检疫区内的东西不算证据。
3. **结论可溯源。** `paperflow claim` 维护一个账本（`evidence/claims.jsonl`），把陈述与支撑它的来源和产物链接起来。没有至少一条链接的 claim 无法标记为 verified。

研究产物和项目配置不维护全局哈希清单。精确指纹只用于受管安装副本，以及契约明确要求字节身份的 evidence receipt。没有编号研究目录、强制元数据表单或规定的每日流程。

## 快速开始

前置：Node.js >= 18、pnpm、一个已构建的 [assay](https://github.com/X-T-E-R/assay) 克隆。

```bash
git clone https://github.com/X-T-E-R/assay-paperflow.git
cd assay-paperflow
node scripts/install.mjs --dry-run
node scripts/install.mjs        # 构建后安装受管目标
```

安装器只会修改缺失目标或可证明为干净受管的目标。未知、用户修改过或非受管目标只报告、不替换。只有 registry 可证明为 broken managed 的目标才使用显式 `--repair-managed`；可用 `--state-root`、`--skills-target`、`--archetypes-target` 指定隔离位置。

通过 Paperflow 的 Assay 原子初始化入口创建工作区：

```bash
paperflow init ../my-direction --name MyDirection \
  --pack-root /path/to/ai4s-workflow \
  --assay-cli /path/to/assay.mjs
cd ../my-direction
assay check
paperflow doctor --pack-root /path/to/ai4s-workflow
```

全新初始化会把 exact pack 中当前已安装为 Agent Skill 的 provider 自动投影到工作区 `.agents/skills/`。这只是暴露能力，不会选择 provider，也不会写入 `providers.lock.json`。可重复传入 `--skill-root <目录>` 指定已安装根；若宿主另行管理能力暴露，可使用 `--no-wire-skills`。

使用诚信守卫：

```bash
paperflow intake ./ai-package.zip --label lit-review   # 先检疫
paperflow claim add "X 使 Y 提升 12%" --source sources/smith2026.pdf
paperflow claim verify CLM-0001
paperflow claim trace figures/fig1.png
paperflow paths resolve bibliography
paperflow status
```

在项目 context 中检索并直接查看 mounted history：

```bash
# 从当前目录或任意项目子目录都会发现根级 paper-search.toml。
paper-search academic "retrieval augmented generation evaluation"
paperflow search history
paperflow search show <run-id> --json
paperflow search candidates <run-id>

# 仅限旧数据：一次性接收旧导出的 durable run。
paperflow search backfill --input exported-run.json --dry-run
```

Backfill 的 `--run` 按 `--paper-search`、`PAPER_SEARCH_CLI`、绝对
`PAPER_SEARCH_HOME`、默认用户安装、`PATH` 的顺序解析入口。JavaScript
入口由当前 Node 执行，批处理 wrapper 绝不会经 shell 执行。同一个 durable
run 重复接收是幂等 no-op。

## 工作区布局

`paperflow init` 会先在目标目录同级的暂存目录中调用 Assay，创建 Assay 基座（`.assay/`、`systems/`、`knowledge/`、`iterations/`），再加入并验证可移植的 `ai4s.yaml`，最后一次性发布到明确指定且不存在的目标目录。它同时预留持久的 `runtime` 与 `validator_receipts` 角色；机器本地锁和 active-run 指针只位于已忽略的 `.paperflow/local/`，只读命令不会创建该目录。

| 路径 | 用途 |
| --- | --- |
| `inbox/` | 未验证输入；AI 包检疫在 `inbox/ai-packages/`。 |
| `sources/` | 文献与外部证据；默认书目所在地。 |
| `sources/search/runs/` | 项目 context 中的完整 Paper Search durable runs。 |
| `evidence/` | Claims 账本与验证笔记。 |
| `notes/` | 工作笔记；持久结论晋升到 `knowledge/`。 |
| `data/raw/`、`data/processed/` | 原始保持原始；派生工作走脚本。 |
| `code/` | 分析脚本与流水线。 |
| `figures/` | 图表来源与产出。 |
| `manuscript/` | 写作 skill 的领地；不预设任何结构。 |

## 路径角色

工作区根目录的 `paperflow.yaml` 把稳定的角色名映射到相对路径（`bibliography`、`literature`、`source_ledger`、`search_runs`、`claims_ledger`、`plan_snapshot`、`narrative_arc`、`manuscript`、`figures`……）。skill 通过角色解析位置（`paperflow paths resolve <role>`）而不是硬编码，也可以登记自己的角色。`paper-search.toml` 独立地把 Paper Search 的 `runs.root` 指向同一位置；移动时必须同时更新两处声明。

## Paperflow 刻意不做的事

Paperflow 取代了一个会铺 74 个目录、哈希跟踪约 94 个模板文件、你改自己 README 就体检失败的旧系统。教训已经写进设计：

- 不带手稿模板、writer 配置、书目同步——写作 skill 拥有 `manuscript/`，文献 skill 拥有 `.bib`。
- 不做项目级模板字节校验——用户研究内容的修改不会被当成安装所有权信号。
- 不强制顺序——不变量是守卫，不是流程。
- 不内置搜索运行时或目录库——搜索引擎通过 JSON 接入，书目/目录 skill 通过
  路径角色确定位置。

## 命令

```bash
paperflow init <不存在的目录> --name <名称> --pack-root <pack> [--assay-cli <路径>] [--dry-run]
paperflow skills wire --root <工作区> --pack-root <pack> [--skill-root <目录>] [--apply] [--repair-managed] [--json]
paperflow skills unwire --root <工作区> [--apply] [--json]
paperflow skills doctor --root <工作区> --pack-root <pack> [--skill-root <目录>] [--json]
paperflow doctor --root <工作区> --pack-root <pack> [--json]
paperflow intake <zip-or-dir> [--label <label>]   # 检疫 AI 包
paperflow claim add "<text>" [--source <ref...>] [--artifact <ref...>] [--meta key=value...]
paperflow claim import <file.jsonl>               # 批量导入；ID 由账本分配
paperflow claim link <id> [--source <ref...>] [--artifact <ref...>]
paperflow claim update <id> [--text <text>] [--note <note>] [--meta key=value...]
paperflow claim verify <id> [--status unverified|verified|rejected] [--note <note>]
paperflow claim list [--status <status>] [--json] [--format table]
paperflow claim trace <路径片段或ID>
paperflow search history [--limit <1-200>] [--json]
paperflow search show <run-id> [--json]
paperflow search candidates <run-id> [--json]
paperflow search backfill (--run <id> | --input <run-json或->) [--paper-search <入口>] [--dry-run] [--json]
paperflow paths list | resolve <role>
paperflow status [--json]
```

`skills wire` 与 `skills unwire` 默认只输出计划，只有 `--apply` 才会写入。它们复用安装器的机器本地所有权事务：只改缺失目标或 registry 可证明为干净受管的目标；修复 broken managed link 必须显式传入 `--repair-managed`。`skills doctor` 全程只读，同时报告 link 所有权与 provider discovery，且不会创建本地状态。

Paperflow 只支持由 `paperflow init` 创建的当前 schema 工作区。Doctor 与 status 对不完整或非当前目录只做只读诊断，并提示在不存在的新目标路径执行初始化；Paperflow 不会就地收编或修改该目录。

`--meta` 把扩展字段（如 `verdict=partial confidence=medium`）原样写进 JSONL 记录；除非 `claim update` 明确替换，否则 `link`/`update`/`verify` 往返不丢失。更新会拒绝账本保留字段和重复 statement。statement/meta 发生实际变化或新增 evidence link 时，已有 `verified` 会自动退回 `unverified`；仅追加 note 或重复 link 不会。`verify --status unverified` 用于处理这些命令之外造成的验证失效。`claim import` 接受 JSONL——每行一个对象，`claim` 必填，所有导入行的当前状态都是 `unverified`。来件 `status` 保存为 `imported_status`，验证来源保存为 `imported_verification`，非 `locator-v1` locator 保存为 `imported_locator`；当前 `locator-v1` 仍经过常规 locator identity 校验。`sources`/`artifacts`/`notes` 映射到账本字段，其余键保留为扩展字段，来件 `id` 存为 `imported_id`，claim 文本重复的行会被跳过。

工作区命令支持 `--root <dir>`；省略时会从当前目录向上查找最近的 `paperflow.yaml`。全新 `init` 改用位置参数接收尚不存在的目标目录，机器安装器则保持为独立脚本。

## 开发

```bash
pnpm install
pnpm build        # tsc -> dist/
pnpm test         # vitest
pnpm typecheck
```
