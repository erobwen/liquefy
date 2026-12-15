/**
 * The users page: the users, a page at a time by the name they sign in by, with what each has
 * (identities, tokens, sessions now), and adding, disabling, enabling, setting a password,
 * editing their fields, and removing.
 *
 *   usersPage(store)
 *   usersPage(store, { onOpen: (user) => show(user) })    // a user's name is a link
 *
 * For whoever the session's `mayCreateUsers()` allows: the super user by default. Every change is
 * a session method that calls Fountain's own operation (user model, section 5). Removing a user
 * deletes nothing (U7): the page says what still keeps the user object.
 */

import { Component } from "@liquefy/cascade.component";
import { div, span, input, text } from "@liquefy/cascade.dom";
import { inspectionOf, describeWhy } from "./inspection.js";
import { objectEditor } from "./Editor.js";
import { colours, mono, note, small, tag } from "./parts.js";

/** How many users a page shows. */
const PAGE = 25;

export function usersPage(store, properties = {}) {
  return new UsersPage({ ...properties, store });
}

export class UsersPage extends Component {
  setProperties({ store, onOpen = null, limit = PAGE }) {
    this.store = store;
    this.onOpen = onOpen;
    this.limit = limit;
    this.inspection = inspectionOf(store);
  }

  initialState() {
    return {
      prefix: "", // what the names shown begin with
      rows: null, // the page shown: a row of plain data for each user, as the server gave it
      next: null, // the cursor of the page after, or null
      cursors: [], // the cursors the pages before this one began after: [null, ...]
      error: null,
      message: null, // what the last change found, such as what keeps a removed user
      adding: false,
      newName: "",
      newPassword: "",
    };
  }

  initialUntracked() {
    return { session: null, asked: 0, gone: false };
  }

  onDispose() {
    this.untracked.gone = true;
    super.onDispose();
  }

  /** Asks for the page that begins after `after`, for the prefix typed. */
  async load(after = null) {
    const untracked = this.untracked;
    const session = this.store.session;
    untracked.session = session;
    const asked = ++untracked.asked;
    let page;
    try {
      page = await session.inspectUsers(Object.freeze({ prefix: this.prefix.trim(), after, limit: this.limit }));
    } catch (error) {
      if (!untracked.gone && asked === untracked.asked) this.error = error.message;
      return;
    }
    if (untracked.gone || asked !== untracked.asked || session !== this.store.session) return;
    this.store.world.transaction(() => {
      this.rows = page.users;
      this.next = page.next;
      this.error = null;
    });
  }

  /** The first page again, as after a change of the prefix, or of who there are. */
  reload() {
    this.cursors = [null];
    return this.load(null);
  }

  turn(forward) {
    if (forward) {
      if (this.next === null) return;
      this.cursors = [...this.cursors, this.next];
      this.load(this.next);
    } else {
      if (this.cursors.length <= 1) return;
      const cursors = this.cursors.slice(0, -1);
      this.cursors = cursors;
      this.load(cursors[cursors.length - 1]);
    }
  }

  /** Replaces a user's row by what a change gave back. */
  replace(row) {
    if (this.rows === null) return;
    this.rows = this.rows.map((each) => (each.id === row.id ? row : each));
  }

  /** Runs a change of a user's, a session method that takes their identity and answers with their row. */
  async change(method, id, ...rest) {
    try {
      const row = await this.store.session[method](id, ...rest);
      if (!this.untracked.gone) {
        this.replace(row);
        this.message = null;
      }
    } catch (error) {
      if (!this.untracked.gone) this.message = { text: error.message, error: true };
    }
  }

  async remove(row) {
    const name = row.signInName || row.name || "the user";
    try {
      await this.store.session.inspectRemoveUser(row.id);
    } catch (error) {
      if (!this.untracked.gone) this.message = { text: error.message, error: true };
      return;
    }
    if (this.untracked.gone) return;
    const removed = name + " is removed: they cannot sign in, and their name is free.";
    this.message = { text: removed, error: false };
    this.reload();
    // What keeps the user object now that the removal is stored: for who may inspect.
    if (!this.inspection.state.inspecting) return;
    try {
      const path = await this.inspection.whyAlive(row.id);
      if (!this.untracked.gone) this.message = { text: removed + " " + describeWhy("The user object", path), error: false };
    } catch (error) {
      // the message says what was done; what keeps the user is extra
    }
  }

  async create() {
    const name = this.newName.trim();
    if (name === "") return;
    try {
      await this.store.session.createUser(Object.freeze({ name, password: this.newPassword }));
    } catch (error) {
      if (!this.untracked.gone) this.message = { text: error.message, error: true };
      return;
    }
    if (this.untracked.gone) return;
    this.store.world.transaction(() => {
      this.newName = "";
      this.newPassword = "";
      this.adding = false;
      this.message = { text: name + " is added.", error: false };
    });
    this.reload();
  }

  build() {
    const { inspection } = this;
    if (!inspection.state.managing) return frame(note("Only a session that may create users manages them."));
    const session = this.store.session;
    if (this.untracked.session !== session) {
      this.untracked.session = session;
      queueMicrotask(() => this.reload());
    }
    const box = { ...mono, border: "1px solid " + colours.line, borderRadius: "3px", padding: "1px 4px" };
    const message = this.message;
    return frame(
      div(
        { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", ...mono } },
        span({ style: { fontWeight: 700, fontSize: "13px" } }, text("Users")),
        input({
          placeholder: "names beginning with",
          value: this.prefix,
          oninput: (event) => {
            this.prefix = event.target.value;
            this.reload();
          },
          style: { ...box, width: "180px" },
        }),
        small("◀", () => this.turn(false), "The page before"),
        span({ style: { color: colours.muted } }, text("page " + Math.max(1, this.cursors.length))),
        small("▶", () => this.turn(true), "The page after"),
        small("refresh", () => this.load(this.cursors.length === 0 ? null : this.cursors[this.cursors.length - 1])),
        this.adding ? null : small("+ user", () => { this.adding = true; }),
      ),
      this.adding ? div(
        { style: { display: "flex", gap: "6px", alignItems: "center", ...mono } },
        input({ placeholder: "name to sign in by", value: this.newName, oninput: (event) => { this.newName = event.target.value; }, style: { ...box, width: "160px" } }),
        input({ placeholder: "password", type: "password", value: this.newPassword, oninput: (event) => { this.newPassword = event.target.value; }, style: { ...box, width: "160px" } }),
        small("add", () => this.create()),
        small("cancel", () => { this.adding = false; }),
      ) : null,
      message === null ? null : div(
        { style: { display: "flex", gap: "8px", alignItems: "center", ...mono, color: message.error ? colours.error : colours.text } },
        span(text(message.text)),
        small("✕", () => { this.message = null; }),
      ),
      this.error !== null ? note("The server did not give the users: " + this.error, colours.error)
        : this.rows === null ? note("asking for the users…")
        : this.rows.length === 0 ? note("No users" + (this.prefix.trim() === "" ? "." : " whose name begins so."))
        : div(
          { style: { display: "flex", flexDirection: "column", border: "1px solid " + colours.line, borderRadius: "6px", background: "#ffffff" } },
          ...this.rows.map((row) => new UserRow({ key: "user-" + row.id, page: this, row })),
        ),
    );
  }
}

function frame(...children) {
  return div({ style: { display: "flex", flexDirection: "column", gap: "8px", padding: "10px 12px", color: colours.text } }, ...children);
}

/** One user: what they have, and what can be done. */
class UserRow extends Component {
  setProperties({ page, row }) {
    this.page = page;
    this.row = row;
  }

  initialState() {
    return {
      password: null, // what is typed, while a password is being set
      removing: false, // whether removing is being asked about
      editing: false, // whether the user's fields are shown
      user: null, // the user, as a reference, once it is asked for: to edit or to open
    };
  }

  /** The user as a reference: asked of the server the first time, since a row names them by identity. */
  async reference() {
    if (this.user === null) this.user = await this.page.store.session.inspectUserObject(this.row.id);
    return this.user;
  }

  async edit() {
    if (this.editing) {
      this.editing = false;
      return;
    }
    try {
      await this.reference();
      this.editing = true;
    } catch (error) {
      this.page.message = { text: error.message, error: true };
    }
  }

  async open() {
    try {
      this.page.onOpen(await this.reference());
    } catch (error) {
      this.page.message = { text: error.message, error: true };
    }
  }

  build() {
    const { page, row } = this;
    const store = page.store;
    const id = row.id;
    const box = { ...mono, border: "1px solid " + colours.line, borderRadius: "3px", padding: "1px 4px", width: "140px" };
    const name = row.signInName || row.name || "(no name)";
    const facts = [];
    if (row.name !== null && row.name !== row.signInName) facts.push("shown as “" + row.name + "”");
    facts.push(row.password ? "password" : "no password");
    for (const identity of row.identities) facts.push(identity.subject + " at " + identity.issuer);
    facts.push(row.tokens + (row.tokens === 1 ? " token" : " tokens") + (row.lastExpiry === null ? "" : ", the last until " + new Date(row.lastExpiry).toLocaleDateString()));
    facts.push(row.sessions + (row.sessions === 1 ? " session" : " sessions") + (row.connections > 0 ? ", " + row.connections + " connected" : ""));
    const me = store.session && store.session.user ? store.model.identityOf(store.session.user) : undefined;
    const self = me !== undefined && me === row.id;
    const actions = [];
    if (!row.removed) {
      if (row.disabled) actions.push(small("enable", () => page.change("inspectEnableUser", row.id)));
      else if (!row.superUser && !self) actions.push(small("disable", () => page.change("inspectDisableUser", row.id), "They cannot sign in, and their sessions and tokens end"));
      if (row.password || row.signInName !== null) {
        actions.push(this.password === null
          ? small("set password", () => { this.password = ""; })
          : span(
            { style: { display: "flex", gap: "4px" } },
            input({ type: "password", placeholder: "new password", value: this.password, oninput: (event) => { this.password = event.target.value; }, style: box }),
            small("set", () => {
              const password = this.password;
              this.password = null;
              page.change("inspectSetPassword", row.id, password);
            }),
            small("cancel", () => { this.password = null; }),
          ));
      }
      if (!row.superUser && !row.local && !self) {
        actions.push(this.removing
          ? span(
            { style: { display: "flex", gap: "4px", alignItems: "center", color: colours.error } },
            text("remove " + name + "?"),
            small("remove", () => {
              this.removing = false;
              page.remove(row);
            }, "Disabled, their account forgotten, their name free. Nothing is deleted."),
            small("cancel", () => { this.removing = false; }),
          )
          : small("remove…", () => { this.removing = true; }));
      }
    }
    actions.push(small(this.editing ? "hide fields" : "fields", () => this.edit(), "Edit the user's own fields"));
    return div(
      { style: { display: "flex", flexDirection: "column", gap: "3px", padding: "6px 10px", borderBottom: "1px solid " + colours.line } },
      div(
        { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", ...mono } },
        span({
          onclick: page.onOpen ? () => this.open() : null,
          style: { fontWeight: 700, color: page.onOpen ? colours.accent : colours.text, cursor: page.onOpen ? "pointer" : "default", textDecoration: row.disabled ? "line-through" : "none" },
        }, text(name)),
        span({ style: { color: colours.faint } }, text(id || "")),
        row.superUser ? tag("super user", colours.index) : null,
        row.local ? tag("local user", colours.index) : null,
        self ? tag("you", colours.accent) : null,
        row.disabled ? tag("disabled", colours.error) : null,
        row.removed ? tag("removed", colours.error) : null,
        ...actions,
      ),
      div({ style: { ...mono, color: colours.muted } }, text(facts.join(" · "))),
      this.editing && this.user !== null ? objectEditor(store, this.user, { key: "fields", title: "The fields of " + name }) : null,
    );
  }
}
