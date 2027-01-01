# BP threat model

Maintained by the Security persona (issue #63). This file records what BP protects, who it protects it from, where the
trust boundaries are, and which risks are accepted on purpose. It grows one area at a time: each section names the ADRs
and issues it is based on, and the open findings that still apply to it.

Status: covers the recent files store (§4, #198 item 6, PR #201) and opening a `.bp` file (§5, #85), checked against the
code on 2026-12-28. The #80 follow-ups #81 to #84 are closed; what is still open for loading is in §5.8 and §6.

## 1. Assets

- **The user's files:** documents they open and save, and every other file their account can read or write. A bug that
  lets a page or a document reach a file the user didn't choose is the worst case for a local-only app.
- **The user's work in progress:** unsaved edits and their recovery copies (ADR 0021).
- **What BP knows about the user's disk:** the names and folders of files they opened recently (§4). Not secret, but
  private, and it shouldn't leave the machine.
- **The integrity of the app:** its code, its updates (#57) and the machine it runs on.

## 2. Adversaries

| Adversary                       | What they can do                                                                                                                                                                                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Author of a hostile file**    | Gets the user to open a `.bp` (or, later, an imported file) they made. Controls every byte of it. The main attack surface.                                                                                                                          |
| **Hijacked page**               | Code running in BP's webview with BP's permissions, after a bug in the page (an injection through a document, a compromised dependency, later a plugin, #53). On desktop it can call every Tauri command the capability allows, with any arguments. |
| **Same-origin code on the web** | Anything else served from the web build's origin, or a browser extension with access to it. Can read and write the origin's IndexedDB.                                                                                                              |
| **Local user or malware**       | Can already read and write the user's files. Out of scope, except that BP must not make things worse (for example, by following a link planted in a folder the user opens, ADR 0013 §2, or by writing app data where other accounts can read it).   |

## 3. Trust boundaries

| Boundary                     | Rule                                                                                                                                                                                                                     | Based on            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| Document bytes → `io`        | Untrusted: read in a worker with a time limit, each entry size-limited before it is inflated, and validated in full before anything is built from them (§5).                                                             | ADR 0012, 0002, #85 |
| Page → Rust (Tauri IPC)      | The page is treated as possibly hijacked. It never names a path: files are reached by grant ids that only native dialogs shown in Rust (and the recent files store, §4) create. Every argument is bounded and validated. | ADR 0013, 0018      |
| Rust → page                  | Replies are validated in `@bp/platform` like any other untrusted record before the UI uses them.                                                                                                                         | ADR 0021, 0022      |
| App data on disk → Rust      | Stored files (recovery copies, `recent.txt`) are untrusted input: read with a size cap, parsed strictly, a bad record skipped.                                                                                           | ADR 0021, 0022      |
| Browser storage → page (web) | IndexedDB records are untrusted: validated on read, a bad record deleted.                                                                                                                                                | ADR 0021, 0022      |
| Capability and CSP           | Least privilege in `apps/desktop/src-tauri/capabilities/default.json` (no `core:default`, `fs:*` or `dialog:*`); CSP in `tauri.conf.json` with `script-src 'self' 'wasm-unsafe-eval'` and no remote origins.             | ADR 0013, #156      |

### 3.1 Planned boundaries (not built yet)

These features don't exist yet. Each row is the rule its design must follow; the section for it is written when it
lands.

| Boundary              | Rule BP will follow                                                                                                                                                                              | Issues        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| Imported files → `io` | Untrusted, like `.bp` bytes (§5): size-limited before parsing, read in a worker with a time limit, validated in full. SVG is sanitized or rasterized and never rendered as active content.       | #51, #52, #27 |
| Plugin code → app     | Runs in a sandbox with no direct access to the page, files or Tauri commands. It reaches the document only through an allow-listed, validated command API, behind permissions.                   | #53, #96      |
| Clipboard → page      | Pasted content is treated as a hostile file: byte-capped before `JSON.parse`, run through the same limits and validation as a document, and never trusted because BP wrote it.                   | #26, #235     |
| Update server → app   | Signed updates only: the signature is checked against a key built into the app before anything is installed. No unsigned or downgrade installs. Signing keys are handled by Lance, never agents. | #57           |

## 4. Recent files (ADR 0022)

File → Open Recent lists up to ten files and reopens one with a click. The web build and the desktop build keep the list
in different places, with different risks.

### 4.1 Web build: file handles in IndexedDB

- **What is stored:** database `bp-recent`, store `files`, records `{ id, v, name, openedAt, handle }`, where `handle` is
  a `FileSystemFileHandle` (Chromium only). No paths: the browser doesn't give them out.
- **Reopening asks the browser.** `open` calls `queryPermission` and then `requestPermission({ mode: 'read' })`, which
  needs a user activation and may show the browser's prompt. A stored handle gives no access by itself; write access is
  asked for separately on Save (ADR 0014 §5).
- **Records are untrusted** (same-origin code can write them): each one is validated on read (version, id pattern,
  finite time, name of at most 255 units through `cleanRecoveredName`, a handle with the expected methods) and deleted
  if it fails. Structured clone can't store functions, so only a real `FileSystemFileHandle` passes the handle check.
- **Privacy:** file names sit in the origin's storage next to the recovery copies, until Clear Recent or the user clears
  site data.
- **Open:** #198 item 1 (`getAll()` with no count lets same-origin code make every list slow; impact is that origin only)
  and item 2 (an optional `instanceof FileSystemFileHandle` check).

### 4.2 Desktop build: `recent.txt` and the `recent_*` commands

**The store.** `bp_fs::RecentStore`, file `app_local_data_dir()/recent.txt` (local, not roaming). One header line
`bp-recent 1`, then one line per entry: id, time, the extensions the granting dialog accepted, and the absolute path,
percent-encoded. The folder is created `0700` on Unix. The file is read and written only if it is a regular file, not
a link (a planted link can't redirect the write or the read), read with `read_limited` at 64 KiB and written with
`write_atomic`.

**Parsing is strict** (the file is untrusted input; another program or a damaged disk may have written it). A line is
skipped, never an error, unless: the id is `^[0-9a-f-]{1,64}$`; the time is 1 to 16 digits and at most 8.64e15; there
are 1 to 16 extensions of 1 to 16 ASCII letters and digits; every `%` is followed by two hex digits; there is no raw
control byte; the decoded bytes are UTF-8; and the decoded path is absolute, has a file name, is at most 4,096 bytes and
has **no control character, NUL included**. So no malformed or NUL-carrying path ever reaches `fs::metadata` or
`File::open`. Later duplicates of an id or a path are skipped, and at most ten entries are kept. Table tests,
deterministic fuzzing of random lines and damaged files, and a round trip of random paths cover it
(`crates/bp-fs/src/recent.rs`).

**The five commands** (all in the capability, `allow-recent-*`):

| Command         | Page sends  | Rule                                                                                                                                           |
| --------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `recent_list`   | nothing     | Returns `{ id, name, location, openedAt }`. The extensions stay in Rust.                                                                       |
| `recent_add`    | a grant id  | Copies the path and extensions of a grant that already exists in this session. An unknown grant is `not_granted`. The page never sends a path. |
| `recent_open`   | an entry id | A malformed or unknown id is `not_found`. Otherwise checks the path (below) and creates a **new read and write grant**.                        |
| `recent_remove` | an entry id | Removes it. Never touches the file it names.                                                                                                   |
| `recent_clear`  | nothing     | Empties the list.                                                                                                                              |

**Why the page can't name a path.** `Grants::insert` is crate-private: only the native dialogs and `RecentStore::open`
create grants, and `RecentStore::open` only uses paths that `recent_add` copied from a dialog's grant. So the set of
paths a page can ever reach is exactly the set the user picked in a native dialog, in this session or an earlier one.

**ADR 0013 §2's checks still apply to a reopened file.** The stored entry keeps the extensions its dialog accepted, and
the new grant carries them, so `fs_write` refuses a symlink whose real target has none of them, as for any dialog
grant. `recent_open` also checks before granting: the path must be a regular file now (else `not_found`), and if it has
become a link to a file with none of the extensions, it is `permission_denied`. A grant with no valid extension is
**not recorded at all**, because an empty list turns the symlink check off (#147); the store can't be used to keep such
a grant across sessions.

**Accepted risk: reopening without a prompt.** `recent_open` gives the page read **and** write grants, with no user
gesture and no prompt, to up to ten files the user picked in a native dialog in **earlier** sessions. Before the store,
a hijacked page could reach only files picked in the current session. Accepted because:

- this is how desktop apps' Open Recent behaves (it asks nothing), and asking each time would make the feature useless;
- the page sends only an entry id, never a path; the paths are those a native dialog granted; and the list holds at most
  ten;
- a reopened grant goes through the same checks as a dialog's (extension-bound symlink check on write, size limit on
  read and write);
- the web build still asks again through the browser's `requestPermission`.

Related: a hijacked page can also call `recent_add` with any grant of the current session, so it can turn a file the
user picked once into one it can reopen in later sessions. That stays inside the same bound (files the user picked in a
dialog, at most ten). Clear Recent revokes all of it; removing an entry revokes that one.

**Clicks on the macOS bar open the row they showed** (#198 item 4). Open Recent rows have position ids, and the list
can change while a new bar is on its way to the OS. `native-menu.ts` resolves a click on `file.openRecent.<n>` only if
position `n` is the same entry in the last list Rust confirmed and in every list sent since; otherwise the click opens
nothing. `show` resolves only once Rust has the nodes: a failed `menu_update` resends the whole bar with `menu_set`,
and if that fails too the native bar stops answering and the page falls back to the hamburger menu (ADR 0018 §3 and
§7). At worst a click opens nothing, never a different file.

**Labels and `location`.** Names and folders come from disk. Labels are cleaned (`visibleText`, as `displayName`:
invisible and bidi characters removed) and bounded: a name of at most 80 characters plus a folder suffix of at most 60,
under the 200 characters Rust's menu accepts, so a long path can't break the bar. `createTauriRecent` validates every
DTO from Rust (id pattern, a time a `Date` holds, a name of at most 255 units through `cleanRecoveredName`, a location
of at most 4,096 units) and drops bad ones and duplicate ids.

**Privacy.** `recent.txt` holds full paths in the user's local app data folder, readable only by the user on Unix (the
folder is `0700`). The paths never leave the machine. The errors the commands return carry the OS error text, not the entry's path (the
page gets the path anyway, from the grant `recent_open` returns).

**Two app instances** share the file: each change re-reads it under a lock before writing, and the last write wins. A
lost update costs one entry, never a corrupt file (the write is atomic).

## 5. Opening a `.bp` file (ADR 0012, ADR 0002)

A `.bp` file is a zip holding `manifest.json`, `document.json` and `resources/<sha256>` (ADR 0012 §1). The file may come
from anyone, so this is the main attack surface. This section records what the code does today; §5.2 gives the order of
the steps. Any change to `packages/io/src/container/`, to `serialize.ts`, `safe-keys.ts`, `validate.ts` or
`check-limits.ts` in `packages/model/src/`, or to `packages/model/src/schema/`, needs a Security review.

### 5.1 Where it runs

- Open, Open Recent, Revert to Saved and a recovery restore all read through `createWorkerReader`
  (`packages/ui/src/document/read-worker/worker-reader.ts`, #81, PR #228). Each read gets a new module Web Worker that
  runs `readBp`, and the worker is ended on every way out.
- After `READ_TIMEOUT_MS` (30 s) the read fails with `read_aborted` (`aborted: 'timeout'`) and the worker is terminated:
  that is what stops a runaway parse. A worker that crashes gives `read_aborted` (`aborted: 'worker_error'`). Neither is
  retried on the main thread.
- The file bytes are transferred, not copied. The reply is structured-cloned, which gives `nodes` and `resources` a
  prototype again, so the page restores null prototypes (`withNullPrototypes`).
- Only an error's `code` and `detail` cross back (`protocol.ts`), never its message, stack or `cause`.
- **Accepted:** where `Worker` doesn't exist or its constructor throws, `readBp` runs on the calling thread with no time
  limit (with one console warning). In practice that is Node and jsdom; browsers and the Tauri webview have workers.
- Open: #230 (the worker isn't yet checked under the desktop CSP; if it were blocked, every open would fail closed with
  `read_aborted`) and #229 (a throw from `postMessage` inside the worker waits for the timeout instead of failing at
  once).

### 5.2 Size limits

`DEFAULT_LIMITS` in `packages/io/src/container/limits.ts`. The app never overrides them; only tests do.

| Limit              | Value                                                                      |
| ------------------ | -------------------------------------------------------------------------- |
| `maxFileBytes`     | 1 GiB                                                                      |
| `maxEntries`       | 10,000 (every entry, ignored ones included)                                |
| `maxManifestBytes` | 1 MiB                                                                      |
| `maxDocumentBytes` | 128 MiB                                                                    |
| `maxResourceBytes` | image 64 MiB, video 512 MiB, Lottie 32 MiB, font 32 MiB (see step 4 below) |
| `maxTotalBytes`    | 1 GiB, the sum of the declared sizes of all entries                        |
| `maxRatio`         | 200, for deflated entries over 1 MiB (`ratioFloorBytes`)                   |

The steps of `read()` in `packages/io/src/container/read.ts`, in order (ADR 0012 §5):

1. The file size (`maxFileBytes`) and the `PK\x03\x04` signature.
2. The central directory (§5.3): the entry count against `maxEntries` from the end record, before any entry is read,
   then the bounds of every header.
3. **The manifest only** (§5.4): a second `manifest.json` is `duplicate_entry`; its declared size is checked against
   `maxManifestBytes` and its header against the compression rules, then it is inflated (bounded) and parsed. At 1 MiB
   it is never over `ratioFloorBytes`, so `maxRatio` doesn't apply to it.
4. The entry table, for every entry (`checkEntryTable`, §5.3): the name allow-list, `duplicate_entry`, the compression
   rules, then `maxDocumentBytes`, a cap on every `resources/*` entry at the **largest** kind limit (512 MiB),
   `maxTotalBytes` and `maxRatio`.
5. `document.json` (§5.5): inflated and parsed only after step 4.
6. The resources the document lists (§5.6): the per-kind `maxResourceBytes` and the other metadata checks, then
   inflating and checking the bytes.

So each entry's own size and header rules are checked before that entry is inflated. Every limit is checked before
`document.json` is inflated or parsed (this is ADR 0012's "all size checks happen before `JSON.parse`"), but the
manifest is parsed earlier, under its own 1 MiB cap, and the per-kind resource limits come after the document. `writeBp`
applies the same limits, so BP never writes a file it refuses to open.

**Accepted:** everything is held in memory: a file of up to 1 GiB plus up to 1 GiB inflated, in the worker (ADR 0012,
risks).

### 5.3 The zip reader

- BP doesn't use fflate's `unzipSync`. `readCentralDirectory` (`packages/io/src/container/entries.ts`) is a hand-written
  parser that treats every field as hostile. The end record must be in the last 64 KiB + 22 bytes. Its entry count is
  checked against `maxEntries` before anything is allocated. The central directory, every header and name, and every
  entry's data must lie inside the file and end before the central directory. Zip64 markers and the encryption flag
  (bit 0) are `corrupt`.
- Only these names are allowed: `manifest.json`, `document.json`, `resources/` (a directory entry of size 0) and
  `resources/` followed by 64 lowercase hex characters. Anything else is `unexpected_entry`; a repeated name is
  `duplicate_entry`. **No entry name is ever used as a path and nothing is extracted to disk**, so there is no zip-slip.
  Resources are looked up by their validated id.
- An entry must be stored (compressed size equal to the declared size) or deflated (compressed size at most zlib's
  `deflateBound` of the declared size). Anything else is `unsupported_compression` or `corrupt`.
- **What bounds CPU:** deflated entries go through fflate's streaming `Inflate` in 16 KiB chunks (`INFLATE_CHUNK`), and
  the output callback throws as soon as the output passes the declared size. The work is at most the declared size plus
  one chunk's expansion (about 17 MB). Output shorter or longer than declared is an error. Don't reintroduce `unzipSync`
  or `inflateSync` with a caller-sized buffer for untrusted input: that bounds memory but not CPU (a block with no
  end-of-block code keeps decoding). The "inflate bombs" tests in `read.test.ts` pin this behavior.
- Only the manifest, `document.json` and the resources the document lists are inflated. Other valid entries count
  towards the limits and are never inflated.
- CRC-32 isn't checked; integrity comes from the SHA-256 checks (§5.5, §5.6). They show the file is consistent, not who
  made it: an attacker computes the hashes too.
- **Supply chain:** `fflate` has a single maintainer and no dependencies, and is pinned exactly at 0.8.4. A version
  bump, or a switch to another inflate library, needs Security review.

**Accepted: the parser is lenient** (Security review of PR #142). It:

- doesn't compare the local header with the central header (name, method, flags);
- accepts trailing bytes after the end record and doesn't check the comment length;
- doesn't check the disk numbers or the entries-on-this-disk field;
- allows overlapping or shared local headers (`maxTotalBytes` still bounds the total output);
- ignores flag bits 3 (data descriptor) and 6 (strong encryption, when bit 0 is clear).

So another zip tool can disagree with BP about what a file contains. That is harmless while BP is the only consumer:
resources are SHA-256 addressed and unreferenced entries are never inflated. Tighten these checks before adding file
signing, content scanning or a second reader.

Open: #143 (an interop test with Info-ZIP output and data descriptors; the entry count is checked before the manifest,
which a newer format may need to change; a lint rule that keeps DOM globals out of `packages/io`, so `readBp` stays
worker-safe).

### 5.4 The manifest

The manifest is the first entry inflated and parsed: after the central directory (step 2 of §5.2) and before the entry
table checks of §5.3 (step 4). It is decoded as strict UTF-8 and parsed with `JSON.parse` and the `__proto__` reviver
(`parseManifest` in `read.ts`). Any exception there is `corrupt`: a syntax error, a `__proto__` key, or a `RangeError`
from deep nesting. `format` must be `bp`. A newer `formatVersion` or `schemaVersion` gives `newer_version`. Then a
strict zod schema applies: unknown keys are errors, `generator` is at most 200 characters and `sha256` matches
`^[0-9a-f]{64}$`.

### 5.5 The document

`document.json` must exist and have the length and SHA-256 the manifest declares. It is decoded as strict UTF-8 and
given to `deserialize` (`packages/model/src/serialize.ts`):

1. **`JSON.parse` with `rejectProtoKey`** (`safe-keys.ts`, #83). A `"__proto__"` key at any depth, escaped or not,
   throws a `SyntaxError`. Any exception from `JSON.parse` is caught and returned as a `json` load error.
2. **`migrate`** (`migrate.ts`) reads `schemaVersion` (an integer ≥ 1; a newer one gives `newer_version`) and runs the
   migration steps on the untyped JSON. The registry is empty at schema v1. Future steps get hostile, unvalidated input:
   they must not recurse without a bound, look up untrusted keys without `Object.hasOwn`, or make the input much larger.
3. **`validateDocument`** (`validate.ts`):
   - **Limits first** (`check-limits.ts`, #81): the node and resource counts (500,000 and 10,000, counted without
     listing the keys) and every array's length, against `DOCUMENT_LIMITS` (`schema/limits.ts`). It is one walk of the
     fields the schema knows, without zod. Input over a limit gets a single `limit_exceeded` issue and never reaches
     zod. `readBp` reports any `limit_exceeded` issue as `too_large`.
   - **`__proto__` check** (`findForbiddenKey`, #83): an own `__proto__` member anywhere is `forbidden_key`, for input
     that didn't come through the reviver. Iterative, and each object is visited once.
   - **zod:** the document shell first, then node by node, stopping at 50 issues. Objects are strict. Every free-text
     string has a `.max()` from `DOCUMENT_LIMITS` that aborts before any pattern runs; ids, colors, resource ids and
     grid cell keys are bounded by their patterns. Every number has a finite range from `NUMBER_LIMITS` (#82; for
     example coordinates ±1e7 and matrix `a` to `d` ±1e4), so `1e308` is `out_of_range`, and NaN and Infinity can't get
     in.
   - **`checkReferences`:** key and id agreement, dangling and mistyped references, one parent per node, orphans and
     cycles, placement rules, resource existence and kind, symbol cycles. The walks are iterative (an explicit stack, an
     iterative Tarjan), O(nodes + references), and report at most 50 issues.
   - The result's `nodes` and `resources` have null prototypes (`withNullPrototypes`), so `doc.nodes['constructor']` is
     undefined.
4. The schema version found in the document must equal the manifest's `schemaVersion` (`corrupt` otherwise).

### 5.6 Resources (#84)

For each resource the document lists, in id order and before inflating any of them: the entry must exist
(`missing_resource`), `mime` must be allowed for the kind (`unsupported_resource`), and `byteLength` must be within the
kind's limit (`too_large`) and equal the entry's declared size (`resource_mismatch`). After inflating,
`verifyResourceBytes` (`entries.ts`, `mime.ts`) checks the length, then the magic bytes of the declared type, then the
SHA-256 against the id (`resource_mismatch`).

- Allowed types: PNG, JPEG, GIF and WebP; `video/mp4`; Lottie as `application/json`; TTF, OTF, WOFF and WOFF2. SVG is
  refused, because there is no sanitizer yet.
- `video/mp4` needs `ftyp` at offset 4 and a major brand from a fixed list (`isom`, `iso2`, `iso4`, `iso5`, `iso6`,
  `mp41`, `mp42`, `avc1`, `M4V `), so QuickTime, HEIC and AVIF are refused.
- **Accepted:** only the magic bytes are checked. A Lottie resource needs only `{` as its first non-blank byte, and an
  image's `width` and `height` aren't checked against the image. The decoders (the browser, CanvasKit) get the bytes as
  they are; see §6.1 and Renderer in §7.

### 5.7 Properties

Checked on 2026-12-28 against `main`, with Node 22.24 for the measurements.

**Deep nesting.** V8's `JSON.parse` doesn't recurse by itself (5 million levels parse without a reviver), but a reviver
does. With `rejectProtoKey`, parsing throws `RangeError: Maximum call stack size exceeded` beyond about 2,300 levels
(2,319 arrays or 2,318 objects on Node's main thread; the exact depth depends on the engine and the thread's stack
size). `deserialize` catches it, so `readBp` rejects with `invalid_document` and
`loadError: { kind: 'json', message: 'Maximum call stack size exceeded' }`. In the manifest it is `corrupt` (the "error
contract" tests in `read.test.ts`, which pin both). It is never an uncaught exception. Below that depth, nesting does no
harm: the format is normalized, strict objects reject unknown keys without looking inside them, the limit walk follows
only the schema's fixed fields, and `findForbiddenKey` is iterative.

**zod can still throw (#235).** Some containers under their caps let zod collect more than about 120,000 issues, and zod
merges them with a spread that overflows the stack. `deserialize` then throws a `RangeError` instead of returning
`{ ok: false }` (confirmed on `main` with 150,000 invalid ids in a page's `children`). `readBp` turns this into
`corrupt` with an empty detail, and the worker's time limit bounds the time, so opening a file still fails safely. Other
callers of `deserialize` and `validateDocument` (the private `check()` inside `createEditor` in
`packages/commands/src/editor.ts`, and paste later, #26) have no such cover. Records with no count cap (`pluginData`,
`overridden`, and state and repeat-grid `overrides`) are bounded only by `maxDocumentBytes` and the time limit.

**No ReDoS.**

- `PATH_DATA_PATTERN` (`schema/nodes.ts`) is anchored, but it is the JSON Schema `pattern`, **not** what validates: V8
  throws a `RangeError` on it near 10 million characters, and JavaScriptCore stops matching from about 260,000.
  `isPathData` validates instead, with sticky regexes matched one segment at a time. Command letters are distinct and
  numbers are separated by single spaces, so backtracking never leaves the current number, and the match is linear. The
  `.max()` of 2,097,152 characters runs first and aborts. Hostile 2-million-character inputs took 1 to 22 ms.
  `pathDataOutOfRange` is a single scan.
- `ID_PATTERN` (`^[A-Za-z0-9_-]{1,64}$`), the resource id (`^[0-9a-f]{64}$`), the color (`^#[0-9a-f]{8}$`),
  `CELL_KEY_PATTERN`, `RESOURCE_ENTRY` and the manifest's `sha256` are anchored, with one character class and a bounded
  count each, and no nested quantifiers. A 1 MB string that doesn't match fails in under 1 ms.

**Bounded errors.**

- At most 50 issues (`MAX_ISSUES` in `validate.ts`), from the limits check, the node loop, the zod conversion and
  `checkReferences`.
- Paths are JSON Pointers. Each segment is cut to 64 UTF-16 units plus `…`, and C0, DEL, C1, U+2028 and U+2029 are
  written as `\uXXXX` (`toPointer`). A `forbidden_key` path keeps at most 16 segments.
- Echoed values go through `describe` (`schema/primitives.ts`): strings are cut to 40 characters and escaped the same
  way; objects and arrays are named, not printed.
- Zip entry names in errors are cut to 80 characters plus `…` and escaped the same way (`boundEntryName` in
  `packages/io/src/container/errors.ts`).
- Dialogs show only a message chosen by the error code (`file-errors.ts`). The console gets the `code` and `detail`,
  never the error object or its `cause` (`runtime.ts`, `recovery.ts`).
- The `message` of a `json` load error is the engine's own `SyntaxError` text, which in V8 quotes a few characters of the
  input raw. `deserialize` cuts it to 200 characters plus `…` and escapes it the same way as paths.

### 5.8 Open findings and accepted risks for loading

Open:

- #235: zod can throw a `RangeError` on large invalid containers, and some records have no count cap (§5.7).
- #243: a node with id `constructor` loads, but undoing an edit inside it throws (Immer refuses the path), which leaves
  the history out of step with the document. #96 item 1 proposes refusing `Object.prototype` names in `IdSchema`, which
  would also close this.
- #143 (zip reader, §5.3), #229 and #230 (read worker, §5.1).
- A schema-valid document can still make the renderer do too much work or trap CanvasKit: see §6.1 and Renderer in §7.

Accepted, as described above: the main-thread fallback where there are no workers (§5.1); everything in memory up to the
limits (§5.2); the zip parser's leniency (§5.3); hashes that show consistency, not origin (§5.3); resource types checked
by magic bytes only (§5.6).

## 6. Renderer

### 6.1 Work per frame (#101, #281, #287)

The validator caps the cells along each chain of nested repeat grids (`maxGridCells`, ADR 0002), but not the work of a
whole frame: cells times template size, or many sibling grids, can ask a valid document for billions of node draws, and
one node's draw can cost from one rect fill to hundreds of rasterizations of a 2 MiB path. `drawScene`
(`packages/render/src/draw/draw-scene.ts`, ADR 0005) therefore spends at most **2,000,000 units of work per frame**
(`maxFrameWork`; it was `maxFrameNodeVisits`, a node count, before #294). Each cost is charged before the work is done:

| What                                                                                   | Units                                         |
| -------------------------------------------------------------------------------------- | --------------------------------------------- |
| A visit: one request to draw a node or a grid cell's template, painted or not          | 1                                             |
| Each path draw or clip of a leaf that isn't culled (a fill, a stroke, a stroke's clip) | `1 + floor(commands / 10)` (rect and oval: 1) |
| A dashed stroke, on top                                                                | `floor(min(10^6, dashes) / 10)`               |
| A group's mask shape, per group visit                                                  | `1 + floor(commands / 10)`                    |
| An artboard that isn't culled                                                          | 1 per fill                                    |
| A filter layer (leaf or container)                                                     | 10                                            |
| A background blur                                                                      | 10 plus one draw of the node's shape          |

`dashes` is estimated from an upper bound on the outline's length (a rect or oval's box perimeter, a path's control
polygon), so it errs high. The path term multiplies the draws because each draw rasterizes the whole path. A NaN cost
or limit refuses (`charge` fails closed).

When a cost doesn't fit, that node and every later one is skipped, so the cut is a clean suffix in paint order, and
`drawScene` returns `complete: false`. A single extreme node (a 2 MiB path with 100 fills) can be over the limit on its
own and is then not drawn. It marks what it skipped where a box is known without walking the subtree (artboards, repeat
grids, scroll groups), with at most 64 placeholders (`maxFramePlaceholders`), searching at most 10,000 siblings per
child list (`maxSkippedSiblingScan`). Work that walks a subtree or a child list (a grid template's box, a container
mask's box, a group's mask split) is done once per node per frame.

**Measured cost per unit** (Security reviews of #294; CanvasKit 0.42, CPU surface, 1920x1080, Node). The reference is a
10 x 10 rect fill, 1 unit, at 0.015 ms, so the worst intended frame is about 30 s on the CPU backend. A 1,000-command
path fills in 1.0 to 1.3 ms (101 units, about 0.01 ms per unit) and dashed strokes run at about 0.003 ms per unit, both
under the reference; the slowest 500,000-segment fill measured took 3.4 s (about 0.07 ms per unit). **Solid strokes of
self-overlapping paths are the widest spread:** a 500,000-segment zigzag stroked at width 4 takes 5.8 s for 50,001
units, about 0.12 ms per unit or 8 times the reference, so a frame made only of such strokes can take about 4 minutes. The WebGL backend has not been measured; calibrating the constants there is #295.

Not modeled yet:

- **Area.** A draw costs the same at 10 px as full-screen. Measured: a full-screen translucent rect fill takes 107 ms (1
  unit), a drop-shadow layer 368 ms (10 units), a background blur 600 ms (about 11). A shadow offset can grow every grid
  cell's layer to the whole screen at low zoom. #296 charges filter layers and blurs by on-screen area.
- **Layers** (`saveLayer` for opacity, blending and isolation) cost nothing yet (#295).
- **The first-visit path parse.** `leafGeometry` parses a path's `d` (up to `maxPathDataLength`, 2 MiB) before the
  leaf is charged. It is cached per node object, so it is bounded by the document's size, not by the number of visits;
  an edit re-parses only the node it replaced.

**Unvalidated documents.** Shared children and cycles are rejected by `checkReferences` (§5.5), but a document can reach
the renderer without validation (an edit or migration bug, later plugins). The budget bounds the draw walk. The walks
outside it visit each node once (#298): `isolatingContainers` memoizes its answer per node and treats a cycle as
blending (an extra layer, not a missing one), and `boundsInSpace` keeps a seen set, so a repeat visit adds nothing to a
box (which can then be too small, for invalid input only). Both keep the depth cap of 256, and so does the draw walk;
`maxSkippedSiblingScan` bounds the placeholder search, which runs once per open level after the cut, to 256 x 10,000
sibling lookups. Still unguarded (#299): `geometryBox` (selection overlay; in `drawScene` only on leaf masks) has the
depth cap but no seen set, and the hit test has neither, so a cycle overflows the stack on hover. None of this is a
substitute for validation.

Accepted or open:

- The budget bounds the frame, not its time: a frame at the limit takes tens of seconds on the CPU backend (minutes with
  the stroke spread above), and every pan or zoom repeats it (#115, #295, #296).
- While the latest frame is incomplete, the canvas shows a passive notice (#286). Raster export and Preview don't use
  `drawScene` yet; when they do, they must check `complete` too (#31).

## 7. Open findings by area

| Area             | Issues                                               |
| ---------------- | ---------------------------------------------------- |
| `.bp` loading    | #143, #229, #230, #235, #243, #96 item 1             |
| Desktop file IPC | #147                                                 |
| Recent files     | #198 items 1 and 2, #204                             |
| Recovery         | #190, #192                                           |
| Native menu bar  | #166                                                 |
| Renderer         | #101, #111, #115, #118, #240, #281, #295, #296, #299 |
| Process and CI   | #68, #94, #186                                       |
