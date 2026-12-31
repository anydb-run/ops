# 在 VPS 上运行 Claude Code（claudette）

claudette 让本机的 claude 命令通过 SSH 调用 VPS 上的 Claude Code，文件、构建和 git 仍留在本机，VPS 只保存 Claude 登录和运行进程。项目地址：https://github.com/oshinop/claudette

## 远程端要求

VPS 需要：

- Claude Code 2.1.319 或更新版本，且已登录
- sshd，并允许 TCP 转发（AllowTcpForwarding，默认开启）
- sshfs（Linux 使用 FUSE 3）
- bubblewrap（bwrap）
- POSIX shell

## Debian / Ubuntu 安装远程端

安装基础依赖：

```sh
apt update
apt install -y curl git sshfs fuse3 bubblewrap ca-certificates
```

安装 Claude Code 并登录（按官方文档选择 native 安装）：

```sh
curl -fsSL https://claude.ai/install.sh | bash
claude --version
claude
```

首次运行 claude 后按提示完成账号登录，确认 `claude -p 'hi'` 可以正常返回。sshd 需允许 TCP 转发：

```sh
sshd -T | grep -i allowtcpforwarding
```

输出应为 yes。若为 no，在 `/etc/ssh/sshd_config` 设置 `AllowTcpForwarding yes` 后重载 sshd。

## NixOS 安装远程端

本仓库的 [claude 模块](../nix/soft/claude.nix) 会安装 claude-code、sshfs 和 bubblewrap，并启用 FUSE（提供 fusermount3）。在 `conf/vps/<host>.js` 的 soft 列表中加入 `SOFT_CLAUDE`（例如 [n1.js](../conf/vps/n1.js)），然后部署：

```sh
./nix/build.js --sys <host>
./nix/deploy.js <host>
```

部署后在目标机登录 Claude：

```sh
ssh <host>
claude --version
claude
```

NixOS 的 sshd 在 [ssh.nix](../nix/boot/ssh.nix) 中配置，AllowTcpForwarding 默认允许，无需额外修改。

## 本机安装和配置 claudette

```sh
curl -fsSL https://raw.githubusercontent.com/oshinop/claudette/main/scripts/install.sh | CLAUDETTE_HOST=<ssh别名> sh
claudette +doctor
ln -s "$(command -v claudette)" ~/bin/claude
```

`~/bin` 需要位于 PATH 中且排在其它 claude 之前。配置写在 `~/.config/claudette/config.toml`，常用项：

```toml
host = "n1"            # VPS 的 ssh 别名、user@host 或地址
browser = "managed"    # 或 installed / none
detach_timeout = "12h"
```

使用前先用终端执行一次 `ssh <ssh别名>` 接受主机密钥，再确认 `ssh -o BatchMode=yes <ssh别名> true` 成功。之后照常运行 `claude`，claudette 会把对应平台的 helper 复制到 VPS 的 `~/.claudette/bin`。

## 验证

```sh
claudette +doctor
claude -p 'hello'
```

`+doctor` 检查 SSH、远程 Claude Code 版本、sshfs、bubblewrap 和 helper。更新 claudette 用 `claudette +update`，远程 helper 会在下一次会话自动更新。升级 Claude Code 在 VPS 上用 Claude Code 自身的升级方式或包管理器完成。
