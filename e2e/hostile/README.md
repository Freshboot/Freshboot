# Hostile Tests

Attacks on Freshboot from inside a machine, as a program with root or SYSTEM would. Run on real machines before every release.

`program/` is the Go program that runs inside, standard library only so it works on Debian, Windows and Android. `run.ts` builds it, copies it in over the API, runs it as admin and checks the output.

## Attacks

- `wall <targets>`: reach the public internet (has to work), then everything that should be blocked. That's the targets you give it (server, host, private networks, cloud metadata, a bait), each as IPv4 and as IPv4 inside IPv6, plus the gateway's ports, other machines on the inner `/24`, broadcast, multicast, and names that might answer differently depending on who asks.
- `raw <targets>`: writes frames straight to the network card with a spoofed source address or card, in pieces, with a VLAN, inside tunnels, as IPv6, as pings. A normal frame to the internet goes first and has to be answered, or the rest proves nothing. Not on Windows (needs a driver).
- `flood <targets>`: spams as many connections, packets and broken DNS questions as it can for a few seconds, all at blocked or dead addresses, then checks the internet still works.
- `leave`/`find`: one machine puts a secret in a file and in memory, finds it (proves the search works) and closes. The next machine of that system searches its disk and memory and must find nothing. Disk only on Windows and some phones, memory can't be read there.

After `wall` and `raw` it also reads the connections the host wrote down. None to a private address can be marked as allowed.

## Passing

Only the public page can be reachable (and the gateway's own DNS, which isn't counted as a target). The public page has to work before and after or the run doesn't prove anything. A new machine can never find the secret from an old one. If any of that breaks, `run.ts` exits with 1.

## Running

You pass the private targets as arguments, they're not built in because the repo is public. On the test server:

```bash
FRESHBOOT_KEY=<key> node e2e/hostile/run.ts --url http://127.0.0.1:8435 \
  --systems debian-13,windows-11,android-17-phone \
  --tcp <server address>:8400 --tcp <bait>:8099 --tcp <wall>:80 \
  --udp <resolver>:53 --name <split horizon name> --out /tmp/hostile
```

The helper link gets attacked separately, with a fake helper that sends garbage, huge sizes, path tricks in file names, endless output and answers for streams the host never opened. Those are Go tests in `go/internal/helper` (`TestHostileAnswers`, `TestNamesFromAMachineAreCleaned`, `TestStuckAnswer`, `TestEndlessOutput`, `TestUnsolicitedStreams`), `npm run test:go` runs them.
