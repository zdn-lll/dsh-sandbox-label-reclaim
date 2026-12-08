# 沙箱完整性标签回收（Sandbox label reclaim）

一个**按工作区**控制 Windows「低完整性标签」的插件：在输入框工具条里加一个开关，
决定这个工作区要不要打上 DSH 沙箱使用的 Low 标签。

开关位置：输入框左侧控件区，紧挨「完全权限」与「火力全开」，文字为 **`Low 标签`**。

> English README: [README.en.md](README.en.md)

## 安装

### 从 npm（推荐）

DSH 左侧「插件」→ 添加插件，输入包名：

```
dsh-sandbox-label-reclaim
```

也可以让 agent 调 `plugin_manager` 的 `install_bundle`，`target` 填同一个包名。
装好后插件页会多出「沙箱完整性标签回收」，输入框工具条出现 `Low 标签` 开关。

### 从 GitHub 源码

```bat
git clone https://github.com/zhangdingnian/dsh-sandbox-label-reclaim.git
```

DSH →「插件」→ 添加插件 → 选择克隆下来的目录（本地目录是 link 安装，改完文件重载插件即可生效）。

### 要求

- Windows（该标签机制只存在于 Windows ACL 沙箱）。
- DSH `>= 0.2.2-rc.1`、Node `>= 22.19`。
- 不需要管理员权限：标签写入使用目录所有者的权限。

## 问题背景

DSH 的 Windows 沙箱（`@deepseek-ai/dsh-sandbox-windows-acl`）会为每个工作区落一份
常驻写入授权。这份授权是同一次 `SetNamedSecurityInfoW` 里的三处安全描述符修改：

| 修改 | 作用 |
|---|---|
| 工作区能力 SID 的 Allow ACE | 允许受限子进程写入该目录 |
| `Everyone:(CI)(DENY)(DC)` | 收回 Everyone 的「删除子项」环境权限 |
| `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)` | 让低完整性子进程能写入 |

模块注释把这套授权定义为**跨会话复用缓存**，因此永不撤销。标签是可继承的，
目录内所有文件（包括安装包、工具）都会被染成 Low 完整性。

问题在于它会**漏出 DSH**：低完整性进程写不进 Medium 的 `%TEMP%`，于是用户双击
该目录里的安装包时得到：

```
安装程序不能创建目录 "%TEMP%\is-XXXXX.tmp"。
错误 5: 拒绝访问。
```

重装、以管理员运行、关杀毒软件都没用——标签在文件夹上，不在程序里。

## 开关语义

| 状态 | 含义 |
|---|---|
| **ON**（`Low 标签`） | 文件夹带上 DSH 沙箱所用的 Low 完整性标签。打开时**立即写入**（根目录可继承标签，一次传播整棵树）。 |
| **OFF**（`已保持 Medium`） | 文件夹保持 **Medium** 完整性，里面的安装包可以正常创建 `%TEMP%`。 |

- 设置**按工作区**存储，键是规范化后的文件夹路径，所以同一工作区里的所有会话
  读写同一条记录；按钮每 5 秒重读一次，两个会话同时开着也会同步。
- **没有记录时显示文件夹的真实标签**：DSH 从没打过标签的工作区会显示 OFF，
  不会出现「明明显示 ON、实际是 Medium」的假象。
- 点击是乐观更新：先翻转界面，以宿主返回为准；失败会回滚并标红。

## 生效时机

- **ON**：切换时立即打上标签；启动时对有记录且为 ON 的工作区重新校正。
- **OFF**：切换时立即恢复 Medium。DSH 在下一次沙箱写入时会重新打上标签（那是
  沙箱能写的前提），所以插件还会在下列时机再改回 Medium：
  - agent 进入 **idle**（`agent/status`，防抖约 1.2 秒）；
  - 该工作区的会话被 **disposed**；
  - **启动**时；
  - **宿主退出**时（detached janitor，崩溃/强杀也能收尾）。
- **没有记录的工作区，启动时一个字节都不碰。**

## 标签怎么写

- **打 Low**：`icacls "<目录>" /setintegritylevel (OI)(CI)L`
  根目录写可继承标签，Windows 一次性向全树传播；抽样发现仍带**显式** Medium
  标签的子文件（从别处复制/移动进来的）再逐个 `icacls "<文件>" /setintegritylevel L`。
- **恢复 Medium**：同样形状反过来写 `(OI)(CI)M`。实测 200 文件树约 **130 ms**，
  46k 文件树用 `/T` 要**数分钟**——所以默认走继承传播，不用 `/T`。
- 沙箱 ACE 与 `Everyone` 删除拒绝**保持不动**：它们是 DSH 的复用缓存，不影响
  可执行文件以什么完整性启动。

## 配置

```yaml
- id: sandbox-label-reclaim
  name: dsh-sandbox-label-reclaim
  config:
    repairOnIdle: true        # OFF 工作区在 agent 空闲后重新校正
    idleDelayMs: 1200
    repairOnExit: true        # 宿主退出时用 detached janitor 收尾
    deep: false               # false = 只写根标签 + 继承传播
    timeoutMinutes: 30        # 单次 icacls 的超时预算（超大目录）
```

开关记录在 `%USERPROFILE%\.dsh\sandbox-label-reclaim\workspaces.json`。
删掉某个工作区的条目，就回到「无记录」状态（显示真实标签、插件不干预）。

## 工具

模型侧可以用 `sandbox_workspace_label` 读写同一个开关：

| action | 说明 |
|---|---|
| `status` | 当前会话工作区的开关 + 所有已存记录 |
| `set` | `{ low: true \| false }`，可带 `path` 直接指定工作区 |

## 限制

- 仅 Windows；其他平台插件保持惰性。
- 标签写入在宿主进程完成。DSH 的工具子进程可能是 Low 完整性，无法提高标签；
  宿主不受沙箱限制，所以能写。
- 开关为 OFF 时，沙箱写入那一刻仍需要标签，DSH 会临时重新打上；**恰好在工具调用
  期间**启动的安装包仍可能看到 Low。agent 空闲后会立刻改回 Medium。
- 目录所有者已变更、或位于受保护的系统路径时，会报告为 ineligible，不做修改。

## 诊断

插件日志：`%TEMP%\dsh-sandbox-label-reclaim\plugin.log`

```
09:24:58 apply-low ok   C:\Users\me\Desktop\work (changed)
09:26:01 remote getState C:\Users\me\Desktop\work low=false explicit=false
```

宿主退出后的 janitor 日志：`%TEMP%\dsh-sandbox-label-reclaim\exit-<宿主pid>.json.log`。

## 手工验证

```bat
icacls "C:\path\to\workspace"
rem  出现 Low  ->  Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)

rem  切到 OFF 后
icacls "C:\path\to\workspace"
rem  没有 Low 行  ->  Medium 完整性
```

## 版本 2

版本 1 会对所有已知工作区自动回收标签。版本 2 改成**工作区级双向开关**：
ON 主动打上 DSH 的 Low 标签，OFF 保持 Medium，用户没切过的工作区一律不碰。
