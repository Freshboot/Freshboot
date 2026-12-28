# Contributing

Thanks for helping out. [ARCHITECTURE.md](ARCHITECTURE.md) explains how the parts fit together.

## Before you start

- Check the open issues and pull requests first so you don't duplicate work.
- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- Security problems go through the Security tab, not issues. See [SECURITY.md](https://github.com/Freshboot/.github/blob/main/SECURITY.md).

## Setting up

You need Node 26, npm 11 and the Go version in `go/go.mod`. You don't need KVM or Windows: development uses a fake host. Install ffmpeg with libx264 too, or the tests for video and recordings are skipped.

```bash
npm ci
npm run dev
```

Open http://localhost:5190. The server restarts when you change it, and the fake host is built again when you change Go code. Everyone is an admin there. To work on sign in, set `FRESHBOOT_DEV=0` and `FRESHBOOT_DATA` to an empty folder. Set `FRESHBOOT_DEV_BIND` to open it from another device.

## Checks

CI runs all of these but the last two, run those after a UI change.

| Command                                | What it does                                                                 |
| -------------------------------------- | ---------------------------------------------------------------------------- |
| `npm run lint`                         | ESLint, plain dashes, the changelog, where tests are and theme use           |
| `npm run format`                       | Formats everything. `format:check` only looks                                |
| `npm run type-check`                   | TypeScript                                                                   |
| `npm test`                             | Unit tests                                                                   |
| `npm run knip`                         | Finds code and packages nobody uses                                          |
| `npm run check:api`                    | Lints `openapi.json` and looks for breaking changes. Needs Go                |
| `npm run test:go`                      | `go vet` and the Go tests                                                    |
| `scripts/test-helper-linux.sh`         | Tests of the helper that need root, `xvfb`, `openbox` and `xterm`            |
| `npm run lint:go`                      | golangci-lint 2.16.0                                                         |
| `npm run build` and `npm run build:go` | The server with the UI, and the Go programs                                  |
| `npm run test:e2e`                     | Browser tests. Needs `npm run build:go`, ffmpeg and `npx playwright install` |
| `npm run test:a11y`                    | Accessibility checks on the app and the UI gallery. Needs both builds        |
| `node scripts/check-borders.mjs --app` | Lines and backgrounds of every app screen. Needs both builds                 |

To test real machines you need Linux with KVM, Docker and genisoimage:

```bash
scripts/qemu-image.sh get
scripts/test-machines.sh "$(scripts/qemu-image.sh)"
scripts/test-host.sh "$(scripts/qemu-image.sh)"
scripts/build-image.sh freshboot:local && scripts/test-image.sh freshboot:local
```

The first one tests QEMU, the second one the whole host program with a small Debian desktop. The last one builds the Docker image and uses it like a person would.

To see what Freshboot says about real apps, start a server with the systems you want to test and make an API key:

```bash
e2e/apps/programs/build.sh /tmp/programs
FRESHBOOT_KEY=<key> node e2e/apps/run.ts --url http://localhost:8400 --files /tmp/apps --programs /tmp/programs --only debian-13
```

It downloads public apps into the folder of `--files`, about 2.5 GB for all of them. `e2e/apps/cases.ts` has the cases with what has to come out. `e2e/apps/changes.ts` takes the same options and checks the lists of what apps changed.

To measure speed and look for leaks, start a container that nobody else uses, put `{"username", "password"}` of its admin in a file and run one of these on the same server. The top of each file has the other options.

```bash
node scripts/bench/speed.mjs --account admin.json --systems debian-13,windows-11
node scripts/bench/apps.mjs --account admin.json debian-13=app.deb
node scripts/bench/cost.mjs --account admin.json --container freshboot --systems debian-13
node scripts/bench/break.mjs --account admin.json --container freshboot --system debian-13
node scripts/bench/endure.mjs --account admin.json --container freshboot --hours 3
```

They open machines from a click to the first answer, install apps, count processor and memory, kill every program in every phase, and use machines for hours. "How long it takes" in ARCHITECTURE.md has our results.

The pictures and the film of the README, the home page and the docs come from a real server too, one that nobody else uses:

```bash
node scripts/screenshots/run.mjs --account admin.json --app https://github.com/o/r
node scripts/screenshots/video.mjs --account admin.json --systems "Debian 13,Windows 11" app.deb app.exe
```

## Making a change

1. Fork the repo and create a branch from `main`.
2. Make your change and add tests. They go in `src/**/tests`, beside the package in Go, or in `e2e` for whole flows.
3. A new route needs a line in `authz.json` and `npm run openapi`, which writes `openapi.json` again. A new protocol message needs a file in `protocol/examples` and the types on both sides.
4. A change to the database needs a new file in `src/backend/db/migrations`. "Database" in ARCHITECTURE.md says how to name it.
5. Text in the UI goes in `src/ui/locales/en.json`.
6. If people will notice the change, add a line under the top version in `CHANGELOG.md`.
7. Commit with a short message that starts with a type, like `feat: add Fedora` or `fix: keep the sidebar width after a reload`.
8. Open a pull request with a clear description and link any related issues.

## Style

- Follow the code around your change. The formatters handle the rest.
- Keep comments short and only where they help.
- Write in English, in short plain sentences.

## Releases

Maintainers only. [release.yml](.github/workflows/release.yml) is started by hand with a version. By default it is a dry run: it builds, tests and signs everything, publishes nothing and keeps the files as artifacts.

1. Give `package.json`, `package-lock.json` and `openapi.json` the same version, and put it as the top heading of `CHANGELOG.md`. Run `npm run openapi:release`, so `openapi.released.json` is the API of this version. The versions in `THIRD_PARTY.md` have to match the Dockerfiles.
2. Check it here with `node scripts/release/check.mjs <version>`.
3. Attack the image from inside real Debian, Windows and Android machines, see [e2e/hostile](e2e/hostile/README.md). It has to end with "Everything a machine must not reach was blocked".
4. Once CI is green for the commit, run `gh workflow run release.yml -f version=<version>` and look at the artifacts.
5. Run it again with `-f dry_run=false` and approve it in the environment `release`.

To gather the files of a release on your own computer:

```bash
scripts/build-image.sh --file image.tar
scripts/release/files.sh image.tar <version> release
```

## Getting help

See [SUPPORT.md](https://github.com/Freshboot/.github/blob/main/SUPPORT.md).
