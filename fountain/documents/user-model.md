# The user model

*Specification, draft. Part of [Fountain](../README.md). It details [the whitepaper](../whitepaper.md), section 4, for the fourth step of its roadmap: users, the super user, sessions, signing in, the session's remote methods, and authorization. It is implemented in `src/index.js`, `src/credentials.js` and `src/http.js`, on [Deepwell](../../deepwell#readme).*

This document states what a user and a session are, how a session comes to act as a user, what a client can make the server do, and what is asked before a client's write is made. Each rule that can be checked is stated as an invariant, with who maintains it and how it is verified, in the style of Deepwell's [data model](../../deepwell/documents/data-model.md).

There is no network in this step. What a client will do through [the protocol](protocol.md), it does here through two functions: `fountain.call(session, name, args)`, for a call to a method of the session, and `fountain.as(session, action)`, for writes. Server code and tests act as users the same way (whitepaper section 4.5, "Code that no client called"). What is not done is listed in section 9.

---

# 1. Terms

- **User.** A stored object of the class `User`, or of a class of the application's that extends it.
- **Super user.** The one user a new database is made with.
- **Account.** What a user signs in with: a stored object that no client can read.
- **Session.** One sign-in: a volatile object, of the application's class that extends `Session`. Its `user` is the user that is signed in, or null.
- **Anonymous.** A session whose user is null.
- **The system.** Code that runs as no user, with full access: the application's server code, a session's methods, migrations, indexes, the collector.
- **Acting as a user.** Code that runs inside `fountain.as(session, ...)`: its writes are a client's writes.
- **Part.** A synchronized array, or a synchronized object without a class. It has no methods, and so no security methods of its own.
- **Holds.** A session holds an object that is in the selection of one of its subscriptions, and it holds itself.
- **Knows of.** A session knows of an object that it holds, that it was granted, or that the session itself, or an object it holds, refers to.
- **Server only.** A class with `static serverOnly = true`. No client reads or writes an object of it, whoever its user is.

---

# 2. Users

```javascript
const fountain = createFountain({ well, Session: AppSession, superUser: { name: "admin", password } });
```

**U1. A user is an ordinary stored object.** A user has an identity, is referred to like any object, and is given to the authorization methods, which compare it with references in the data. `name` is what the user is shown as, and `disabled` whether the user is kept from signing in. An application adds fields of its own.

**U2. What a user signs in with is kept apart.** A user's account holds the name the user signs in by, the hash of the password, the user's identities at external login services, and the tokens issued. `Account`, `Identity` and `Token` are server only, and so are Fountain's indexes of them and its own object at `root.fountain`. A user refers to its account, so a client that holds a user knows that the account exists, and nothing else of it (E1). What the account refers to, the identities and the tokens, is behind it, and does not exist for any client.
*Maintained by:* `mayRead` and `mayWrite`, which answer no for a server-only class before anything else is asked. *Verified by:* a test that asks for every session, the super user's among them.

**U3. A new database has one user, the super user.** `createFountain` on a database without `root.fountain` makes it, with a super user of the name and password given, and refuses to make it without them. On a database that has it, the super user is the one that was made.
*Verified by:* tests of a new database, and of one that is opened again.

**U4. The authorization methods are not asked about the super user.** The super user may read and write everything that is not server only, and may create users.

**U5. Names to sign in by are unique.** No two accounts have the same name. Creating a user checks, and makes the user, in one transaction on the server, which is what makes a rule across several objects hold (whitepaper section 4.5).
*Maintained by:* `makeUser`, with Fountain's index of accounts by name. *Verified by:* a test.

**U6. A user decides over their own fields, and not over Fountain's.** `User.canWrite` allows a user to write their own fields, except `disabled` and `account`. An application that extends `User` may decide otherwise.

**U7. Removing a user deletes nothing.** `fountain.removeUser(user)` disables the user, which ends their sessions and tokens (N4), and forgets their account and its identities at login services: the name they signed in by is free for another, and no one signs in as them again. The user object stays, disabled and with `account` null, for as long as anything refers to it, such as what they own, as every object does; when nothing does, the collector reclaims it. A removed user cannot be enabled or disabled. The super user and the local user are not removed.
*Verified by:* a test in `userModel.test.js`.

---

# 3. Sessions

**N1. A session is a volatile object.** It is synchronized, and never stored (Deepwell's design, section 2). It is gone after a restart; what survives is the token (A4).

**N2. A session starts anonymous.** `fountain.createSession()` makes a session whose user is null. Only signing in, by one of the ways of section 4, gives it a user; `fountain.sessionFor(user)` does for server code that is to act as a user. A connection that comes without a token is the one exception: with a local user, it is signed in as that user (N6).

**N3. A client reads its own session, and no other, and writes none.** `mayRead` of a session is true for that session only, the super user's included. No client writes a field of a session: what a session's fields hold is decided by the server.
*Verified by:* a test.

**N4. A session's sign-in ends as a whole.** When a session is signed out, or signed in anew, or its user is disabled, its subscriptions are released, its grants forgotten, and its user is null, together.
*Maintained by:* `unbind`. *Verified by:* tests of signing out and of disabling a user.

**N5. Disabling a user ends everything of theirs.** Every session of the user ends (N4), every token of theirs is forgotten, and no sign-in of theirs succeeds until they are enabled again.

**N6. With a local user, whoever connects is that user.** `createFountain({ localUser: { name: "local", ...fields } })` is for an application that runs on one person's own machine, with no sign-in. The user is made the first time a Fountain is given the option, and is the same user from then on, whatever name a later start gives; it is `fountain.localUser`. It has no name to sign in by and no password. Each connection that comes without a token is signed in as it (`fountain.connectionSession()`), with no token issued: the next connection is signed in the same way, also after a restart. `canRead`, `canWrite` and the session's methods see a real user, and are the same code as on a server where people sign in. A client may still sign in as another user, and one that signs out is anonymous until it connects again. While the local user is disabled, connections are anonymous.
A local user on a port that others reach is an open door: with one, `serveWebSockets` takes connections over loopback only, from pages on a loopback name ([the WebSocket transport](websocket.md), WS6).
*Verified by:* tests of two connections signed in as the local user with no token stored, of the same user after a restart under another name, and of a disabled local user.

A connection, which lasts for one browser tab and holds the order of a client's messages, belongs to the protocol, and is not in this step.

---

# 4. Signing in

Signing in is a call to a method of the session. Each way ends in the same place: the session's `user` is set, and a token is returned for the client to keep.

**A1. A password is stored as a slow, salted hash.** The account holds the salt, the cost and the hash of scrypt, and never the password. Each password has a salt of its own. The cost is the Fountain's to set, and is stored with each hash, so that it can be raised without the old hashes failing.

**A1a. Hashing a password does not hold the server up.** scrypt takes about 100 ms on purpose. A client's call that hashes passwords (`signIn`, `changePassword`, `createUser`) is prepared first: the protocol hashes, on Node's thread pool and outside any transaction, what the method will need (`Fountain.prepareCall`), and then runs the call as any other. The method finds the result made (`checkPassword`, `passwordHash`), each used once and kept in the server only. If the account's password changed in between, the method hashes again itself, and so does server code that calls the method directly. Meanwhile the client's later messages wait, so that they are taken in the order sent, and other clients are answered. `createFountain({ asyncPasswords: false })` hashes during the call, as tests that pump messages without waiting need.
*Verified by:* tests of a sign-in during which another client is answered and its own connection's next message waits; of a wrong password, an unknown name, and a password changed while it was checked; of a password changed and a user made; and of a connection that closes while its call is prepared.
*Verified by:* a test that looks for the password in what is stored.

**A2. A failed sign-in says nothing of why.** `signIn` returns null whether the name is unknown, the password wrong, the user disabled, or the user one that has no password. A hash is computed in every case, so the time it takes does not say whether the name exists.

**A3. An access token from an external login service is verified before it is believed.** `signInWith(issuer, accessToken)` gives the token to the verifier the Fountain was given for that issuer. `jwtVerifier` makes one for JSON Web Tokens: it checks the signature, with a key the application gave for the issuer; that the algorithm is one the verifier accepts, never one the token chose; the issuer; the audience; and the time. The user is the one recorded for that issuer and subject. If there is none, one is made only if the application gave a function that says with which fields; otherwise the sign-in fails. A transport can verify the identity itself, such as by another system's cookie as a WebSocket is opened, and the connection's session is signed in as its user in the same way, without a token (`fountain.sessionForIdentity`, [WebSocket WS8](websocket.md)).
Fetching an issuer's keys is the application's.

**A3a. A login service may answer later.** A verifier may return a promise: one that asks its service over the network, or runs a program. A client's `signInWith` is then prepared as a password is (A1a): the verifier is awaited outside any transaction, while the client's later messages wait and other clients are answered, and the call then runs as one transaction with what the service said: the look-up, the user made, the sign-in. A verifier that answers null refuses, and `signInWith` returns null; one that throws refuses, and the call fails with its error; either way no user is made. Server code calls `await fountain.callAsync(session, "signInWith", [issuer, accessToken])`, which prepares as a client's call does; `fountain.call` with a verifier that answers later fails, saying so. A verifier that answers at once works either way. Session methods of the application stay synchronous: signing in is the one place where the answer itself must wait.
*Verified by:* tests of a service that answers after 20 ms, and after 300 ms while another client's call is answered at once; of one that says no, one that fails, and a name of no service; none of which makes a user.
*Verified by:* tests of each check, of a token signed with HS256 using the public key as the secret, and of a token with no algorithm.

**A4. A token stands for a sign-in, and the server keeps only its hash.** A token is 32 random bytes. The server stores its SHA-256 hash, the account, and when it expires. `resume(token)` gives a session the user of a token that is known, not expired, and whose user is not disabled. Signing out forgets the session's token. Connections that come with the same token, such as a browser's tabs, share its session: signing out in one signs out all.
*Verified by:* tests of resuming, of a wrong token, of a token after signing out, and of one that is old.

**A5. Whether a user may come in is asked at every sign-in through a service.** `createFountain({ admit(user, issuer, claims) })` is given what the service says of the user each time, `claims` included, and `user`, or null for one not yet made. False refuses: no user is made for one who is new, and one who exists is disabled, which ends their sessions and tokens (N5). Who may come in is then decided in one place, from what the service says now: being an administrator there can be taken away. `externalUser` still decides with which fields a new user is made.
*Verified by:* a test of a user the service does not make an administrator, refused and not made; and of one whose rights the service takes away, disabled at their next sign-in, with their session ended.

**A6. A token can live as long as it is used, and expired tokens are swept.** With `createFountain({ slidingTokens: true })`, `tokenLifetime` is counted from a token's last use: taking it up again, a connection's message, an HTTP request it authorizes. The new expiry is written at most once a minute. `fountain.startWork()` forgets expired tokens in the background, a few a turn, from an index of tokens by expiry; without it, an expired token is forgotten when it is presented.
*Verified by:* a test of a twelve-hour token used every ten minutes for a day, and of one not used, which expires and is swept; of two uses within a minute that write once; and of a token that does not slide without the option.

**A7. A browser can keep its sign-in in a cookie no script reads.** `sessionCookie(fountain, { name, path, secure, trustProxy, sameSite, allowedOrigins })` (`@liquefy/fountain/http`) is the session cookie: HttpOnly, `SameSite=Strict` by default, and `Secure` by default. After signing in, the page gives the server its token, `rememberSignIn(token)` (`@liquefy/fountain/client/websocket`), which is a POST to `path`; the server checks the token and that the page is of its own origin, and sets the cookie. The page keeps no token. `serveWebSockets(fountain, { cookie })` signs in each socket whose upgrade carries the cookie, when its hello has no token: every tab of the browser, and every socket opened again. `forgetSignIn()` clears the cookie and ends its sign-in, in every tab (A4). A cookie whose sign-in has ended opens an anonymous socket. `secure: "auto"` sets `Secure` for a request that came over HTTPS, from `X-Forwarded-Proto`, which any client can send: it needs `trustProxy: true`. The token in the hello stays, for workers and clients that are not browsers.
*Verified by:* a test of two tabs on one cookie, the second signed in by it, an HTTP request by the same sign-in, and a sign-out in the first that ends the second; tests of the cookie's attributes, of a bad token, of a page of another origin, which is refused; and of `"auto"` behind a proxy.

**A8. A plain HTTP request is authorized by the same sign-in.** `authenticate(fountain, request, { cookie })` gives the user of the request's `Authorization: Bearer` token, or of its session cookie: null if it has none, or its token is unknown, expired, or a disabled user's. Uploads, downloads and other routes that carry files use it, until blobs over HTTP (whitepaper 8.17) are built. `fountain.userOfToken(token)` is the same for a token in hand.
*Verified by:* tests of a cookie, a Bearer header, an expired token, and a disabled user.

---

# 5. Creating users, and passwords

`session.createUser({ name, password, ...fields })` makes a user who signs in by that name. It is allowed if `session.mayCreateUsers()` says so: by default for the super user only, and for whoever else the application's session class allows.

`session.changePassword(present, next)` changes the password of the user that is signed in, who gives the present one.

`fountain.makeUser`, `fountain.addIdentity`, `fountain.disable`, `fountain.enable` and `fountain.removeUser` (U7) are the same operations for the application's server code, which runs as the system. Each is one transaction, or part of the one it is called in.

`fountain.setPassword(user, password)` is an administrator's reset: the user signs in by their name with the new password. Their sessions and tokens are kept; to end them too, disable the user and enable them again.

`fountain.signInAs(session, user)` signs a session in as a user, for server code that has made sure of who the user is itself, such as a session method that asked another system. It returns a token, as `signIn` does, or null for a disabled user; with `{ token: false }` none is issued, and the sign-in lasts as long as the session.

```javascript
class AppSession extends Session {
    signInByBadge(badge) {
        const user = badgeHolder(badge);            // the application's own check
        return user ? this.fountain.signInAs(this, user) : null;
    }
}
```

---

# 6. The session's remote methods

```javascript
class AppSession extends Session {
    createDocument(title) { ... }      // every method of this class is a remote method
}

fountain.call(session, "createDocument", ["Notes"]);
```

**M1. What a client can call is the methods of the session class, and nothing else.** The remote methods of a session are every method that the application's session class, and its classes down to `Session`, define themselves; and of `Session`, the six it names: `signIn`, `signInWith`, `resume`, `signOut`, `createUser` and `changePassword`. A call to any other name is refused: a method of `Session` that is for the server (`grant`, `afterCommit`, `mayCreateUsers`), a getter, a field, or anything an object inherits.
*Maintained by:* `remoteMethods`, which `call` asks. *Verified by:* a test of the list, and of calls to names that are not on it.

**M2. A session's method is trusted code.** While it runs, nothing is asked: it reads and writes with full access, and decides itself what it returns (whitepaper section 4.5).

**M3. A session's method is made whole or not at all.** It runs as one transaction. If it throws, every write it made is undone, nothing is stored, and the error is the call's.
*Maintained by:* Deepwell's `well.atomic`. *Verified by:* a test of a method that throws after writing.

**M4. External effects happen after the commit.** What a method registers with `session.afterCommit(effect)` is done when the method's transaction has been stored, and not at all if it failed.

**M5. A grant lasts as long as the sign-in.** `session.grant(object)` lets the session read an object whatever its `canRead` says of the user. It ends with the sign-in (N4).

**M6. What a method returns, a client knows of.** A reference that a remote method returns is a root that the session's clients may subscribe from (whitepaper section 4.5), for as long as the sign-in lasts (N4): it gives an identity, not access. After a restart, the session is made anew, and an application sets the fields that refer to its user's roots in `session.signedIn()`, which is called each time the session is bound to a user.

The protocol checks that a client's arguments and results are data that can be sent: a call whose arguments it cannot read, or whose result it cannot send, such as an object that is not stored, fails ([the protocol](protocol.md), section 9).

---

# 7. Authorization

```javascript
class Document extends Synchronized {
    canRead(user) { return this.isPublic || this.owner === user; }
    canWrite(user, property, value) { return this.owner === user; }
    canCreate(user) { return this.owner === user; } // optional: otherwise canWrite is asked (Z8)
}
```

**Z1. The system is not asked.** A write made outside `fountain.as` is the system's, and is made.

**Z2. A write as a user is asked about before it is made.** Inside `fountain.as(session, ...)`, before every write to an object of the store, in this order:

1. An object of a server-only class, and a session, are never written.
2. The super user may write anything else.
3. An object of a class that defines `canWrite` is written if `canWrite(user, property, value)` is true. For a delete, the value is undefined. A class decides over values as well as over rights this way.
4. An object of a class that defines no `canWrite` is open: whoever holds it may write it.
5. A part is written if one of the objects it is a part of, as the session holds them, has no `canWrite`, or answers true to `canWrite(user)`, with no property. Those are the held objects that refer to it directly, as a field's value or an array's element, and, for each that is a part itself, the objects that one is a part of, up to objects of a class. A part on the way that the server gave the session, as the root of a subscription (S1), is open. One whose only referrer is the session, or that nothing held refers to any more, is not written.

*Why of 5:* a part used to be judged by the roots of the subscriptions that held it, and a root can be far from the part: a list open to everyone could hold another user's document, whose arrays were then open too (decided 2026-12-07). A part referred to by several objects is written under the most allowing of them: each says what may be done with it.
*Maintained by:* `checkWrite`, which Deepwell asks before every write (its design, section 4), and `ownersOf`, from the referrers each client's view keeps of what it holds (S5): a write costs a lookup for each object on the way up, without a scan. *Verified by:* tests of each case, and of a part judged under its document and not the open root it is held through, a part of a part, and a part of two documents.

**Z3. A client writes only what it holds.** A write as a user to an object that the session does not hold is refused, whatever the object's methods would say.

**Z4. A client refers only to what it knows of, or has made.** A write as a user whose value refers to a stored object, directly or inside a map, a set or a weak reference, is refused unless the session knows of that object. An object the client made itself, which is not yet stored, may be referred to. One it made in an earlier transaction, named by its temporary identity, is a stored object like any other: referred to while the session knows of it.
*Why:* otherwise a client could write a guessed identity into an object of its own, and be sent the object as a part of it (whitepaper section 4.2); or keep a temporary identity of what it made, and refer to the object after the server had taken it out of the client's reach.
*Verified by:* a test that tries, through a field and through an array, and one through an earlier temporary identity, inside an object the client makes.

**Z5. Reading is asked when a selection is made.** `mayRead(session, object)` is, in this order: false for a server-only class; for a session, whether it is this one; true for the super user; true for an object the session was granted; `canRead(user)` for a class that defines it; and true otherwise. A part is read as a part of what it was reached through: it is asked nothing itself.
On the server, code reads what it likes: `canRead` governs what is delivered, not what server code can see.
A plain HTTP request has a user and no session. `fountain.userMayRead(user, object)` asks the same of a user, in the same order, with a grant of any of the user's sessions counting; without a user, an object is read only if its own `canRead(null)` says so. It is what decides who is served a blob's bytes ([the client store](client-store.md), section 7).

**E1. Existence is visible; contents are not. The two step rule hides existence.** Whoever cannot read an object may still know that it exists, and of what class: from a reference held by an object they may read. That holds for every object, and is accepted (whitepaper section 3.4), as a visitor in a shop sees the door marked "staff only". To hide that an object exists, every reference to it is put inside objects that are already protected: a door inside a room the visitor cannot enter. A selection passes only through objects the user may read (S3), so a session never holds an object that it may not read, and does not know of what only such an object refers to.
*Verified by:* a test of an object referred to only from a document the user may not read, which the session does not know of, and cannot subscribe from.

**Z6. A client's transaction is made whole or not at all.** If one write of `fountain.as(session, action)` is refused, every write that `action` made is undone.
*Verified by:* a test.

**Z7. A client writes fields, not members of the class.** A write as a user, or a field of an object a client makes, whose name is a method or an accessor of the object's class, or of `Object` or `Array` (such as `canWrite`, `canRead`, `constructor` or `toString`), is refused, for the super user too. A plain value on the prototype, a default, may be written over.
*Why:* a field of that name would hide the method: a stored `canWrite: 0` is not a function, so the object would be open to everyone, and a `constructor` field would change what the object is taken to be.
*Maintained by:* `checkWrite`, and the server's making of a client's objects. *Verified by:* a test of the security methods, of `Object`'s own on a classless object, and of a user's own object.

**Z8. A client makes an object only as its class allows.** When the server makes an object from a client's transaction, it asks, of the object as made, with every field the client gave it:

1. The super user may make anything.
2. An object of a class that defines `canCreate(user)` is made if it answers true.
3. Otherwise, an object of a class that defines `canWrite` is made if `canWrite(user, property, value)` is true for every field the client set, or `canWrite(user)` if it set none.
4. An object of a class that defines neither is open: whoever may write where it is attached may make it.

Arrays and classless objects are parts: they are judged where they are attached (Z2). A refusal is `authorization`, at the object's temporary identity.
*Why:* nothing asked about the fields of what a client made, so it could make a document that names someone else as its owner, a `Fountain.User`, or a `Fountain.Job` with a place in the queue (review of 2026-12-05). The object is judged as made, not against a state before, since it has none: a document whose `canWrite` asks that the user be its owner is made by whoever names themselves its owner. A user is refused by `User`'s own `canWrite`, which allows a user only themselves, and a job by `Job`'s, which allows no one.
*Maintained by:* `fountain.mayCreate`, asked by `applyTransaction` once all of a transaction's objects are made, since they may refer to each other. *Verified by:* a test of each case.

The authorization methods are asked against the state before the write. They are the application's code, and must not write.

---

# 8. Subscriptions

A subscription is what makes a session hold objects. Selections per session, with their counts and their delivery to clients, are steps of their own in the roadmap ([selections](selections.md), [observation](observation.md) and [the protocol](protocol.md)); what is here is what authorization needs of them.

```javascript
const subscription = fountain.subscribe(session, document, "document");   // a selector registered by name: see selections.md
subscription.selection;   // the objects the session holds through it
subscription.release();
```

**S1. A subscription starts from what the session knows of.** The roots of what a client holds come from the server: an object the session's own fields refer to, an object a method of the session granted, or an object that something the session already holds refers to. A part (an array or a classless object) is a start only where the server gave it: the session's fields refer to it, or a method granted or returned it. A part of what the session holds is not, since a part that is a root is written under no one's `canWrite` (Z2.5).
*Verified by:* a test that subscribes from an array of a document the user may read but not write.

**S2. A subscription starts from what the user may read.**

**S3. A selection passes only through what the user may read.** An object that `mayRead` refuses is not in the selection, and neither is anything that is reached through it only.
*Maintained by:* Deepwell's `load`, with `mayRead` as its filter. Everything in Z5 except `canRead` stays fixed while a subscription lasts: the class, the session, its user (a new user releases the subscriptions) and its grants. That part goes to `load` as `fixedReadRight`, its `fixedFilter`, and decides an object once. Only objects that `canRead` decides are watched by a repeater, which runs again when what `canRead` read changes. In an application without `canRead`, no object is watched.

**S4. A selection follows the rights as well as the data.** When what `canRead` reads changes, so that its answer changes, the object joins or leaves the selection, with what is reached through it.
*Verified by:* a test that gives a right, and takes one away.

**S5. What a session holds and knows of is kept, not searched for.** For each session, Fountain keeps which subscriptions hold each object, and, for every object it holds and for the session itself, the identities it refers to, and, for each identity, the held objects that refer to it. Holding, knowing of an object, and what a part is a part of (Z2.5), are then a look-up. The record follows what joins and leaves each selection (Deepwell's `onChange`), and what is written to the objects held, once each transaction is stored.
These are back-references, which Aquifer does not keep for the whole database, since one object can be referred to by millions. Within what one session holds, they are bounded by the selection.
*Verified by:* tests that write and remove references from what is held, release a subscription, and change the session's own fields.
What is written in a transaction is counted once it is stored, so a client's transaction is checked against what the session knew of when it began.

---

# 9. Not done

- **Limits** on sign-in attempts and on calls (whitepaper section 8.12).
- **Admitting on password sign-ins and on resuming.** `admit` is asked at sign-ins through a service only.
- **Reporting an authorization method that reads outside the client's selection**, which is the client's side.
- **Keeping an authorization method from writing.**
- **More than one way to sign in by name:** a user has one name to sign in by, and any number of external identities.
