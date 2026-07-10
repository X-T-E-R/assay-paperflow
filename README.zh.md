# Paperflow

**结构交给 Assay，诚信交给 Paperflow，写作交给你的 skill。**

Paperflow 把一个 [Assay](https://github.com/X-T-E-R/assay) 工作区变成"论文方向"研究纲要（research compendium）。它只提供两样东西：

1. **一个 Assay archetype**（`paperflow`）——研究方向的目录形态与约定：inbox、sources、evidence、data、code、figures、manuscript。
2. **一个小型诚信 CLI**（`paperflow`）——真正值得自动化的守卫：AI 包检疫、claims 账本、语义路径角色。

其余一切刻意留给别人做。工作区生命周期（init、check、update、ADR、迭代、知识沉淀）属于 `assay` CLI；写作、图表、文献管理属于你搭配的其他 skill——它们通过路径角色找到自己的领地，而不是硬编码路径。

## 三条不变量

Paperflow 只守三个承诺：

1. **原始数据保持原始。** `data/raw/` 永不原地编辑。
2. **AI 输出先检疫再采信。** `paperflow intake` 把 AI 生成的包隔离到 `inbox/ai-packages/`，附带安全清单（sha256、二进制策略、zip-slip 防护、大小限额）。检疫区内的东西不算证据。
3. **结论可溯源。** `paperflow claim` 维护一个账本（`evidence/claims.jsonl`），把陈述与支撑它的来源和产物链接起来。没有至少一条链接的 claim 无法标记为 verified。

没有哈希校验的模板、没有编号目录、没有强制元数据表单、没有规定的每日流程。你改自己的 README，不会有任何东西变红。

## 快速开始

前置：Node.js >= 18、pnpm、一个已构建的 [assay](https://github.com/X-T-E-R/assay) 克隆。

```bash
git clone <this-repo> assay-paperflow
cd assay-paperflow
node scripts/install.mjs        # 构建并安装 archetype + skill
```

创建研究工作区：

```bash
assay init ../my-direction --name MyDirection --archetype paperflow
cd ../my-direction
assay check
```

使用诚信守卫：

```bash
paperflow intake ./ai-package.zip --label lit-review   # 先检疫
paperflow claim add "X 使 Y 提升 12%" --source sources/smith2026.pdf
paperflow claim verify CLM-0001
paperflow claim trace figures/fig1.png
paperflow paths resolve bibliography
paperflow status
```

## 工作区布局

`assay init --archetype paperflow` 会创建 Assay 基座（`.assay/`、`systems/`、`knowledge/`、`iterations/`）以及：

| 路径 | 用途 |
| --- | --- |
| `inbox/` | 未验证输入；AI 包检疫在 `inbox/ai-packages/`。 |
| `sources/` | 文献与外部证据；默认书目所在地。 |
| `evidence/` | Claims 账本与验证笔记。 |
| `notes/` | 工作笔记；持久结论晋升到 `knowledge/`。 |
| `data/raw/`、`data/processed/` | 原始保持原始；派生工作走脚本。 |
| `code/` | 分析脚本与流水线。 |
| `figures/` | 图表来源与产出。 |
| `manuscript/` | 写作 skill 的领地；不预设任何结构。 |

## 路径角色

工作区根目录的 `paperflow.yaml` 把稳定的角色名映射到相对路径（`bibliography`、`literature`、`source_ledger`、`claims_ledger`、`plan_snapshot`、`narrative_arc`、`manuscript`、`figures`……）。skill 通过角色解析位置（`paperflow paths resolve <role>`）而不是硬编码，也可以登记自己的角色。挪一个文件夹，改一行配置，所有 skill 照常工作。

## Paperflow 刻意不做的事

Paperflow 取代了一个会铺 74 个目录、哈希跟踪约 94 个模板文件、你改自己 README 就体检失败的旧系统。教训已经写进设计：

- 不带手稿模板、writer 配置、书目同步——写作 skill 拥有 `manuscript/`，文献 skill 拥有 `.bib`。
- 不做字节级模板校验——`assay check` 验证结构与内容健康；用户编辑永远不是违规。
- 不强制顺序——不变量是守卫，不是流程。

## 命令

```bash
paperflow intake <zip-or-dir> [--label <label>]   # 检疫 AI 包
paperflow claim add "<text>" [--source <ref...>] [--artifact <ref...>] [--meta key=value...]
paperflow claim import <file.jsonl>               # 批量导入；ID 由账本分配
paperflow claim link <id> [--source <ref...>] [--artifact <ref...>]
paperflow claim update <id> [--text <text>] [--note <note>] [--meta key=value...]
paperflow claim verify <id> [--status unverified|verified|rejected] [--note <note>]
paperflow claim list [--status <status>] [--json] [--format table]
paperflow claim trace <路径片段或ID>
paperflow paths list | resolve <role>
paperflow status [--json]
```

`--meta` 把扩展字段（如 `verdict=partial confidence=medium`）原样写进 JSONL 记录；除非 `claim update` 明确替换，否则 `link`/`update`/`verify` 往返不丢失。更新会拒绝账本保留字段和重复 statement。statement/meta 发生实际变化或新增 evidence link 时，已有 `verified` 会自动退回 `unverified`；仅追加 note 或重复 link 不会。`verify --status unverified` 用于处理这些命令之外造成的验证失效。`claim import` 接受 JSONL——每行一个对象，`claim` 必填；`status`/`sources`/`artifacts`/`notes` 映射到账本字段，其余键保留为扩展字段，来件 `id` 存为 `imported_id`，claim 文本重复的行会被跳过。

所有命令支持 `--root <dir>`；默认从当前目录向上找最近的 `paperflow.yaml` 作为工作区根。

## 开发

```bash
pnpm install
pnpm build        # tsc -> dist/
pnpm test         # vitest
pnpm typecheck
```
