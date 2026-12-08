# Changelog

## 2.0.0

首个公开发布。

- 改为**按工作区的双向开关**（输入框工具条「Low 标签」）：ON 主动打上 DSH 沙箱使用的 Low 完整性标签，OFF 恢复 Medium。
- 设置按工作区路径存储，同一工作区的所有会话共享并同步。
- 没有记录的工作区显示文件夹的真实标签，不再出现「显示 ON 实际 Medium」。
- OFF 状态在 agent 空闲、会话关闭、启动、宿主退出时重新校正；ON 状态在启动时重新校正。
- 新增 `sandbox_workspace_label` 工具（`status` / `set`）。
- 新增 8 种语言的插件元数据与插件详情图。

## 1.0.0

内部初版（未发布）：对所有已知工作区自动回收 Low 标签。

---

## 2.0.0 (English)

First public release.

- The per-workspace **bidirectional switch** in the composer toolbar: ON applies the Low integrity label DSH's sandbox uses, OFF restores Medium integrity.
- The setting is stored per workspace path and shared by every session in it.
- A workspace without a stored record shows the folder's real label instead of assuming ON.
- OFF is re-asserted after the agent goes idle, on session close, at startup, and at Host exit; ON is re-asserted at startup.
- Adds the `sandbox_workspace_label` tool (`status` / `set`).
- Adds locale metadata for eight languages and the plugin detail image.

## 1.0.0

Internal, never published: reclaimed the Low label for every known workspace.
