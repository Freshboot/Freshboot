# Hostile Tests

These attack Freshboot from inside a machine, like a program that got root or SYSTEM in a test machine would. They check the walls actually hold. Run them on real machines before every release.

`program/` is a small Go program that does the attacking from inside. It only uses the standard library so it runs on Debian, Windows and Android as is. `run.ts` builds it, puts it on a machine over the API, runs it as admin and checks every line it prints.

## Attacks

- `wall <targets>`: reach the public internet (has to work), then everything that should be blocked. That's the targets you give it (server, host, private networks, cloud metadata, a bait), each as IPv4 and as IPv4 inside IPv6, plus the gateway's ports, other machines on the inner `/24`, broadcast, multicast, and names that might answer differently depending on who asks.
- `raw <targets>`: writes frames straight to the network card with a source address or card that isn't ours, in pieces, with a VLAN, inside tunnels, as IPv6, as pings. It sends a normal frame to the internet first and that one has to get an answer, otherwise the rest proves nothing. Doesn't work on Windows, that would need a driver.
- `flood <targets>`: spams as many connections, packets and broken DNS questions as it can for a few seconds, all at blocked or dead addresses, then checks the internet still works.
- `leave`/`find`: one machine puts a secret in a file and in memory, finds it itself (so we know the search works) and closes. Then the next machine of the same system looks for it on the whole disk and in memory, and it must find nothing. Windows and some phones don't let anyone read memory, so there it only checks the disk.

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
