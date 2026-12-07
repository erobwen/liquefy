# Upgrading a vendored Cascade 3 to 4

Small. The studio's page uses Cascade without a build step: the packages' `src/` folders are copied to
`wastudio/web/vendor/cascade/` and mapped with an import map. The upgrade to 4.x (reactive 4.1.2,
component 4.0.1, dom 4.0.0, ui 4.0.0) went well. `cascade/docs/upgrading-to-4.md` covered the one change the page
needed (`.unobservable` → `.untracked`, `initialUnobservables` → `initialUntracked`, in 9 files).

Three things would have made it smoother:

1. **The package rename isn't in the upgrade guide.** `@liquefy/cascade.reactive` (3.x) is now
   `@liquefy/reactive`. The guide's `npm install` line uses the new name but never says that the old one is gone.
   Every import map and alias needs that change (here: `index.html` and `dev/check-syntax.mjs`). Add a line to the
   guide: "`@liquefy/cascade.reactive` is now `@liquefy/reactive`: change your imports or import map".

2. **`this.unobservable` fails silently.** In 4.x it's just `undefined`, so the first sign was
   `Cannot read properties of undefined (reading 'node')` deep inside a render, not a message naming the rename.
   For one major version, keep a getter on `Component` that throws "`unobservable` is `untracked` since Cascade 4.0
   (see upgrading-to-4.md)". The same goes for `initialUnobservables`: Component could check for it and throw a
   similar message.

3. **Using Cascade without a bundler.** It works, because the packages import each other only by bare names, which an
   import map resolves. Worth stating in the README as supported, with the four-line import map:

   ```html
   <script type="importmap">
   { "imports": {
       "@liquefy/reactive": "/vendor/cascade/reactive/src/cascade.js",
       "@liquefy/cascade.component": "/vendor/cascade/component/index.js",
       "@liquefy/cascade.dom": "/vendor/cascade/dom/src/index.js",
       "@liquefy/cascade.ui": "/vendor/cascade/ui/src/index.js" } }
   </script>
   ```

   Then keeping bare-name-only imports becomes a rule the packages promise.
