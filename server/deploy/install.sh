#!/usr/bin/env bash
# Instala/atualiza o servidor Transmitada numa VPS Ubuntu (Oracle Cloud, x86 ou ARM).
# Uso:  curl -fsSL https://raw.githubusercontent.com/WilzoZiza/telar/main/server/deploy/install.sh | sudo bash
set -euo pipefail

REPO="${REPO:-https://github.com/WilzoZiza/telar.git}"
DIR=/opt/transmitada
PORT="${PORT:-7000}"
RTC_PORT="${RTC_PORT:-40000}"

[ "$(id -u)" = 0 ] || { echo "Rode com sudo."; exit 1; }
echo "==> Instalando dependências do sistema"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y ca-certificates curl git python3 python3-pip build-essential iptables-persistent >/dev/null

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  echo "==> Instalando Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

echo "==> Baixando o Transmitada"
if [ -d "$DIR/.git" ]; then git -C "$DIR" pull --ff-only; else git clone --depth 1 "$REPO" "$DIR"; fi
id transmitada >/dev/null 2>&1 || useradd --system --home "$DIR" --shell /usr/sbin/nologin transmitada
cd "$DIR/server"
npm install --omit=dev --foreground-scripts
chown -R transmitada:transmitada "$DIR"

echo "==> Detectando IP público"
PUBLIC_IP="${PUBLIC_IP:-$(curl -4 -fsS https://api.ipify.org || curl -4 -fsS https://ifconfig.me)}"
echo "    IP público: $PUBLIC_IP"

CFG="$DIR/server/config.json"
if [ ! -f "$CFG" ]; then
  PASS="${PASSWORD:-$(head -c 12 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 12)}"
  cat > "$CFG" <<EOF
{
  "password": "$PASS",
  "port": $PORT,
  "rtcPort": $RTC_PORT,
  "publicIp": "$PUBLIC_IP",
  "maxBitrateMbps": 50
}
EOF
else
  # mantém senha, atualiza IP
  python3 - "$CFG" "$PUBLIC_IP" <<'PY'
import json,sys
p,ip=sys.argv[1],sys.argv[2]
c=json.load(open(p)); c["publicIp"]=ip; json.dump(c,open(p,"w"),indent=2)
PY
fi
chown transmitada:transmitada "$CFG"; chmod 600 "$CFG"

echo "==> Liberando portas no firewall da VPS (iptables)"
# As imagens Ubuntu da Oracle bloqueiam tudo menos SSH no iptables; abre antes da regra REJECT.
for rule in "-p tcp --dport $PORT" "-p tcp --dport $RTC_PORT" "-p udp --dport $RTC_PORT"; do
  iptables -C INPUT $rule -j ACCEPT 2>/dev/null || iptables -I INPUT 1 $rule -j ACCEPT
done
netfilter-persistent save >/dev/null 2>&1 || true

echo "==> Criando serviço"
cat > /etc/systemd/system/transmitada.service <<EOF
[Unit]
Description=Transmitada - servidor de transmissao de tela
After=network-online.target
Wants=network-online.target

[Service]
User=transmitada
WorkingDirectory=$DIR/server
ExecStart=/usr/bin/env node server.js
Restart=always
RestartSec=3
LimitNOFILE=65536
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable transmitada >/dev/null
systemctl restart transmitada
sleep 3
systemctl --no-pager --lines=0 status transmitada | head -3

PASS_NOW=$(python3 -c "import json;print(json.load(open('$CFG'))['password'])")
cat <<EOF

=====================================================
  Transmitada instalado!
  Servidor:        $PUBLIC_IP:$PORT
  Senha do grupo:  $PASS_NOW

  Lembre de liberar na Oracle (Security List / VCN):
    TCP $PORT, TCP $RTC_PORT e UDP $RTC_PORT  (origem 0.0.0.0/0)

  Ver logs:      sudo journalctl -u transmitada -f
  Trocar senha:  sudo nano $CFG && sudo systemctl restart transmitada
  Atualizar:     rode este mesmo comando de instalação de novo
=====================================================
EOF
