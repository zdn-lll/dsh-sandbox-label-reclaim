# Sandbox label reclaim

中文说明：[README.md](README.md)

## Install

### From npm (recommended)

Open **Plugins** in DSH and add the package name:

```
dsh-sandbox-label-reclaim
```

Or ask the agent to run `plugin_manager` `install_bundle` with the same package
name as `target`. After install, a **Sandbox label reclaim** bundle appears in
Plugins and a **Low label** switch appears in the composer toolbar.

### From source

```bat
git clone https://github.com/zhangdingnian/dsh-sandbox-label-reclaim.git
```

Plugins → Add plugin → pick the cloned directory (a local directory install is
linked, so editing its files and reloading the plugin is enough).

### Requirements

- Windows (the label mechanism exists only in the Windows ACL sandbox).
- DSH `>= 0.2.2-rc.1`, Node `>= 22.19`.
- No administrator rights: the label write uses the folder owner's rights.

The switch sits in the composer toolbar, in the left control group beside the
permission chip. It is labelled **Low 标签 / Low label**.

## The problem

DSH's Windows sandbox (`@deepseek-ai/dsh-sandbox-windows-acl`) materializes one
standing write grant per workspace. That grant is three security-descriptor
edits applied in one `SetNamedSecurityInfoW` call:

| Edit | What it is |
|---|---|
| Allow ACE for the per-workspace capability SID | lets the confined child write there |
| Deny ACE `Everyone:(CI)(DENY)(DC)` | removes the ambient delete-child right |
| `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)` | lets a Low-integrity child write at all |

The module documents the grant as a **cross-session reuse cache** and never
revokes it. The label is inheritable, so every file inside the workspace —
including installers and tools — becomes Low integrity.

A Low-integrity process cannot write to the Medium `%TEMP%`, so the moment a
user double-clicks an installer from such a folder it fails with:

```
安装程序不能创建目录 "%TEMP%\is-XXXXX.tmp"。
错误 5: 拒绝访问。
```

Reinstalling, running as administrator, or disabling antivirus never helps: the
label lives in the folder, not in the program.

## The switch

| State | Meaning |
|---|---|
| **ON** | The folder carries DSH's Low integrity label. Turning it ON applies that label immediately (root + inheritable propagation through the tree). |
| **OFF** | The folder is kept at **Medium** integrity, so an installer started from it can create its `%TEMP%` directory again. |

The setting is stored **per workspace**, keyed by the canonical folder path, so
every session in that workspace reads and writes the same switch. The control,
the Host, and the tool share one record; the control re-reads it every few
seconds, so two open sessions show the same state.

While a workspace has no stored record, the control shows the folder's **actual**
label instead of assuming a value: a workspace DSH never labeled shows OFF even
though the Host default for an unconfigured workspace is "leave it alone".

Enforcement runs both ways:

- **ON**: the label is applied immediately, and re-asserted at startup for
  stored ON workspaces.
- **OFF**: the label is removed immediately; DSH re-applies it the next time a
  confined tool writes there (that is what makes the sandbox work), so the
  plugin reclaims again when the agent goes **idle** (`agent/status`, debounced
  ~1.2 s), when a session of that workspace is **disposed**, at **startup**, and
  when the **Host exits** (a detached janitor survives a crash).

Workspaces with no stored record are never touched at startup.

## Configuration

```yaml
- id: sandbox-label-reclaim
  name: dsh-sandbox-label-reclaim
  config:
    repairOnIdle: true        # reclaim OFF workspaces after the agent goes idle
    idleDelayMs: 1200
    repairOnExit: true        # detached janitor on Host exit
    deep: false               # false = root label + inheritable propagation
    timeoutMinutes: 30        # per-icacls budget for a very large tree
```

Switch state lives in `%USERPROFILE%\.dsh\sandbox-label-reclaim\workspaces.json`;
deleting a workspace entry restores the ON default.

## The tool

`sandbox_workspace_label` exposes the same switch to an agent:

| Action | Result |
|---|---|
| `status` | the calling workspace's switch plus every stored switch |
| `set` | `{ low: true \| false }`, optionally with an explicit `path` |

## How a label write is applied

- **Low** (`icacls "<folder>" /setintegritylevel (OI)(CI)L`): the root label is
  inheritable, so Windows propagates it through the tree in one pass; sampled
  children that keep an explicit Medium label are corrected one by one.
- **Medium** (`... (OI)(CI)M`): same shape in reverse. Measured at ~130 ms for a
  200-file tree, versus minutes for a 46k-file tree with `/T`.
- The sandbox ACEs and the Everyone delete-deny stay in place: they are DSH's
  reuse cache and do not affect how executables start.

## Requirements and limits

- Windows only. On any other platform the plugin stays inert.
- Label writes run in the Host process. DSH tool children may run at Low
  integrity and cannot raise a label; the Host is not sandboxed, which is why
  this works.
- With the switch OFF, a sandboxed tool still needs the label while it runs, so
  DSH re-applies it for that call; an installer started **during** a tool call
  can still see Low. It is reclaimed when the agent goes idle.
- Folders whose owner changed, or under a protected system prefix, are reported
  as ineligible instead of being modified.

## Diagnostics

`%TEMP%\dsh-sandbox-label-reclaim\plugin.log`:

```
09:14:52.503Z remote getState C:\Users\me\Desktop\work
09:14:52.579Z remote setLow  C:\Users\me\Desktop\work
09:14:52.582Z switch OFF C:\Users\me\Desktop\work
09:14:52.7xxZ reclaim ok   C:\Users\me\Desktop\work
```

The exit janitor logs to `%TEMP%\dsh-sandbox-label-reclaim\exit-<host pid>.json.log`.

## Verifying by hand

```bat
icacls "C:\path\to\workspace"
rem  Low label present  ->  Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)

rem  after switching OFF
icacls "C:\path\to\workspace"
rem  no Low label line  ->  Medium integrity
```

## Version 2

Version 1 reclaimed labels automatically for every known workspace. Version 2
replaces that with a bidirectional per-workspace switch: ON applies DSH's Low
label, OFF keeps the folder at Medium, and nothing is touched for a workspace
the user never switched.
