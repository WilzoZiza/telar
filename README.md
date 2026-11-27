# Transmitada

Transmissão de tela em alta qualidade para o seu grupo, com servidor próprio.

- **Resolução nativa** (ou 4K/1440p/1080p/720p) a até 144 fps, codificada na **placa de vídeo** (H.264), ou VP9/AV1.
- **Áudio por aplicativo**: escolha quais apps vão para a transmissão (o Discord fica de fora e você continua ouvindo). Cada app tem volume próprio.
- **Lista de quem está ao vivo**: abriu o app, clicou, assistiu.
- **Servidor próprio (SFU)**: funciona com CGNAT e com 4+ espectadores sem sobrecarregar seu upload.
- Senha do grupo, reconexão automática e miniaturas ao vivo.

## Estrutura
| Pasta          | O que é |
|----------------|---------|
| `app/`         | App desktop (Electron + mediasoup-client) |
| `audio-helper/`| Captura de áudio por processo (C#, WASAPI process loopback) |
| `server/`      | Servidor (Node + mediasoup): login, presença e SFU |

## Servidor
**Jeito fácil (no seu PC):** na tela de entrada, clique em **Hospedar servidor neste PC**. O app:
1. liga o servidor;
2. abre as portas no roteador sozinho (UPnP);
3. libera o firewall do Windows, pedindo permissão uma vez;
4. gera um **convite** para mandar aos amigos. Quem recebe só cola o convite no campo "Servidor".

Para isso a internet precisa ter IP público (sem CGNAT). O servidor só fica no ar enquanto o app estiver aberto.

**Numa VPS (24h no ar):** veja o [GUIA-SERVIDOR.md](GUIA-SERVIDOR.md).

## Desenvolvimento
```powershell
# helper de áudio
cd audio-helper; dotnet publish -c Release -o ..\app\resources\audio-helper
# servidor local
cd server; npm install; $env:PUBLIC_IP='127.0.0.1'; node server.js
# app
cd app; npm install; npm start
# instalador
cd app; npm run dist
```
Requer Windows 10 2004+ (captura de áudio por processo).
