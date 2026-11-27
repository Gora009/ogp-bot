#!/bin/bash
# Выкладка бота с GitHub без SSH: раз в минуту (ogp-deploy.timer) смотрим ветку main репозитория.
# Новый коммит выкладывается, только если ВСЕ коммиты после доверенной точки подписаны ключом из
# /etc/ogp-deploy/allowed_signers (ключ подписи лежит только на компьютере разработчика). Чужой неподписанный
# коммит — даже при доступе к GitHub — сервер не выложит.
# Этот скрипт и allowed_signers лежат на сервере и из репозитория не обновляются: подменить проверку через git нельзя.
set -euo pipefail

REPO_URL="https://github.com/Gora009/ogp-bot.git"
APP=/opt/ogp-bot
STATE=/var/lib/ogp-deploy
CACHE="$STATE/repo"
SIGNERS=/etc/ogp-deploy/allowed_signers
log() { echo "ogp-deploy: $*"; }

mkdir -p "$STATE"
[ -d "$CACHE" ] || git clone --quiet --bare "$REPO_URL" "$CACHE"
git -C "$CACHE" fetch --quiet --force origin "+refs/heads/main:refs/heads/main"
TIP=$(git -C "$CACHE" rev-parse main)
DEPLOYED=$(cat "$STATE/deployed" 2>/dev/null || true)
[ "$TIP" = "$DEPLOYED" ] && exit 0
# этот коммит уже проверяли и отклонили — не повторяем (и не засоряем журнал)
[ "$TIP" = "$(cat "$STATE/rejected" 2>/dev/null || true)" ] && exit 0

BASE=$(cat "$STATE/trusted_base")
if ! git -C "$CACHE" merge-base --is-ancestor "$BASE" "$TIP"; then
  log "ОТКЛОНЕНО $TIP: история переписана (нет доверенного коммита $BASE)"; echo "$TIP" > "$STATE/rejected"; exit 0
fi
for c in $(git -C "$CACHE" rev-list "$BASE..$TIP"); do
  if ! git -C "$CACHE" -c gpg.format=ssh -c gpg.ssh.allowedSignersFile="$SIGNERS" verify-commit "$c" >/dev/null 2>&1; then
    log "ОТКЛОНЕНО $TIP: коммит $c без подписи разработчика"; echo "$TIP" > "$STATE/rejected"; exit 0
  fi
done

# выкладка: только код и герб, данные (data/, .env) не трогаем
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
git -C "$CACHE" archive "$TIP" src assets/logo.webp package.json package-lock.json | tar -x -C "$TMP"
LOCK_CHANGED=0
cmp -s "$TMP/package-lock.json" "$APP/package-lock.json" || LOCK_CHANGED=1
rm -rf "$APP/src"
cp -r "$TMP/src" "$APP/src"
cp "$TMP/package.json" "$TMP/package-lock.json" "$APP/"
mkdir -p "$APP/assets" && cp "$TMP/assets/logo.webp" "$APP/assets/"
chown -R ogpbot:ogpbot "$APP/src" "$APP/assets" "$APP/package.json" "$APP/package-lock.json"
if [ "$LOCK_CHANGED" = 1 ]; then
  # зависимости поменялись: ставим без скриптов установки пакетов (чужой код при установке не выполняется)
  (cd "$APP" && sudo -u ogpbot npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent)
fi
systemctl restart ogp-bot
echo "$TIP" > "$STATE/deployed"
log "выложен $TIP"
