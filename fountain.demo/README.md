# Fountain demo

A board of cards, edited live from several browser tabs, with each other's
cursors: [Fountain](../fountain#readme)'s client store in a
[Cascade](../cascade.component#readme) page, over WebSockets.

```console
npm run fountain:demo
```

Open http://localhost:5190 in two tabs, and sign in as `ann` in one and `ben`
in the other. Edit a card in one tab, and the other follows as you type. The
card each user is on is ringed in their color, with their name, and a pencil
while they type. Stop the server and start it again: the tabs reconnect by
themselves.

- `shared/classes.js` - the board, its cards and the cursor: the same code on
  the server and in the browser, each side giving its own base classes. Its
  `CODE` is the code version; change it while tabs are open, restart, and they
  reload, keeping their unsaved writes.
- `server.js` - a Fountain on an in-memory store, with the board and three
  users, serving the protocol at `/fountain` and the page through Vite, on one
  port. A restart starts over.
- `src/state.js` - the client store, on cascade.component's world so that
  components observe its objects; the subscription and the cursor follow the
  session.
- `src/App.js` - the page.

```console
npm test -w @liquefy/fountain.demo
```

renders the page into jsdom as one tab, against a running server, with a
second client store as the other.
