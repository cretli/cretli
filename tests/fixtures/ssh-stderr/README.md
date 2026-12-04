# OpenSSH stderr fixtures

Recorded from OpenSSH_8.4p1 (Debian 11) against loopback sshd instances
(`127.0.0.1:22` and a throwaway user-level sshd on `127.0.0.1:2222`). In the
`via-*` files the bastion is `127.0.0.1` (port 2222) and the target is
`localhost` (port 2222) reached through `ProxyJump`. Temporary paths were
replaced with `/home/dev/.ssh` and the login with `deploy`; the message text is
unchanged.

`direct-timeout.txt` is the only hand-written file (sshconnect.c
`connect to host %s port %s: %s` with `ETIMEDOUT`): recording it needs an
unroutable network address.

`lib/projects/ssh-match-classify.js` must keep classifying every file here; see
`tests/projects-ssh-match.test.js`.
