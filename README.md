# <img src="./icon.svg" width="24" height="24" alt=""> 会话清扫 · Session tidy

[![CI](https://github.com/2x-8i11/dsh-session-tidy/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/2x-8i11/dsh-session-tidy/actions/workflows/ci.yml)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey)](https://github.com/2x-8i11/dsh-session-tidy/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-339933)](https://github.com/2x-8i11/dsh-session-tidy/blob/main/package.json)
[![License: MIT](https://img.shields.io/github/license/2x-8i11/dsh-session-tidy)](https://github.com/2x-8i11/dsh-session-tidy/blob/main/LICENSE)
[![Release](https://img.shields.io/github/v/release/2x-8i11/dsh-session-tidy)](https://github.com/2x-8i11/dsh-session-tidy/releases)

会话清扫是 DeepSeek Harness（DSH）插件。它可以结合工作区规则与LLM智能分析，找出工作区里新增或改动的文件，整理临时脚本、日志和中间产物。

兼容 DSH `>=0.4.0-rc.1 <0.5.0`，Node.js 版本要求跟随兼容的 DSH 官方版本。安装说明见[开发文档](https://github.com/2x-8i11/dsh-session-tidy/blob/main/docs/DEVELOPMENT.md#8-安装)。

*以下截图使用模拟的 DSH 深色主题和演示数据。*

<p align="center">
  <img src="https://raw.githubusercontent.com/2x-8i11/dsh-session-tidy/main/docs/images/analysis.png" width="600" alt="会话文件分析面板，显示分类建议与判定理由">
</p>

## 核心功能

- **文件分析**　列出会话新增或改动的文件路径和大小。
- **分类建议**　逐项给出建议清理、待定或建议保留的判定和理由。
- **自主确认**　文件默认全不勾选，由你勾选并确认清理。
- **回收站恢复**　确认清理的文件移入回收站，可按原路径恢复。
- **历史会话**　搜索、筛选并分析其他会话的文件。
- **隐私保护**　默认不读对话，可手动开启深度分析。

## 三步上手

1. **打开面板**。点击会话标题栏的四角星图标，默认自动分析当前会话。也可以在侧边栏的会话菜单点「分析会话文件」，直接分析指定会话。
2. **核对建议**。在「分析详情」逐项查看文件和判定理由，勾选要清理的文件。
3. **确认清理**。点「清理所选」，核对确认框中的文件数量、占用空间和当前回收站保留规则，再确认移入回收站。

分析结果自完成起有效 30 分钟。结果过期，或任一选中文件在确认前发生变化、消失或被替换时，面板会拒绝整批清理，请重新分析。

<p align="center">
  <img src="https://raw.githubusercontent.com/2x-8i11/dsh-session-tidy/main/docs/images/cleanup-confirm.png" width="600" alt="清理确认框，汇总所选文件与回收站保留规则">
</p>

## 如何判断文件是否可以清理

| 判定 | 含义 |
| --- | --- |
| 建议清理 | 临时文件、缓存、生成产物或已被取代的中间版本 |
| 待定 | 现有信息不足，需要人工核对 |
| 建议保留 | 交付物、长期资产或仍可能被引用的文件 |

插件先应用工作区的保留和清理规则，再按目录和文件特征判断，最后只将仍为「待定」的前 200 项交给模型复核。调用模型可能产生费用。

> **批量勾选前，请核对「时间近似」项。**
>
> 缺少会话起始文件记录，或记录得太晚时，插件会按修改时间推断文件归属，并标记「时间近似」。会话开始前就存在、后来被改动的文件也可能列入。「选中建议清理」会一并勾选带此标记的建议清理项。确认框会单独列出这些项的数量，拿不准就取消勾选。

## 管理其他会话

切到「全部会话」，可按「未归档 / 已归档 / 全部」筛选，按标题、工作区路径或会话编号搜索历史会话，也可按最后活跃、创建时间、标题、工作区名或工作区路径排序。列表每次最多显示 100 个会话，找到目标后点「分析」。

<p align="center">
  <img src="https://raw.githubusercontent.com/2x-8i11/dsh-session-tidy/main/docs/images/sessions.png" width="600" alt="历史会话列表与搜索筛选选项">
</p>

## 回收站与文件恢复

在原工作区的会话里告诉助手要恢复的路径，例如：

> 把刚才清理的 notes/draft.md 从回收站恢复回来。

原位置已有同名文件时，恢复的文件会自动改名。移入和恢复均支持跨磁盘安全转移。若回执提示「回收站清单待核实」，先核对工作区与回收站两份可能不完整的文件，保留两份文件直至确认内容。可在「设置 → 会话清扫」打开回收站文件夹。

回收站默认保留 **30 天**，容量上限为 **1 GiB**。超过保留期限的有效批次会整批清除，超过容量上限时从最旧的有效批次开始整批清除。最新有效批次计入容量并受保护。设置页显示正常批次及其容量、异常条目及其中待核实的数量，并提示最近一次自动清退是否受阻。

配置损坏、无法读取或保留策略无效时，自动清退会暂停，文件仍可移入回收站和恢复。修复配置后，下次启动或工具确认移入回收站时按有效策略清退。

## 设置

在「设置 → 会话清扫」中，可以关闭「打开面板时自动分析」，在「跟随当前会话」和「固定模型」之间切换，或开启「深度分析策略（读取会话内容）」。这里也可以查看回收站占用，调整或关闭保留天数和容量上限。

改动会自动保存，页底提供「撤销」。开启深度分析或收紧回收站限制前会弹出确认框。

<p align="center">
  <img src="https://raw.githubusercontent.com/2x-8i11/dsh-session-tidy/main/docs/images/settings.png" width="600" alt="会话清扫的分析策略与回收站设置">
</p>

## 隐私与对话边界

| 方式 | 发送给谁、发送什么 | 写入会话 |
| --- | --- | --- |
| 基础策略（默认） | 不读取对话。向所选分析模型发送待复核文件的信息（如路径、大小和修改时间）、会话编号、工作区路径等 | 否 |
| 深度分析策略 | 向所选分析模型附送限长的对话、工具调用和结果摘录。含敏感信息时，请先确认适合发送 | 否 |
| 「交由被分析会话自行处理...」 | 从面板底部发起，再次确认后将清理流程作为用户消息发给原会话，由它结合完整上下文判断 | 是，清理仍需你确认 |

## 常见问题

<details>
<summary>为什么显示「模型未复核」？</summary>

模型不可用、超时或返回内容无法解析时，面板仍会展示规则判定和理由。可稍后点「重新分析」。

</details>

<details>
<summary>为什么提示清单变了？</summary>

分析可能已过期，或清理过部分文件后清单已更新。点「重新分析」，看过最新清单后再选。

</details>

<details>
<summary>为什么提示「清单可能不全」或有些文件没出现？</summary>

依赖目录和系统文件夹默认跳过。候选文件过多或扫描达到上限时，面板会提示「清单可能不全」。可缩小工作区范围或分批清理。

</details>

<details>
<summary>为什么点了清理，有些文件还在清单里？</summary>

文件确认移入回收站后才会从清单移除。分析过期或选中文件的身份已变化、无法核实时，预检会整批拒绝（409），请重新分析。若面板逐项报告权限、磁盘空间等 I/O 问题，可处理原因后重试对应文件。若回执提示待核实，请先核对工作区与回收站。

</details>

## 许可证

[MIT License](LICENSE)

第三方素材及其许可见[第三方声明](THIRD_PARTY_NOTICES.md)。
