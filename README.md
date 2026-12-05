# AcervoTube

App desktop (Electron) para guardar vídeos do YouTube offline num acervo pessoal.
Cole o link, escolha o formato, e o arquivo é salvo e catalogado numa biblioteca com player embutido.

```bash
npm install
npm start
```

## Versão para o navegador

Existe também uma versão do AcervoTube que roda direto no YouTube, como script do Tampermonkey,
sem instalar o app: [AcervoTube-userscript](https://github.com/adriel45dev/AcervoTube-userscript).

## Gerar os executáveis (Windows)

```bash
npm run dist
```

O comando gera, em `dist/`:

- `AcervoTube-Setup-<versão>.exe`: instalador com atalhos na área de trabalho e no menu Iniciar. A biblioteca fica em `%APPDATA%/AcervoTube`.
- `AcervoTube-Portable-<versão>.exe`: não precisa instalar. A biblioteca fica em `AcervoTube-dados`, ao lado do `.exe`, então dá para levar num pendrive.

Os executáveis não são assinados digitalmente, então o Windows SmartScreen avisa na primeira execução ("Mais informações" → "Executar assim mesmo").
O ícone sai de `build/icon.png`. Para gerar o ícone de novo: `npm run icon`.

## Como funciona

Não usa yt-dlp nem serviços externos. Toda a extração é feita pelo próprio app:

| Etapa | Arquivo | O que faz |
|---|---|---|
| Extração | `src/main/youtube/extractor.js` | Chama o endpoint interno `youtubei/v1/player` (Innertube) com perfis de cliente (VR, iOS) que recebem URLs diretas, tentando um por um. Se todos recusarem, lê os dados do player na própria página, numa janela Chromium oculta. |
| Formatos | `src/main/youtube/formats.js` | Monta as opções (MP4 H.264, WebM VP9 até 4K, arquivo único, M4A, Opus, MP3). |
| Download direto | `src/main/downloader.js` | Baixa pela pilha de rede do Chromium (`session.fetch`), em blocos de 10 MB, com retentativas. É o modo mais rápido. |
| Captura | `src/main/youtube/capture.js` | Usada quando o servidor recusa o download direto (veja abaixo). Roda o player oficial numa janela oculta, a 16× e sem som, e grava os bytes que ele recebe pela API de mídia do Chromium (`SourceBuffer.appendBuffer`). Para o player entregar o codec escolhido, o app esconde dele os outros codecs. |
| Reparo | `src/main/youtube/fragments.js` | Reordena os fragmentos capturados (MP4 e WebM) pelo carimbo de tempo e descarta os duplicados, que surgem quando o player recomeça ou reenvia pedaços. |
| Junção | `src/main/ffmpeg.js` | Junta vídeo e áudio sem recodificar (`-c copy`) usando o FFmpeg local (`ffmpeg-static`). Só o MP3 é recodificado. |
| Biblioteca | `src/main/store.js` | `library.json` e miniaturas ficam em `%APPDATA%/AcervoTube`. Os arquivos vão para `Vídeos/AcervoTube` (dá para mudar). |

## Download direto × captura

Em alguns vídeos (ou depois de muitos downloads do mesmo IP), o YouTube só entrega o
primeiro ~1 MB de cada URL direta sem um "PO token", que só o player oficial sabe gerar.
Antes de cada download, o app testa a URL. Se ela for recusada, muda sozinho para a
captura, que costuma levar o tempo do vídeo dividido por 16 (um vídeo de 4 min fica
pronto em ~30 s). Na fila de downloads, o estado aparece como "Capturando pelo player".

Para depurar a captura, rode com `ACERVO_DEBUG=1`.

## Conta do YouTube (opcional)

Para vídeos que exigem login (restrição de idade, checagem "confirme que você não é um
robô", conteúdo para membros), use o botão **Entrar**, no canto superior direito.

- **Entrar com o Google:** abre a página oficial de login numa janela do app. O app não
  vê a senha: o login fica guardado como cookies na sessão que o motor de captura usa,
  então o player oculto passa a tocar logado.
- **Importar cookies.txt:** plano B, se o Google recusar o login dentro do app ("este
  navegador pode não ser seguro"). Exporte os cookies do youtube.com no formato Netscape
  com uma extensão do seu navegador e importe o arquivo. Só os cookies do YouTube e do
  Google são lidos.
- **Sair da conta** apaga os cookies e os dados da sessão.

Nos executáveis, os cookies ficam criptografados no disco (fuse `EnableCookieEncryption`,
com a chave protegida pelo Windows para o seu usuário). Com `npm start` eles ficam sem
essa criptografia. No portátil, o login não acompanha o pendrive para outro computador:
lá é preciso entrar de novo.

O YouTube pode restringir contas usadas para baixar vídeos em grande volume. Se possível,
use uma conta secundária.

## Quando a extração parar de funcionar

O YouTube muda os clientes internos com frequência. Normalmente basta atualizar
`clientVersion` e `userAgent` em `CLIENTS`, no `extractor.js`. A mensagem de erro do
app mostra o motivo da falha de cada cliente, o que ajuda a descobrir qual quebrou.

## Limitações

- Não baixa transmissões ao vivo nem vídeos privados.
- Vídeos com restrição de idade ou para membros exigem entrar numa conta com acesso a eles.
- Sem FFmpeg, só ficam disponíveis o arquivo único (geralmente 360p) e o áudio no formato original.
