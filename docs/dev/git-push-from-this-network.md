# Pushing to GitHub from this network

The delivery step in `AGENTS.md` §5 ends with `git push origin main`. On this
network that command needs a specific shape, because plain HTTPS to
`github.com` is only intermittently reachable and the proxies are not reliable
enough to depend on.

## What works

```bash
export GH_TOKEN='<personal access token>'          # 只在本 shell，别写进 .git/config
CRED='!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'

git -c credential.helper="$CRED" -c http.version=HTTP/1.1 \
    push https://github.com/<owner>/<repo>.git main
```

Three details carry the whole thing:

- **A token is required.** Without credentials the proxies answer `429`, and git
  falls back to an interactive prompt that fails as
  `could not read Username`. The token is what makes the direct connection
  worth retrying at all.
- **`http.version=HTTP/1.1`.** The default HTTP/2 connection is the first thing
  to break on this link; it surfaces as
  `Recv failure: Connection was reset` partway through the upload.
- **A thin push, not `--no-thin`.** The thin pack is smaller and lands in one
  attempt; the full pack is more likely to be reset mid-transfer.

`fetch` is far more forgiving than `push` on this link — it usually succeeds on
the first try, and it also needs the token, so the same `CRED` helper applies.

## Retry, then verify

The failure is intermittent, not permanent: the same command that failed three
times can succeed on the fourth. Retry a few times before concluding anything,
and check the result against the remote rather than trusting the exit code:

```bash
git -c credential.helper="$CRED" ls-remote --heads \
    https://github.com/<owner>/<repo>.git main
git rev-parse HEAD          # both must print the same commit
```

A `push` that printed nothing useful and a stale `ls-remote` are both possible;
the two hashes agreeing is the only proof that the delivery landed.

## Proxies: fallback only

| Endpoint | State |
| --- | --- |
| `https://gh-proxy.com/https://github.com/...` | Frequently `429 Too Many Requests`; works again after it clears |
| `https://ghproxy.net/https://github.com/...` | `ls-remote` works, `fetch`/`push` fail with `expected flush after ref listing` |

Use a proxy only when direct retries keep failing. Never rely on a proxy's
readback — `ghproxy.net` served a cached, out-of-date tip while the real branch
had already moved on.

## Credentials

- The token lives in the shell environment for the length of one command. Do
  not put it in a remote URL, in `.git/config`, in a commit, in an issue, or in
  a log — `git remote -v` with a token in it is a permanent leak once pushed.
- When a token has been pasted into a chat, a ticket, or a terminal transcript,
  treat it as compromised and revoke it: GitHub → Settings → Developer settings
  → Personal access tokens. Issue a fresh one and set `GH_TOKEN` again; nothing
  else in this procedure changes.
- `GIT_TERMINAL_PROMPT=0` turns a credential problem into a fast, explicit error
  instead of a hang. Keep it on when running unattended.

## Why not SSH

TCP 22 outbound is blocked on this network, so `git@github.com:...` cannot be
used at all, regardless of keys.
