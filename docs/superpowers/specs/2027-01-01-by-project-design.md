# By Project 跨主机终端视图

保留 By Host 为默认视图，记住用户上次的选择。

## 使用场景

打开 `ai-proxy`，在本机写代码，到 Desktop 跑测试，再去 NAS-home 看容器日志。三台机器各有自己的目录、权限和进程。用户切换任务时只需点一次项目名，回来后继续操作上次的 Tab 和分屏。

| 同一条 Tab 栏 | 所属 Workspace | 项目在该工作区的起始目录 |
| --- | --- | --- |
| dev · Local | ai-proxy | `~/codes/mine/ai-proxy` |
| tests · Desktop | proxy-tests | `~/dev/ai-proxy` |
| logs · NAS-home | proxy-logs | `/volume1/docker/ai-proxy` |

项目名由用户指定，可以包含多个仓库或没有 Git 的部署目录。项目只组织终端，代码、文件、分支和环境变量各自在原主机上管理。

## 交互

- 侧栏顶部切换 **By Host / By Project**。切换时保留当前终端，自动定位到所属项目或主机。未加入项目的 Tab 按所属 Workspace 列在 **Unassigned** 下。Agents 和等待提醒继续覆盖所有主机，点击时定位到对应项目、Tab 和分屏。
- **Projects 旁的 ＋** 创建项目，只需填写名称。Host 默认留空，选择主机时才显示起始目录并随项目打开第一个 Tab。右键单个 Tab 可以加入项目、移到其他项目或从项目移除，均保留原终端。
- **空项目** 不分配 Workspace 或 PTY。点击 **Open first tab**、Tab 栏的 **＋** 或按 **⌘T** 后，可以选择主机和起始目录，也可以指定已有 Workspace。取消后项目保持为空。切回 By Host 时恢复上一个工作区。
- 项目行显示名称、关联主机和 Tab 数。跨主机的项目可能同时处于不同分支，所以状态栏显示当前分屏所在的主机、工作区、路径和分支。每个 Tab 始终带有主机文字标签，标题过长时优先保留主机名。
- **Tab 栏的 ＋ 或 ⌘T** 在当前 Workspace 中继承焦点分屏的目录。**旁边的 ▾** 允许重新选择主机、Workspace 和起始目录。项目按 Workspace 记住起始目录，临时执行 `cd` 不改变设置。
- Workspace 可选。选定已有 Workspace 时，只把新开的 Tab 加入项目。省略时使用该主机的 **Uncategorized**，第一次需要时才创建，直接使用它的第一个 Tab。该 Workspace 由专用 ID 前缀识别，多个项目可以共用。用户自行创建的同名工作区保持独立。
- 分屏沿用所属 Tab 的主机。按数字跳转、切换 Tab 和拖动排序遵循当前视图的可见顺序。平台修饰键沿用现有规则。跨主机拖动只调整项目中的显示位置。

## 范围与边界

Project 和 Workspace 分别组织 Tab。每个 Tab 由一台主机上的一个 Workspace 管理，在本机最多加入一个 Project。同一 Workspace 内的不同 Tab 可分属不同项目，一个项目也可以使用同一主机的多个 Workspace。在 By Host 或其他客户端新开的 Tab 默认留在 Unassigned。

| 操作或状态 | 预期结果 |
| --- | --- |
| 移除 Tab、解除工作区关联或移除项目 | 仅受影响的 Tab 回到 Unassigned，PTY 和历史保留。 |
| 关闭分屏或 Tab | 仅操作真实所属的目标，沿用权限和终止提示。选中相邻可见 Tab。关完最后一个 Tab 保留项目与目录，可再次打开。 |
| 批量关闭 | 项目视图第一版隐藏跨主机批量关闭入口，避免误终止其他机器上的进程。By Host 保持原行为。 |
| 主机离线或只读 | 保留标签和可用的缓存，明确标注状态。新建前分别提供重连或接管该 Workspace 的入口。其他主机可继续操作。 |
| 目录不存在或无权限 | 提示修改目标目录，禁止静默改到本机或主目录。路径由目标主机解释。 |
| 远端 Workspace 已删除 | 权威快照确认后将关联标为失效，提供重新关联或移除。临时断线不清理关联。 |

## 实现

客户端使用 `yterminal.projects` v2 保存项目 ID、名称、起始目录、成员顺序和上次选中的 Tab。每条目录记录包含 `hostId / workspaceId / rootCwd`，成员由有序的 `hostId / workspaceId / tabId` 唯一确定。升级时一次性保留旧版已关联的 Tab 和顺序。只存引用，终端内容和会话状态继续由各主机的 agent 管理。项目组织仅在当前客户端生效，其他客户端仍能看到所属 Workspace 内真实的增删操作。

1. 在独立的 project store 保存关联，在 layout store 保存视图选项。纯函数从当前 Workspace 快照生成侧栏与可见 Tab，保留每个 Tab 的真实所属关系。只追加显式加入的 Tab，已有排序在刷新后保留。
2. 让 `WorkspaceSidebar`、`TabBar`、`App` 快捷键和跳转入口复用同一份可见列表。选中 Tab 时一次更新真实的活动 Workspace 和 Tab。终端挂载、Git、文件、接管及关闭都使用真实 ID。切换视图不创建、销毁或重新绑定 PTY。
3. 复用 `makeWorkspace` 创建首个 Tab，传入目标目录。通过现有操作队列等待 agent 确认后再完成关联。跨主机新建显式传目标目录，同主机快捷新建复用 `addTabInheritingCwd`。连续点击同一主机时复用正在创建的 Workspace。
4. 项目聚合沿用现有 Workspace 协议。使用目标主机的 `home_dir` 展开路径，通过 `validate_directory_v1` 探测能力，旧版本通过文件服务校验目录。不要把聚合列表当成一个共享 Workspace 提交给 agent。

## 验收重点

- 在本机进入子目录后，⌘T 继承子目录。选择 Desktop 后，新 Tab 使用 Desktop 配置的起始目录。切回 By Host 时仍聚焦同一分屏，滚动历史不变。
- 在已有 4 个 Tab 的 Workspace 新开第 5 个 Tab，确认项目只显示新增的 1 个，By Host 显示 5 个，其他 4 个的项目归属不变。模拟远端新增 Tab、断线和重连，确认无重复项，其他主机仍可输入。
- 在项目视图改名、分屏、关闭或接管远端 Tab，只有所属 Workspace 收到对应操作。解除关联后从 By Host 仍能回到原会话。
- 验证空项目、未归类工作区、离线主机、目录错误和远端拒绝创建时的恢复操作。现有 By Host 用户升级后无需迁移或重建会话。
