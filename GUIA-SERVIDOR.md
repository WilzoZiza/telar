# Servidor do Transmitada na Oracle Cloud (grátis)

O servidor é o "meio de campo": todo mundo conecta **para ele**. Por isso funciona mesmo com CGNAT (o caso do "ele me vê, eu não vejo ele"). Quem transmite envia uma vez e o servidor replica para cada espectador.

A Oracle dá uma VPS **gratuita para sempre**, com **10 TB/mês de tráfego**. Exemplo: 4 pessoas assistindo a 12 Mbps dá ~460 horas de transmissão por mês.

---

## 1. Criar a conta
1. Acesse **https://signup.oracle.com** e crie uma conta *Free Tier*.
2. Em **Home Region**, escolha **Brazil East (Sao Paulo)**. Essa escolha **não dá para mudar depois**.
3. A Oracle pede um cartão **só para verificar**. O plano *Always Free* não cobra nada.

## 2. Criar a máquina
1. No painel, vá em **Compute → Instances → Create instance**.
2. Em **Image**, clique em *Change image* → **Ubuntu** → **Canonical Ubuntu 24.04**.
3. Em **Shape**, clique em *Change shape* → **Ampere** → **VM.Standard.A1.Flex**. Coloque **2 OCPUs** e **12 GB**, que fica dentro do grátis.
   - Se aparecer *Out of capacity*, use **Specialty and previous generation → VM.Standard.E2.1.Micro**. Também é grátis, só que mais fraca, mas dá conta de algumas pessoas.
4. Em **Add SSH keys**, deixe *Generate a key pair for me* e clique em **Save private key**. Guarde o arquivo `.key`.
5. Clique em **Create** e espere ficar **Running**. Anote o **Public IP address**.

## 3. Abrir as portas na Oracle
1. Na página da instância, clique na **Subnet** (em *Primary VNIC*).
2. Abra a **Security List** padrão → **Add Ingress Rules** e crie 3 regras, todas com *Source CIDR* `0.0.0.0/0`:

| Protocolo | Porta de destino | Para quê            |
|-----------|------------------|---------------------|
| TCP       | 7000             | login e lista ao vivo |
| TCP       | 40000            | vídeo (plano B)     |
| UDP       | 40000            | vídeo e áudio       |

## 4. Instalar o servidor
No PowerShell do seu PC, troque o caminho da chave e o IP:

```powershell
ssh -i "C:\caminho\da\chave.key" ubuntu@SEU_IP
```

Já dentro da VPS, rode **um único comando**:

```bash
curl -fsSL https://raw.githubusercontent.com/WilzoZiza/telar/main/server/deploy/install.sh | sudo bash
```

No final ele mostra o **endereço do servidor** e a **senha do grupo**.

## 5. Entrar no app
Abra o Transmitada e preencha:
- **Servidor:** `SEU_IP:7000`
- **Senha do grupo:** a senha que o instalador mostrou
- **Apelido:** como você quer aparecer

Passe o endereço e a senha para os amigos, e pronto.

---

### Comandos úteis (na VPS)
- Ver o que está acontecendo: `sudo journalctl -u transmitada -f`
- Trocar a senha: `sudo nano /opt/transmitada/server/config.json` e depois `sudo systemctl restart transmitada`
- Atualizar para a versão nova: rode de novo o comando do passo 4
