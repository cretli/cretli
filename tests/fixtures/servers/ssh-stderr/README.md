# Collector stderr fixtures (stage 4b)

Hand-written from the OpenSSH messages printed when a bastion refuses the
`direct-tcpip` channel of a `ProxyJump` (`channels.c`
`channel %d: open failed: %s: %s`, then `stdio forwarding failed` from the
jump process). `via-bastion-prohibited.txt` is the `permitopen` refusal
(`administratively prohibited`); `via-bastion-open-failed.txt` is another
non-connect open failure. A refused *connection to the target*
(`open failed: connect failed: …`) is not a permission problem and stays in
`tests/fixtures/ssh-stderr/via-target-refused.txt`.

`lib/servers/collector.js` (`classifyCollectorFailure`) must classify both as
`jump-target-not-permitted`; see `tests/servers-collector.test.js`.
