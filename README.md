# Acervo

App desktop (Electron) para guardar vídeos do YouTube offline num acervo pessoal.
Cole o link, escolha o formato, e o arquivo é salvo e catalogado numa biblioteca com player embutido.

```bash
npm install
npm start
```

## Como funciona

Não usa yt-dlp nem serviços externos. Toda a extração é feita pelo próprio app:

| Etapa | Arquivo | O que faz |
|---|---|---|
| Extração | `src/main/youtube/extractor.js` | Chama o endpoint interno `youtubei/v1/player` (Innertube) com perfis de cliente (VR, iOS) que recebem URLs diretas, tentando um por um. |
| Formatos | `src/main/youtube/formats.js` | Monta as opções (MP4 H.264, WebM VP9 até 4K, arquivo único, M4A, Opus, MP3). |
| Download | `src/main/downloader.js` | Baixa pela pilha de rede do Chromium (`session.fetch`), em blocos de 10 MB, com retentativas. Assim evita a limitação de velocidade. |
| Junção | `src/main/ffmpeg.js` | Junta vídeo e áudio sem recodificar (`-c copy`) usando o FFmpeg local (`ffmpeg-static`). Só o MP3 é recodificado. |
| Biblioteca | `src/main/store.js` | `library.json` e miniaturas ficam em `%APPDATA%/Acervo`. Os arquivos vão para `Vídeos/Acervo` (dá para mudar). |

## Quando a extração parar de funcionar

O YouTube muda os clientes internos com frequência. Normalmente basta atualizar
`clientVersion` e `userAgent` em `CLIENTS`, no `extractor.js`. A mensagem de erro do
app mostra o motivo da falha de cada cliente, o que ajuda a descobrir qual quebrou.

## Limitações

- Não baixa transmissões ao vivo, vídeos privados nem vídeos com restrição de idade (que exigem login).
- Sem FFmpeg, só ficam disponíveis o arquivo único (geralmente 360p) e o áudio no formato original.
