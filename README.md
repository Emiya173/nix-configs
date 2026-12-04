# 多主机 NixOS 配置

使用 Flake、NixOS 模块、nix-wrapper-modules 和 Hjem 管理私人电脑与工作机，统一 **Umbriel + Noctalia Shell** 桌面、中文输入、终端和开发工具，并按主机选择硬件、网络服务与应用。

当前支持 `x86_64-linux`。基础包集为 `nixos-26.11`，部分应用通过 [nixpkgs-multiverse](https://github.com/fzakaria/nixpkgs-multiverse) 使用 unstable 二进制；输入的具体提交由 [flake.lock](flake.lock) 锁定。

钉钉和百度网盘的 FHS 运行环境均使用 26.11。钉钉主程序可以在没有系统 GTK2 的环境中打开窗口，随附的 `doctor` 诊断工具仍依赖 GTK2。百度网盘的原生引擎在登录前需要 GTK2 和 gtkmm 2.4。客户端从两个固定版本的 Debian 13 软件包提取四个共享库，放在自己的私有目录中，其余 C++ 运行库来自 26.11。

## 主机与功能

| 主机 | 用途与硬件 | 主机专属配置 |
| --- | --- | --- |
| [`present-pc`](hosts/present-pc/configuration.nix) | 私人电脑，AMD 显卡，双 DP 显示器 | AMD/ROCm、Steam/Lutris/Wine、Waydroid、Sunshine、投屏与虚拟输出、VoidMaker 入口 |
| [`arch-pc`](hosts/arch-pc/configuration.nix) | 工作机，Intel UHD 770，单 HDMI 显示器 | 工作应用、Android/ADB 工具、xlog、DAE、EasyConnect、Hysteria 与反向隧道、wayvnc、KVM/libvirt 与 virt-manager |

两台主机共享桌面与基本操作习惯，工作机关闭娱乐功能、投屏和 VoidMaker 入口。功能选择集中在 [flake.nix](flake.nix) 的 `desktopFeatures`；硬件与系统服务由各自主机的模块导入和覆盖决定。

### 共享环境

- **桌面**：Umbriel 滚动平铺，Noctalia Shell 面板、启动器、通知、剪贴板、壁纸与动态主题，Noctalia Greeter 登录和 Shell 锁屏；通过 XWayland 运行 X11 应用。
- **中文与外观**：Fcitx5 + Rime、雾凇词库与小鹤双拼；HarmonyOS Sans SC 界面字体、FiraCode Nerd Font Mono 等宽字体及 Noto CJK 中文回退。
- **终端**：Kitty、Fish、Starship、Atuin、fzf、zoxide、bat、eza、Yazi、lazygit，以及 nix-index/comma 命令查找。
- **开发**：VS Code、Git、direnv/nix-direnv，以及 Rust、Node.js、Java、Python、C/C++、Go、Zig、Haskell、Typst 等工具；项目自己的 devShell 与 lock 由各项目维护。
- **编辑器**：Nixvim 提供语言服务、补全与格式化、日志高亮、Markdown 浏览器预览、Git 改动与 blame、跨文件搜索替换、会话恢复、标记显示、大文件模式和浮动终端；普通模式下，`Space -` 向下分屏、`Space |` 向右分屏、`Space =` 均分窗口，`Ctrl+h/j/k/l` 切换窗口、`Ctrl+方向键` 调整大小，`Ctrl+w c` 关闭当前窗口；which-key 提供英文分组与图标提示。
- **应用**：Chromium、Brave、WPS、QQ、飞书、百度网盘、ChatGPT/Codex 桌面入口与独立 Codex CLI；Luciole、Ark、OBS、ffmpeg、mpv、图像查看与截图工具。
- **系统**：CachyOS LTO 内核、UEFI GRUB、zram 与磁盘 swap、PipeWire、NetworkManager、蓝牙、Tailscale、OpenSSH、Docker、nix-ld 和 AppImage 支持。

Nixvim 普通模式下，`gd` 跳转定义、`gi` 跳转实现、`gr` 查找引用、`gy` 跳转类型定义；`Space l` 是 LSP 菜单，包含跳转、重命名、代码操作和格式化等功能。快捷键及 which-key 提示在启动时注册，实际跳转需要当前文件连接支持对应功能的语言服务。Neovim 默认的 `gr` 子菜单已移除，避免与 `gr` 查找引用冲突。

两台主机共用 [nix-cachyos-kernel release 分支](https://github.com/xddxdd/nix-cachyos-kernel/tree/release)的 x86-64-v3 内核，私人主机另外启用 `scx_lavd`。版本、源码与工具链随 flake 输入锁定；缓存配置见 [modules/nix.nix](modules/nix.nix)。

首次从尚未配置 Lantian 缓存的系统切换时，可为这次构建传入上游缓存设置。激活后直接运行 `nh os switch .` 即可。

```sh
env NIX_CONFIG='extra-substituters = https://cache.lantian.pub/lantian?priority=60
extra-trusted-public-keys = lantian:WVGO7vsRMSEN+h7Lp7kv6SAmrkEXgUGbbXm7jMDjBuQ=' nh os switch .
```

工作机另有 Android Studio、Beyond Compare、钉钉、腾讯会议、LocalSend、JDK 11、Maven、ADB 脚本和 xlog 解码工具；私人主机另有游戏、串流及 Blender 等应用。完整包清单见 [modules/packages.nix](modules/packages.nix)、[modules/user/packages.nix](modules/user/packages.nix)、[modules/user/desktop.nix](modules/user/desktop.nix)、[modules/user/dev.nix](modules/user/dev.nix) 和 [hosts/arch-pc/user.nix](hosts/arch-pc/user.nix)。

`arch-pc` 登录 Umbriel 后，依次启动飞书和 Chromium，两个窗口都放在工作区 1，各占半列宽。Chromium 恢复上次会话。后续手动打开的窗口使用正常放置规则。配置与脚本位于 [hosts/arch-pc/user.nix](hosts/arch-pc/user.nix) 和 [hosts/arch-pc/session-startup.sh](hosts/arch-pc/session-startup.sh)。

### 工作机 Windows 虚拟机

`arch-pc` 通过 [hosts/arch-pc/win11.nix](hosts/arch-pc/win11.nix) 和 XML 模板声明完整 `win11`：KVM/libvirt、4 核/8 GiB、128 GiB 初始磁盘、UEFI、TPM 2.0、NAT 与 virtiofs。UUID、MAC、SATA 系统盘和 e1000e 网卡沿用现有安装；磁盘缺失但已有旧状态时拒绝创建新盘，已有磁盘不覆盖。共享目录 `/srv/vm-share`、默认 ACL 和新镜像 NOCOW 由 NixOS 管理，Windows 侧安装一次 WinFsp/VirtIO FS 后通常显示为 `Z:`。

激活后 NAT 网络自动就绪，虚拟机自动注册但不启动；可在 virt-manager 或通过 `sudo win11-vm start` 手动启动 Windows。`sudo win11-vm backup <新目录>` 在 Windows 完全关机后保存独立磁盘、NVRAM、TPM、共享文件和校验清单；新机器先应用配置，再执行 `sudo win11-vm restore <备份目录>` 预览、加 `--apply` 恢复。没有备份时，准备固定路径的 Windows/VirtIO ISO 后从空白磁盘安装。完整安装、迁移、备份恢复和存储说明见 [WIN11.md](WIN11.md)。

## 配置结构

```text
.
├── flake.nix / flake.lock       # 输入、主机组装、功能选择和构建输出
├── hosts/<hostname>/
│   ├── configuration.nix       # 主机系统入口与覆盖
│   ├── hardware-configuration.nix
│   ├── displays.nix            # 显示器配置
│   ├── paths.nix               # 用户目录、仓库和外部项目路径
│   └── user.nix                # 可选的主机专属用户设置
├── modules/
│   ├── user/                   # 共享用户环境，入口为 default.nix
│   └── workstation/            # 工作机网络及 DAE 服务
├── overlays/                   # 包集覆盖和 Multiverse 精选包入口
├── nur/                        # 独立 Git submodule：软件包、补丁与测试
├── packages/                   # 系统专用订阅中继和工作脚本
├── assets/                     # 静态资源
├── scripts/                    # 验证和维护工具
└── tests/                      # 自动化测试
```

[flake.nix](flake.nix) 中的 `mkHost` 加载主机系统入口和共享用户环境，通过 `specialArgs` 传入主机路径、显示器与功能选择。主机专属用户设置从其系统入口显式导入。

配置优先使用原生 NixOS 模块；Kitty、Fastfetch 和 btop 使用 nix-wrapper-modules；Hjem 管理剩余固定位置的文件链接。Noctalia 设置、GTK CSS、Qt 配色和 Kitty 动态主题保持可写。个人 Git identity 位于用户配置中，共享行为由 [modules/user/git.nix](modules/user/git.nix) 管理。

稳定包集在 flake 中配置一次，由两台主机、Nixvim、检查和开发环境共享。[overlays/default.nix](overlays/default.nix) 中的 `pkgs.unstable` 只提供 Atuin、DAE、Hysteria 和 LocalSend，使用 Multiverse 的 `fast.version` 直接引用缓存输出，避免求值整套 unstable，也不用解析完整的修订历史。`unstableVersions` 固定这些包的版本；更新 `multiverse` 输入只更新索引，同版本的缓存构建可能随之变化。升级应用时，修改对应版本并运行 `./scripts/check.sh`。

fast 包依赖上游二进制缓存，没有可供覆盖或从源码重建的 `drvPath`；索引缺失时直接报错，不会静默退回慢速求值。需要 `.override` 或完整派生时，应显式选择 Multiverse 的普通接口。首次使用需要下载固定哈希的索引，求值时也可能补齐缓存输出。QQ 的配方、源码哈希和更新脚本由 [nur/pkgs/qq](nur/pkgs/qq/) 维护，使用稳定依赖，系统 overlay 保留 Wayland 参数，不再为 QQ 下载 unstable 源码树；CachyOS 继续保留其独立工具链和缓存。

Noctalia Shell 和 Umbriel 使用 NixOS 26.11 自带的系统模块与软件包。Umbriel 的用户配置沿用上游 Hjem 模块；Luciole 和 Noctalia Greeter 使用各自的官方 flake。Luciole 负责目录和打开／保存对话框，Umbriel portal 提供屏幕共享。

### 修改入口

| 要调整的内容 | 配置位置 |
| --- | --- |
| 硬件、磁盘 UUID 与挂载 | `hosts/<hostname>/hardware-configuration.nix` |
| 显示器与主机运行路径 | `hosts/<hostname>/displays.nix`、`paths.nix` |
| 主机专属服务与系统覆盖 | `hosts/<hostname>/configuration.nix` |
| 主机专属应用、shell 与用户服务 | `hosts/<hostname>/user.nix` |
| Umbriel 窗口、输入与 Noctalia 集成 | [modules/user/umbriel.nix](modules/user/umbriel.nix) |
| 终端、shell 与文件管理器 | [wrappers.nix](modules/user/wrappers.nix)、[shell.nix](modules/user/shell.nix)、[yazi.nix](modules/user/yazi.nix) |
| Nixvim 插件、行为与快捷键 | [modules/user/nvim.nix](modules/user/nvim.nix) |
| Fcitx5、Rime 方案与词库 | [input-method.nix](modules/input-method.nix)、[用户输入法配置](modules/user/input-method.nix) |
| 外观、默认应用与字体 | [desktop.nix](modules/user/desktop.nix)、[fonts.nix](modules/user/fonts.nix) |
| 用户文件与 XDG 目录 | [modules/user/home.nix](modules/user/home.nix) |
| 自定义包与包集选择 | [nur/](nur/)、[overlays/default.nix](overlays/default.nix) |

## 构建与验证

需要已安装 Nix，并启用 `nix-command` 和 `flakes`：

```bash
git clone --recurse-submodules https://github.com/Emiya173/nix-configs.git
cd nix-configs
./scripts/check.sh

nh os build .                 # 构建并查看差异
nh os switch .                # 在目标主机激活配置
```

已有 checkout 使用 `git submodule update --init --recursive` 初始化 `nur/`。现有主机的 hostname 与 flake 输出同名，`nh` 可选择本机配置。Git 形式的 flake 只包含已跟踪文件；[scripts/check.sh](scripts/check.sh) 使用 `path:` 输入，可以检查尚未暂存的新增文件。

Fcitx5 默认选择 Rime，使用小鹤双拼、简体和锁定版本的雾凇词库，并通过 `rime-moegirl` 补充萌娘百科词条。萌娘词条最低词频设为 10,000，避免上游缺少词频时排在候选末尾；更高的上游词频保持不变。萌娘词库包、用户目录中的词库链接与导入关系一并声明，使 switch 前启动的 Fcitx5 也能找到新增词库，并保留原有的 `rime_ice` 学习词库名称。Hjem 管理用户 profile、Rime 补丁和词库入口；激活前自动将冲突旧文件保存到 `~/.local/state/fcitx5/config-handover-*/`，激活后通知当前 Fcitx5 会话重新部署。`rime_ice.userdb`、词频、同步数据和编译缓存保持可写，不纳入 Nix store。

| 命令 | 用途 |
| --- | --- |
| `./scripts/check.sh` | 在同一求值进程中检查两台主机的完整配置，再检查 flake 输出，不构建系统 |
| `./scripts/check.sh checks` | 构建格式、脚本及自动化测试检查 |
| `./scripts/check.sh packages [包名…]` | 构建全部或指定维护包 |
| `./scripts/check.sh system <hostname>` | 构建指定主机的完整系统，不激活 |
| `nix flake update [输入名]` | 更新全部或指定输入的锁定版本 |
| `nix develop` | 进入包含 nixfmt、ShellCheck 的仓库维护环境 |

发行版升级入口为 [scripts/bump-release.sh](scripts/bump-release.sh)。`system.stateVersion` 是状态兼容基线，不随发行版自动更新。开发约定、验证要求与新增主机注意事项见 [AGENTS.md](AGENTS.md)。

## 自定义软件包

本机的 Codex CLI、DW-Proton、UMU、nix-tree 和 ChatGPT 桌面版来自锁定的 nixpkgs。ChatGPT 的本地启动器保留 `codex-desktop` 入口，并读取 `~/.config/chatgpt-flags.conf` 中每行一个的参数。QQ、xlog、百度网盘和钉钉等软件包使用 [nur/](nur/) 中独立维护的配方。

维护包通过 flake 的 `packages` 输出提供，可单独构建。NUR 的修改先在子模块提交和推送，再更新主仓库 gitlink；主仓库的 `nix flake update` 不会更新子模块。包说明与独立验证入口见 [nur/README.md](nur/README.md)。

## 工作机服务与运行状态

工作网络集中在 [modules/workstation/](modules/workstation/)，包括 DAE、EasyConnect、Hysteria、反向 SSH/VNC 隧道及 wayvnc。服务、状态路径和部署说明见 [WORKSTATION.md](WORKSTATION.md)。

仓库声明软件与配置结构；登录密码 hash、SSH/GPG/ADB 私钥、订阅 URL、VPN 凭据、xlog 解码密钥及应用登录状态独立保存在目标主机，不写入 Git 或 Nix store。用户文件、Noctalia 可变设置、Rime 学习数据、SDK 和外部工具链也需要独立准备或保留。

## 存储与新主机

现有主机使用 Btrfs，将 home、Nix store 和快照放在独立子卷。btrbk 定时维护根目录与 home 的本地快照，并配合 scrub、SMART 监控和 fstrim；当前没有异机备份目标。具体布局见各主机硬件配置，私人主机的快照策略见 [modules/snapshots.nix](modules/snapshots.nix)。Nix store 自动优化与定时清理由 [modules/nix.nix](modules/nix.nix) 管理。

适配新主机时，在 `hosts/<hostname>/` 声明硬件、显示器、路径和主机差异，注册 flake 输出并补齐验证入口。现有 UUID、显示器名称和路径均对应已有机器，不能直接照搬；新主机所需清单及完整验证要求见 [AGENTS.md](AGENTS.md)。
