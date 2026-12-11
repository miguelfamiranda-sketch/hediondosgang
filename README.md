# HEDIONDOSGANG

Um "Discord" da gang que roda direto no navegador: chat com canais, call de voz,
compartilhar tela, soundboard sem limite e foto de perfil animada (GIF).

## Como funciona

- Não tem servidor próprio: as pessoas se conectam direto umas com as outras (P2P)
  usando o [PeerJS](https://peerjs.com), que é grátis.
- O primeiro a entrar vira o "anfitrião" da sala. Se ele sair, outro assume sozinho.
- As mensagens ficam salvas no navegador de quem estava online. Se todo mundo sair,
  quem voltar primeiro traz o histórico que tinha.
- Salas diferentes: coloque um nome depois do `#` no link, por exemplo
  `.../#outragang`. Sem nada, a sala é `hediondosgang`.

## Arquivos

- `index.html` — a página
- `style.css` — o visual
- `app.js` — toda a lógica (chat, call, tela, soundboard)

## Publicar no GitHub Pages

1. Crie um repositório no GitHub (ex.: `hediondosgang`).
2. Envie `index.html`, `style.css`, `app.js` e este `README.md`.
3. No repositório: **Settings → Pages → Branch: main / (root) → Save**.
4. Depois de 1 ou 2 minutos o site fica em `https://SEU-USUARIO.github.io/hediondosgang/`.

## Limitações

- Qualquer pessoa com o link entra (não tem senha).
- Com muita gente na call (mais de ~8) pode pesar, porque cada um manda o áudio pra todos.
- Compartilhar tela funciona no computador (Chrome/Edge/Firefox); no celular normalmente não.
- Sons até 3 MB cada; imagens e fotos de perfil até 3 MB.
