<div align="center">

<img src="./public/icon.svg" width="120" height="120" alt="Freshboot Logo" />

<h1>Freshboot</h1>

<p>Test your app on brand new computers and phones, right in your browser</p>

<p>
  <img alt="Stars" src="https://img.shields.io/github/stars/Freshboot/Freshboot?style=flat&label=Stars&color=3574f0&labelColor=1a1a1a" />
  <img alt="Forks" src="https://img.shields.io/github/forks/Freshboot/Freshboot?style=flat&label=Forks&color=3574f0&labelColor=1a1a1a" />
  <img alt="Release" src="https://img.shields.io/github/v/release/Freshboot/Freshboot?style=flat&label=Release&color=3574f0&labelColor=1a1a1a" />
  <img alt="License" src="https://img.shields.io/github/license/Freshboot/Freshboot?style=flat&label=License&color=3574f0&labelColor=1a1a1a" />
  <a href="https://scorecard.dev/viewer/?uri=github.com/Freshboot/Freshboot"><img alt="OpenSSF Scorecard" src="https://img.shields.io/ossf-scorecard/github.com/Freshboot/Freshboot?label=OpenSSF%20Scorecard&style=flat&color=3574f0&labelColor=1a1a1a" /></a>
  <a href="https://www.bestpractices.dev/projects/18977"><img alt="OpenSSF Best Practices" src="https://img.shields.io/cii/level/18977?label=OpenSSF%20Best%20Practices&style=flat&color=3574f0&labelColor=1a1a1a" /></a>
</p>

<a href="https://freshboot.site">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/readme/wall-dark.webp" />
    <img src=".github/readme/wall-light.webp" width="720" alt="A test with Windows 11, Ubuntu 26.04 and an Android phone side by side, the same app open on all three" />
  </picture>
</a>

</div>

<br />

## Overview

Freshboot is a free and open source web app you host yourself for trying your app on clean computers and phones. Think BrowserStack, but you get the whole desktop and it runs on your server.

Upload your app and pick the systems. Each one opens in the browser as a fresh install with the app already on it. Closing a machine wipes it, and the screenshots, video and logs are saved.

This is version 0.1.0, expect bugs.

<br />

## Install

Needs a Linux server with KVM and Docker.

```sh
docker run -d --name freshboot --restart unless-stopped --device /dev/kvm -p 8400:8400 -v freshboot-data:/data ghcr.io/freshboot/freshboot:latest
```

Or with Docker Compose:

```yaml
services:
  freshboot:
    image: ghcr.io/freshboot/freshboot:latest
    container_name: freshboot
    restart: unless-stopped
    ports:
      - "8400:8400"
    volumes:
      - freshboot-data:/data
    devices:
      - /dev/kvm
    stop_grace_period: 15s

volumes:
  freshboot-data:
```

Then open http://your-server:8400 and make the first account. That account is the admin, so do it right away.

Plain HTTP works, but video is only smooth over HTTPS. See the [install docs](https://docs.freshboot.site/start/install).

<br />

## Features

- Windows 11, Debian, Ubuntu, Fedora and Android, built on your server in one click
- Open several systems at once and watch them side by side
- Installs .exe, .msi, .msix, .deb, .rpm, AppImage, Flatpak, snap, .apk and more
- Tells you if the app opened or crashed, and why
- Recordings, screenshots, logs and a list of what the installer changed
- Share links to running machines and results
- GitHub Action, CLI, API and MCP server
- Users, roles, 2FA, SSO and audit log
- Machines can't reach your network unless you allow it

<details>
<summary>Show every feature</summary>

### Systems

- Windows 11 Pro from Microsoft's download, your own ISO and key, or the 90 day eval
- Debian 13 (Xfce), Ubuntu 26.04 (GNOME), Fedora 45 (KDE Plasma)
- Android 16 and 17 phones and tablets with Play services
- Build log and screen while a system builds, package updates by hand or monthly

### Machines

- Sound, video, clipboard, any keyboard layout, touch, on screen keyboard on phones
- One person has control, others can watch or take over
- Offline, 3G, 4G, bad Wi-Fi, satellite or custom network, switchable while running
- Log of every site contacted and every blocked connection
- Phone rotation, back, home, volume, dark mode, text size, language and location
- Time limits, idle limits and a queue when the server is full

### Apps

- Add builds by file, link, GitHub repo or release
- Follow a GitHub, GitLab, Gitea or Forgejo repo to test new releases automatically
- Silent installs with per system settings, or install by hand
- Files, programs, services and registry keys the installer changed, plus uninstall leftovers
- Compare versions, mark results, export a test as a zip
- Webhooks for Discord, Slack, ntfy or JSON

### Sharing

- Watch or control links with no account needed, with password, expiry and QR code
- Share parts of a result, or a build that gives each person a fresh machine

### Automation

- `freshboot` CLI for Linux, macOS and Windows with exit codes and JUnit output
- [GitHub Action](https://github.com/Freshboot/Action) for pull requests
- API with OpenAPI, Prometheus metrics
- MCP server for AI agents

### Server

- One Docker image, no `--privileged`
- Extra hosts join with one pasted command
- Per user limits, API keys with roles and IP rules, tamper evident audit log
- Signed releases with SBOMs and checksums

</details>

<br />

## Specs

- x86-64 Linux with `/dev/kvm`. VMs need nested virtualization, which many cloud servers don't have. See [KVM](https://docs.freshboot.site/install/kvm)
- Docker or Podman
- RAM depends on how many machines are open at once:

| Server RAM | Debian (2 GB) | Windows, Ubuntu, Fedora (4 GB) | Phones |
| ---------- | ------------- | ------------------------------ | ------ |
| 16 GB      | 5             | 3                              | 2      |
| 32 GB      | 12            | 6                              | 5      |

- Disk per system: Debian 5 GB, Ubuntu 9 GB, Android phone 12 GB, Windows 16 GB (45 GB free to build it)
- arm64 runs the web app only, machines need an x86-64 host
- Windows is not activated, licensing it is up to you

<br />

## Comparisons

BrowserStack has thousands of browsers, real phones, iOS and macOS. Freshboot has none of that and its phones are emulated. It's for installing and running apps on full desktops, on your own hardware, without paying per minute or per seat.

<br />

## Support

- [Docs](https://docs.freshboot.site/)
- [Report bugs or request features](https://github.com/Freshboot/Freshboot/issues/new/choose)
- [Security reports](https://github.com/Freshboot/.github/blob/main/SECURITY.md)
- [Contributing](CONTRIBUTING.md)

<br />

## License

Apache License 2.0. See [LICENSE](LICENSE). The Docker image includes other programs like QEMU and ffmpeg, their licenses and source are listed in [THIRD_PARTY.md](THIRD_PARTY.md).
