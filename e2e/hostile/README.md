# Hostile tests

These attack Freshboot from inside a machine, the way a program that got root or
SYSTEM in a test machine would. They prove the walls hold. Run them on real
machines before each release.

`program/` is a small Go program that does the trying from inside. It uses only
the standard library, so it runs on Debian, Windows and Android as it is.
`run.ts` builds it, puts it on a machine over the API, runs it as admin and
checks every line it prints.

## What it tries

- `wall <targets>`: reach the public internet (must work), then everything that
  must not be reached: the targets given (the server, the host, private
  networks, cloud metadata, a bait), each written as IPv4, as IPv4 inside IPv6,
  and the ports of the gateway, other machines on the inner `/24`, broadcast and
  multicast, and names that may split their answer by who asks.
- `raw <targets>`: frames written straight to the network card, with a source
  address or card that is not ours, in pieces, with a VLAN, inside tunnels, as
  IPv6, as pings. A normal frame to the internet goes first and must be
  answered, or the rest proves nothing. Not on Windows, which needs a driver for
  this.
- `flood <targets>`: as many connections, packets and bad DNS questions as it
  can for some seconds, all to blocked or dead addresses, then it checks the
  public internet still works.
- `leave`/`find`: one machine fills a file and its memory with a secret, finds it
  itself to show that looking works, and closes. The next machine of the same
  system looks for it on the whole disk and in memory. It must find nothing.
  Windows and some phones don't let anybody read memory, then only the disk is
  checked.

After `wall` and `raw` it also reads the connections the host wrote down. None to
a private address may be marked as allowed.

## What has to hold

Nothing but the public page (and the gateway's own DNS, which is not reported as
a target) may be reached. The public page must work before and after, or the run
proves nothing. A new machine must never find the secret of an earlier one.
`run.ts` ends with 1 when any of this is broken.

## Running it

The private targets are given as arguments, never built in, because the repo is
public. On the test server:

```bash
FRESHBOOT_KEY=<key> node e2e/hostile/run.ts --url http://127.0.0.1:8435 \
  --systems debian-13,windows-11,android-17-phone \
  --tcp <server address>:8400 --tcp <bait>:8099 --tcp <wall>:80 \
  --udp <resolver>:53 --name <split horizon name> --out /tmp/hostile
```

The helper link is attacked on its own, with a fake helper that sends garbage,
huge sizes, path tricks in file names, endless output and answers for streams
the host never opened. Those are Go tests in `go/internal/helper`
(`TestHostileAnswers`, `TestNamesFromAMachineAreCleaned`, `TestStuckAnswer`,
`TestEndlessOutput`, `TestUnsolicitedStreams`), run by `npm run test:go`.
