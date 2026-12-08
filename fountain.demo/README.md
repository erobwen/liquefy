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
while they type. Drag a card onto another to move it, and pick its color. The
bar above the cards shows the board's members, and which of them are here.

The database is on LMDB, in `data`. Stop the server and start it again: the
tabs reconnect by themselves, still signed in, and the board is as it was.
Remove `data` to start over.

- `shared/classes.js` - the board, its cards and the cursor: the same code on
  the server and in the browser, each side giving its own base classes. Its
  `CODE` is the code version; change it while tabs are open, restart, and they
  reload, keeping their unsaved writes.
- `server.js` - a Fountain on LMDB, with the board and three users, serving
  the protocol at `/fountain` and the page through Vite, on one port.
- `src/state.js` - the client store, on cascade.component's world so that
  components observe its objects; the subscription and the cursor follow the
  session.
- `src/loading.js` - the loading wrapper: a view of a board, a card or a user
  that has not arrived yet is a placeholder until it has (the guide, section
  2.3).
- `src/App.js` - the page. Every view that reads a shared object's fields is
  built through the wrapper, and a write the server refuses is shown where it
  was made: on the card for its text and color, and above the cards for
  adding, removing and moving them.

```console
npm test -w @liquefy/fountain.demo
```

renders the page into jsdom as one tab, against a running server, with a
second client store as the other, and restarts a server on its database.
