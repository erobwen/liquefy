# Reports for liquefy

Webarch Studio's back end is being rebuilt on liquefy (see `../node-backend-plan.md`), partly as a test of what
liquefy can carry. The rule: **when the studio needs something liquefy doesn't do, we don't work around it here.
We write it up in this folder and fix it in liquefy.**

Each report says what the studio needs and why, what liquefy does today (with file references), a proposal, and
the tests that would show it done. All references are to liquefy at `9da2c93` (2026-12-07).

| Report | Liquefy part | Blocks phase | Status |
|---|---|---|---|
| [Workers that die, and jobs that hang](workers-that-die.md) | Fountain: `fork`, jobs | 4 (conversions), 5 (batch) | in liquefy: Fountain 0.2.0, not yet released |
| [Login through another system, and HTTP requests](login-and-http.md) | Fountain: sessions, tokens | 2 (local user), 7 (shared servers) | in liquefy: phase 2's part (local user, origins, `signInAs`, `setPassword`) in Fountain 0.2.0, not yet released; the rest open |
| [Objects that own folders: a conversion tree](owned-folders.md) | Deepwell: `files`; Aquifer: GC | 3 (the store) | in liquefy: Deepwell 0.2.0, not yet released, all but weakly held index members (use `whyAlive`, and remove nodes from indexes, meanwhile) |
| [One server per database](one-server-per-database.md) | Aquifer / Deepwell: `open` | 1 (where the database lives) | in liquefy: Aquifer 0.2.0, not yet released |
| [Upgrading a vendored Cascade 3 to 4](cascade-4-upgrade.md) | Cascade packages | 0 (done here) | in liquefy: cascade.component 4.1.0, not yet released |

Status values: **open** (written, not yet taken up in liquefy), **in liquefy** (being worked on there), **done**
(released; the studio uses it).
