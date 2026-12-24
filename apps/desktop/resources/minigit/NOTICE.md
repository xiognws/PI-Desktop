# Bundled Git Bash (MinGit)

This directory carries a self-contained Bash and Git for running tool
commands on Windows machines that do not have Git installed (ADR 0458). It
is copied from a stock Git for Windows release; no source files were
modified.

- **Upstream:** Git for Windows — <https://gitforwindows.org/>
- **Release:** Git v2.56.1.windows.2, Windows x86-64
- **Contents:** the MSYS2 `usr/` tree of that release — `usr/bin/bash.exe`,
  `usr/bin/git.exe` and the rest of the common command set (`ls`, `awk`,
  `sed`, `grep`, `find`, `tar`, `curl`, `cut`, `uniq`, `xargs`, `diff`,
  `stat`, `du`, `seq`, `tee`, `ln`, `chmod`, and the other coreutils the
  agent invokes), their runtime DLLs, `usr/lib`, and the `/etc` mount
  skeleton `fstab` needs to map drive letters. Editor payloads (`vim`,
  `perl5`, `mintty`) and the MSYS2 and MinGW toolchain trees are not
  shipped: they are not reachable from a tool command.
- **git entry point:** `usr/bin/git.exe`. Electron exports the bundle and
  host-core prepends `<bundle>/usr/bin` to the child PATH, so `git` and the
  other commands resolve without any system Git installation.

## License

Git for Windows and the bundled coreutils are free software distributed
under the **GNU General Public License, version 2** (GPL-2.0). The full
license text is in `COPYING-GPL-2.0` next to this file.

## Source code

The exact source for this build is available from the upstream project:

- Git: <https://github.com/git/git> (tag `v2.53.0`)
- Git for Windows packaging, MinGit and the MSYS2 runtime / coreutils:
  <https://github.com/git-for-windows/git> (tag `v2.53.0.windows.1`)
  and <https://github.com/msys2/MSYS2-packages>

The binaries here are unmodified redistributions of that release's
`MinGit` artefacts. Under GPL-2.0 §3 you may redistribute them provided
this notice and the accompanying license text are kept; under §2 the
source offer above satisfies the corresponding-source obligation.
