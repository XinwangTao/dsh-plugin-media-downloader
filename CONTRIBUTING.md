# Contributing

Thanks for helping. This repository is small on purpose: one DSH tool, one
contract layer, one offline test suite. The rules below exist because each one
has already caught a real defect.

## Setup

```bash
git clone https://github.com/XinwangTao/dsh-plugin-media-downloader.git
cd dsh-plugin-media-downloader
pnpm install --frozen-lockfile
```

Node.js ≥ 20 and pnpm 10 (the `packageManager` field pins the version). Use pnpm
only — a stray `package-lock.json` or `yarn.lock` will drift the dependency tree
and CI installs with `--frozen-lockfile`.

## The commands that define "green"

```bash
pnpm build           # tsc -p tsconfig.json  (checkJs + strict, 0 errors)
pnpm test            # vitest units + engine/hardening/load suites, all offline
pnpm crosscheck      # contract corpus × this repository's extractor
pnpm check:jwt       # every JWT in the tree must carry the all-A placeholder signature
pnpm validate:probe  # contract owner's validator: schema, invariants, byte hygiene, jwt-redaction
pnpm verify          # all of them, in order
```

**Tests may not touch the network.** Every provider response is a committed
snapshot under `fixtures/`; every HTTP failure shape is a `127.0.0.1` server
started inside the test. A test that needs the internet is not a test, it is a
flaky build.

`crosscheck` has three exit codes with three different meanings:

| exit | meaning | what to change |
|---|---|---|
| `0` | every runnable implementation agrees with the corpus | — |
| `1` | **divergence**: an implementation really disagrees | fix `src/input.mjs`, or change `CONTRACT.md` §11 **first** and regenerate the corpus |
| `2` | **vendoring/layout error**: corpus missing, empty or unparseable | fix the packaging — this is not a code bug |

Do not collapse `1` and `2`: a missing corpus file reported as a divergence
sends the next person to debug code that is fine.

## Never edit the corpus to match the implementation

`fixtures/` is the contract's executable form, not a regression dump. If the
implementation disagrees with a case, one of two things is true: the code is
wrong, or the contract is wrong. Decide which, in that order, and if the contract
must change, change `contracts/CONTRACT.md` first and regenerate the corpus —
then update both implementations together.

Every case carries `provenance` (`captured` / `synthetic`) and a note explaining
what it pins. A new case without a provenance note is not reviewable.

## Line endings (byte hygiene)

This repository ships text files that are compared byte-for-byte by the corpus
and by the schema tests, so line endings are normalised **in the repository**, not
in each contributor's `~/.gitconfig`:

```gitattributes
* text=auto eol=lf
fixtures/** text eol=lf
contracts/** text eol=lf
*.json text eol=lf
```

Measured behaviour (Windows, `core.autocrlf=true`):

| setup | fresh clone on disk |
|---|---|
| with `.gitattributes` | **LF (0 CR bytes)** ✅ |
| without `.gitattributes` | **CRLF (CR bytes present)** ❌ |
| committed from an already-CRLF working tree | index `i/lf` ✅, working tree still `w/crlf` ⚠️ |

If your working tree still has CRLF after a checkout, these are the commands that
were **measured** to fix it:

| command | works? |
|---|---|
| `git reset --hard` | ✅ |
| delete the file, then `git checkout -- <file>` | ✅ |
| `git checkout -- <file>` on its own | ❌ no effect |
| `git add --renormalize .` then `git checkout -- .` | ❌ no effect |

The last two are the "common-sense" answers and they do not work here; do not add
them to a guide.

## Fixtures and secrets

The fixtures are real captured provider responses, so they originally carried live
signed URLs (`https://<gateway>/get?token=<JWT>`). Before publication:

- every **signature segment** was replaced by 43 × `A` (the HS256 signature length);
- the three-part structure, the canonical base64url encoding and the claims
  (`url`, `filename`, `nbf`, `iat`, `exp`) are kept **byte-for-byte** — the expiry
  assertions derive from them, and a placeholder that still parses is auditable;
- hex session tokens (`k_token`) were zeroed;
- media bytes are never committed. The only media file in the tree is a synthetic
  clip generated locally with ffmpeg (`fixtures/media/README.md`).

**The gate is semantic, not textual.** Every JWT — real or placeholder — starts
with `eyJ`, because its header/payload are base64url of JSON objects. A
`grep eyJ` therefore can never reach zero while the structure is kept, and making
placeholders "not look like JWTs" would only teach the scanner to look away. The
property that matters is "the signature is not a credential":

```bash
pnpm check:jwt     # decodes every JWT; fails on any signature that is not 43 × 'A'
```

The remaining greps cover what really is textual — personal paths and private
addresses:

```bash
git grep -nE '[A-Za-z]:\\Users\\|/home/[a-z0-9._-]+/'       # personal path
git grep -nE '192\.168\.[0-9]{1,3}\.[0-9]{1,3}'             # private address
```

Note that a signed-URL grep (`snapcdn...token=…`) is *not* usable here for the same
reason as `grep eyJ`: the value after `token=` is base64url, so it matches the
placeholders too. `pnpm check:jwt` covers that case properly.

## Publication adaptations (do not "fix" these)

This tree was exported from a larger private development workspace, and a few
files differ from it **on purpose**. A straight copy from that workspace silently
destroys them — it has already happened twice, once caught by inspection and once
by a red CI, never by the copy reporting success.

| Where | Adaptation | Why |
|---|---|---|
| `src/paths.mjs` | `WORKSPACE_ROOT` is `PLUGIN_DIR`, not `PLUGIN_DIR/../..` | this repo is self-contained; the contract layer sits next to `package.json` |
| `src/net-guard.mjs` | RFC 1918 ranges are hex integers (`0xc0a80000`) | keeps the secret scan a plain `grep` for address literals |
| `fixtures/measurements.json` | `local_file: null` + a note | media bytes are not distributed here |
| `tests/hardening-tests.mjs` | the 192.168 example is built by joining parts | same secret-scan reason: the test exercises the *range*, not the host |
| `tests/run-tests.mjs` | reads `fixtures/media/sample.mp4`, not captured media; truncates at a fraction of its length | no media bytes here, and the synthetic clip is smaller than the captured one |

After any sync, confirm all five still hold. `git grep -nE
'192\.168\.[0-9]{1,3}\.[0-9]{1,3}'` must be empty, and the engine suite must still
pass: a hardcoded truncation length that exceeds the synthetic clip makes the
resume test pass vacuously or fail outright.

## Changing the provider chain

The order is contract, not preference: site API (`P1`) first for the platforms it
covers because it returns per-rendition metadata, `P2` (`yt-dlp`) next for
everything else, `P3` (native page scrape) last. Two invariants:

1. **A signed media URL is used immediately and never cached.** Only metadata may
   be reused. A failed transfer re-resolves; it never retries a dead URL.
2. **`326` (unsupported platform) is structural**: `statusCode === 326 && p` is a
   non-empty string. Never match the upstream English prose — it is localised.

## Pull requests

- One logical change per pull request; keep `pnpm verify` green.
- Add a corpus case for every input-normalisation fix, and a test for every bug.
  A fix without a failing-then-passing test does not count as verified.
- Update `CHANGELOG.md` under "Unreleased" for user-visible changes.
- Do not add dependencies for things the standard library does (the plugin ships
  with **zero** runtime dependencies; `vitest` and `typescript` are dev-only).
