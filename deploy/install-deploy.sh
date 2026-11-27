#!/bin/bash
# Один раз на сервере (root): выкладка с GitHub по подписанным коммитам + SSH ещё и на порту 443.
#   bash install-deploy.sh <доверенный коммит> <файл с открытым ключом подписи>
# Файлы ogp-deploy.sh, ogp-deploy.service, ogp-deploy.timer должны лежать рядом.
set -euo pipefail
BASE="$1"
PUBKEY_FILE="$2"
HERE="$(cd "$(dirname "$0")" && pwd)"

command -v git >/dev/null || { apt-get update -qq && apt-get install -y -qq git; }

# --- выкладка с GitHub ---
install -m 755 "$HERE/ogp-deploy.sh" /usr/local/bin/ogp-deploy
install -m 644 "$HERE/ogp-deploy.service" "$HERE/ogp-deploy.timer" /etc/systemd/system/
mkdir -p /etc/ogp-deploy /var/lib/ogp-deploy
echo "Gora009@users.noreply.github.com $(cat "$PUBKEY_FILE")" > /etc/ogp-deploy/allowed_signers
chmod 644 /etc/ogp-deploy/allowed_signers
echo "$BASE" > /var/lib/ogp-deploy/trusted_base
rm -f /var/lib/ogp-deploy/rejected

# --- SSH ещё и на 443 (22 остаётся): провайдеры чаще режут SSH именно на 22 ---
if ss -ltnH 'sport = :443' | grep -q .; then
  echo "порт 443 уже занят — SSH на нём не включаю"
elif systemctl is-enabled ssh.socket >/dev/null 2>&1 && systemctl is-active ssh.socket >/dev/null 2>&1; then
  mkdir -p /etc/systemd/system/ssh.socket.d
  printf '[Socket]\nListenStream=\nListenStream=0.0.0.0:22\nListenStream=[::]:22\nListenStream=0.0.0.0:443\nListenStream=[::]:443\nBindIPv6Only=ipv6-only\n' \
    > /etc/systemd/system/ssh.socket.d/ports.conf
  systemctl daemon-reload
  systemctl restart ssh.socket
else
  printf 'Port 22\nPort 443\n' > /etc/ssh/sshd_config.d/10-ports.conf
  sshd -t
  systemctl restart ssh
fi
if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then ufw allow 443/tcp; fi

# fail2ban следит за обоими портами
if [ -d /etc/fail2ban ]; then
  if [ -f /etc/fail2ban/jail.local ] && grep -q '^\[sshd\]' /etc/fail2ban/jail.local; then
    sed -i '/^\[sshd\]/,/^\[/{/^port[[:space:]]*=/d}' /etc/fail2ban/jail.local
    sed -i '/^\[sshd\]/a port = 22,443' /etc/fail2ban/jail.local
  else
    printf '\n[sshd]\nport = 22,443\n' >> /etc/fail2ban/jail.local
  fi
  systemctl restart fail2ban
fi

systemctl daemon-reload
systemctl enable --now ogp-deploy.timer
echo "готово: SSH слушает:"; ss -ltnH | awk '{print $4}' | grep -E ':(22|443)$'
systemctl list-timers ogp-deploy.timer --no-pager | head -3
