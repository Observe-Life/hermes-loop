# @weibaohui/hermes-loop

[![DSH plugin](https://img.shields.io/badge/dsh-plugin-green)](https://github.com/topics/dsh-plugin)
[![npm version](https://img.shields.io/npm/v/@weibaohui/hermes-loop)](https://www.npmjs.com/package/@weibaohui/hermes-loop)

> **Observe-Life fork（0.5.0-ob.1）**：本副本**永久关闭了记忆通道**（两份记忆文档的复盘写入、注入与面板数据全部停用）——记忆由 `dsh-hermes-memory` 插件独家管理；本插件只保留其核心职能：对话收尾自动复盘、经验沉淀为技能、技能治理（Curator/使用统计）。关闭是默认值级（`memoryEnabled` / `userProfileEnabled` 默认 false）：在设置里显式打开仍会生效（未做硬禁止）；本部署不改设置，记忆职责归 `dsh-hermes-memory`。

**自动复盘插件**：对话收尾后自动复盘，把有价值的经验蒸馏成可复用的技能（skill），把值得长期记住的事实与偏好写入跨会话记忆。

![Hermes Loop：会话内复盘面板与技能治理](https://cdn.jsdelivr.net/gh/weibaohui/hermes-loop@main/docs/demo.gif)

## 核心功能

- **自动复盘**：对话达到阈值（默认 10 轮或 10 次工具调用）且过了冷却期，自动触发一次复盘；结论回显到来源会话
- **经验 → 技能**：复盘产出的经验自动写成 skill 存入技能库，模型之后可以直接调用
- **信号加速触发**：用户中断、工具连续失败、纠正词命中时跳过阈值提前复盘；纠正词可在面板自定义，命中率有统计
- **手动「立即复盘」**：面板一键触发，运行过程实时可见
- **三种模式**：自动写入 / 写入前需审批 / 仅记录不写入，设置面板即时切换
- **技能治理**：技能使用统计、僵尸技能识别；Curator 自动维护技能库（活跃 → 归档 → 可恢复，永不直接删除）
- **技能整理**（v0.7，本 fork 新增；v0.7.1 起名字不再做治理对象——已并入的技能以"墓碑条目"出现在复盘清单里事前告知，不再按名字硬拒写入；v0.8 起被并入的技能搬进 `.archive` 子目录，技能列表里不再显示，面板"恢复"可搬回）：把同类窄技能并进一个伞形技能——先读全文再判定、重写伞形、把被吸收者隐藏（文件保留、可恢复）；只动本插件自建的技能，手写/内置技能一律不碰；支持手动按钮与按间隔自动跑，整理前后各留一个 git 提交，可整轮回退
- **看得见全部技能**：复盘目录改由扫盘得到（此前只读得到全局层的内置技能），并给复盘/整理 agent 一个只读的「技能打开器」；改任何技能前必须先读到它的全文（read-before-write）
- **跨会话记忆**：复盘按需把环境/项目事实、约定教训写入 `~/.dsh/memory/MEMORY.md`，把用户画像与偏好写入 `USER.md`（对齐 Hermes 的记忆分层）；记忆全文以会话首冻结方式注入每个对话，写入或手改后下个会话生效。按需产出——多数复盘不产生记忆，不为写而写
- **工作区记忆**（v0.6，参考 Claude Code 的 per-project 记忆）：复盘自动判断归属——只适用当前项目的事实（端口、路径、项目特有约定）写入 `~/.dsh/memory/workspaces/<工作区>/MEMORY.md`，跨项目通用约定进全局库，用户画像恒全局；两层拼接注入，每层独立 2200 字符配额。无开关，常开

## 安装

```bash
dsh plugin --profile web add @weibaohui/hermes-loop -w
```

装完重启 `dsh web` 即生效。

## 使用

1. 打开 Web UI → **设置页 → hermes-loop** 面板
2. 默认自动模式即可工作；想更稳妥可切换为「审批」模式（复盘写入前需你确认）
3. 触发阈值、冷却时间、纠正词表均可在面板调整
4. 复盘产出的技能进入技能库后，模型通过 `skill` 工具直接使用；使用统计与归档管理也在面板里
5. 沉淀记录、使用统计与 Curator 表里的技能名后都有「查看」按钮，弹窗直接看 SKILL.md 内容（Markdown 渲染；项目级技能也能看）
6. 技能整理：面板「技能整理」卡有「立即整理」按钮与最近记录；自动整理在设置里打开（默认关，间隔默认 7 天）。整理只作用于本插件自建的技能，被吸收的技能搬进技能目录下的 `.archive` 归档（技能列表里不再显示），点「恢复」搬回；若根目录已有同名技能会拒绝恢复以免覆盖；整轮可回退到整理前的 git 提交
7. 记忆条目在面板查看用量与内容；增删改直接编辑 `~/.dsh/memory/MEMORY.md` / `USER.md`（全局层）或 `~/.dsh/memory/workspaces/<工作区>/MEMORY.md`（工作区层），一行一条、`§ ` 开头，下个会话生效

## 联系我 :飞书群

![link](https://foruda.gitee.com/images/1774880015525784725/4fd67005_77493.png "link")

## 版本兼容性

本插件与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`@deepseek-ai/dsh`）的版本对应关系：

| 插件版本 | 适配 dsh 版本 | 备注 |
|---------|--------------|------|
| 0.1.17 | 0.2.0-rc.2 | 当前版本；复盘 prompt / 记忆快照 / 收尾沉淀段跟随 DSH 语言设置（`locale.preference`），不重启切换即生效；e2e 测试清理竞态修复 |
| 0.1.16 | 0.1.7-rc.2 | 修复降级路径 Config 导出 null——宿主 settings schema() 不排除 null，会炸 settings.describe() 拖垮整份设置文档（同 dsh-continue#4） |
| 0.1.13 | 0.1.7-rc.2 | 修复宿主将 volatile 字段物化为 {} 导致的设置毒化（saneConfigValues 清洗 + 移除 Config 兼容字符串字段） |
| 0.1.12 | 0.1.7-rc.2 | 适配 0.1.7 settings 模型（导出 volatile `Config`，`ctx.settings.update` 持久化），面板改动重启不再丢失 |
| 0.1.11 | 0.1.7-rc.2 | 面板改动只在本次运行内生效（0.1.7 移除了 `ctx.settings.register`），重启还原 |

> **发版约定**：每次发布新版本时，请在上表追加一行，记录该插件版本实际验证所用的 `@deepseek-ai/dsh` 版本。`package.json` 的 `engines.dsh` 声明最低支持版本；本表记录实际验证版本，二者配合使用。
