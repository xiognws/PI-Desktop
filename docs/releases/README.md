# Release notes

One file per released build: `v<version>.md`, where `<version>` is the workspace
version in the root `package.json` at the time of the build. Rule: `AGENTS.md` §19.

Why the folder exists: the installer, `pi-desktop-host-core` and `pi-autotest` are
all stamped with that version and print it at startup, and the packaged tree is
verified against it. A bug report that names a build can then be matched to exactly
what was in it — and two builds can never carry the same number.

## Process

1. Bump the smallest segment of the JS/Electron version (`0.22.0` → `0.22.1`) in
   `package.json`, in the same commit as the change being built. The Rust workspace
   version moves only at a release boundary — it is compiled into the binaries, so
   every bump is a full Rust rebuild (13 minutes for `host-core` alone).
2. Copy `TEMPLATE.md` to `v<version>.md` and fill it in.
3. Build. The packaged-tree verification prints the version it stamped; the note must
   match it.
4. Never reuse a version that already has a note. If a build is discarded before
   shipping, keep its note and bump again — the record is of what was built.

## Files

| file | content |
| --- | --- |
| `TEMPLATE.md` | the structure every note follows |
| `v<version>.md` | what that build contains |

Notes are written for whoever runs that build — what they get, what to watch, and how
it was verified. They are not commit messages: file paths do not belong here.
