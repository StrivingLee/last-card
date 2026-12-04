# Last Card relay on Debian 11 / 在 Debian 11 部署 Last Card 中继

**EN.** Ports **80 and 443 are already in use** on `204.141.204.32`. Leave both untouched. The game and WebSocket relay serve HTTPS/WSS on **8443/tcp**. Let's Encrypt validates a DNS TXT record using DNS-01.

**ZH.** `204.141.204.32` 的 **80 和 443 端口已被占用**，请勿改动。游戏页面和 WebSocket 中继在 **8443/tcp** 上提供 HTTPS/WSS。Let's Encrypt 通过 DNS-01 验证 DNS TXT 记录。

## 1. Register DNS / 注册域名

**EN.** Register a free subdomain with deSEC (`*.dedyn.io`) or DuckDNS (`*.duckdns.org`). Set its IPv4 address to `204.141.204.32` and save the provider's DNS API token. Check that its public A record resolves to the VPS. [deSEC registration](https://desec.io/signup?domainType=dynDNS) · [DuckDNS](https://www.duckdns.org/)

**ZH.** 在 deSEC（`*.dedyn.io`）或 DuckDNS（`*.duckdns.org`）注册免费子域名，将 IPv4 地址设为 `204.141.204.32` 并保存服务商的 DNS API 令牌。确认公开的 A 记录指向 VPS。[deSEC 注册](https://desec.io/signup?domainType=dynDNS) · [DuckDNS](https://www.duckdns.org/)

## 2. Install the service / 安装服务

**EN.** On the VPS, run these commands as root from the checked-out repository. The dedicated service account can read the TLS files through its group.

**ZH.** 在 VPS 上进入已检出的代码仓库，以 root 身份运行以下命令。服务使用专用账户，通过所属组读取 TLS 文件。

```sh
apt-get update
apt-get install -y nodejs ca-certificates curl cron openssl
adduser --system --group --no-create-home lastcard
install -d /opt/last-card/relay
install -m 0644 index.html /opt/last-card/index.html
install -m 0644 relay/server.js /opt/last-card/relay/server.js
install -m 0644 deploy/lastcard-relay.service /etc/systemd/system/lastcard-relay.service
install -d -m 0750 -o root -g lastcard /etc/last-card
touch /etc/last-card/fullchain.pem /etc/last-card/privkey.pem
chown root:lastcard /etc/last-card/fullchain.pem /etc/last-card/privkey.pem
chmod 0640 /etc/last-card/fullchain.pem /etc/last-card/privkey.pem
systemctl daemon-reload
systemctl enable --now cron
```

## 3. Issue and renew the TLS certificate / 签发和续期 TLS 证书

**EN.** Install acme.sh under root using its official instructions so its renewal cron job can write the TLS files and reload the service. Use your ACME account email and run one provider's commands below. Enter the DNS token at the hidden prompt. [acme.sh installation and renewal](https://github.com/acmesh-official/acme.sh#1-how-to-install)

**ZH.** 按官方说明以 root 身份安装 acme.sh，使其 cron 续期任务能写入 TLS 文件并重载服务。使用你的 ACME 账户邮箱，选择下面一组命令。在隐藏输入提示中输入 DNS 令牌。[acme.sh 安装与续期](https://github.com/acmesh-official/acme.sh#1-how-to-install)

```bash
acme="$HOME/.acme.sh/acme.sh"
email='you@example.com'
# deSEC
domain='your-name.dedyn.io'
read -r -s -p 'deSEC API token: ' DEDYN_TOKEN; echo
export DEDYN_TOKEN
"$acme" --issue --server letsencrypt --accountemail "$email" --dns dns_desec -d "$domain" --keylength ec-256
unset DEDYN_TOKEN
```

```bash
acme="$HOME/.acme.sh/acme.sh"
email='you@example.com'
# DuckDNS
domain='your-name.duckdns.org'
read -r -s -p 'DuckDNS token: ' DuckDNS_Token; echo
export DuckDNS_Token
"$acme" --issue --server letsencrypt --accountemail "$email" --dns dns_duckdns -d "$domain" --keylength ec-256
unset DuckDNS_Token
```

**EN.** Keep the root acme.sh configuration private. It stores the DNS credentials for automatic renewal. The first install puts the files in place so systemd can start the relay. The second registers the reload hook. On renewal, the hook restores `root:lastcard` ownership and mode `0640` on both TLS files before sending SIGHUP. Established games stay connected while the relay loads the new certificate. [acme.sh certificate installation](https://github.com/acmesh-official/acme.sh#3-install-the-certificate-to-apachenginx)

**ZH.** 请保护 root 的 acme.sh 配置，其中保存了自动续期所需的 DNS 凭据。第一次安装将证书复制到服务目录，供 systemd 启动中继。第二次安装登记重载命令。每次续期后，该命令先将两个 TLS 文件的属主和属组设为 `root:lastcard`，并将权限设为 `0640`，再发送 SIGHUP。中继加载新证书时，已有游戏连接继续运行。[acme.sh 证书安装](https://github.com/acmesh-official/acme.sh#3-install-the-certificate-to-apachenginx)

```sh
"$acme" --install-cert -d "$domain" --ecc \
  --fullchain-file /etc/last-card/fullchain.pem --key-file /etc/last-card/privkey.pem
chown root:lastcard /etc/last-card/fullchain.pem /etc/last-card/privkey.pem
chmod 0640 /etc/last-card/fullchain.pem /etc/last-card/privkey.pem
systemctl enable --now lastcard-relay
"$acme" --install-cert -d "$domain" --ecc \
  --fullchain-file /etc/last-card/fullchain.pem --key-file /etc/last-card/privkey.pem \
  --reloadcmd 'cd /etc/last-card && chown root:lastcard fullchain.pem privkey.pem && chmod 0640 fullchain.pem privkey.pem && systemctl reload lastcard-relay'
```

## 4. Open 8443 and verify / 放行 8443 并验证

**EN.** Allow inbound **8443/tcp** in the VPS provider firewall and any enabled host firewall. For an existing UFW setup, run `ufw allow 8443/tcp`. From another device, check the publicly trusted HTTPS endpoint with the chosen subdomain.

**ZH.** 在 VPS 服务商防火墙和已启用的主机防火墙中放行入站 **8443/tcp**。如果已经在用 UFW，运行 `ufw allow 8443/tcp`。从另一台设备使用注册的子域名验证 HTTPS 端点和证书。

```sh
curl --fail "https://${domain}:8443/healthz"
# {"ok":true,"rooms":0,"clients":0}
```

**EN.** Open `https://<subdomain>:8443/` and host a room. This page selects the relay automatically. To use it from GitHub Pages, append `?relay=wss%3A%2F%2F<subdomain>%3A8443%2Fws` or set `DEFAULT_RELAY = 'wss://<subdomain>:8443/ws'` in the published `index.html`. Send the invite generated by the game so guests select the same relay.

**ZH.** 打开 `https://<subdomain>:8443/` 并创建房间。这个页面会自动选择中继。若从 GitHub Pages 使用它，可以附加 `?relay=wss%3A%2F%2F<subdomain>%3A8443%2Fws`，或在发布的 `index.html` 中设置 `DEFAULT_RELAY = 'wss://<subdomain>:8443/ws'`。发送游戏生成的邀请链接，让访客使用同一个中继。
