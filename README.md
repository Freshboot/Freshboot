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
</p>

<!-- The big picture goes here: .github/readme/app-dark.png and app-light.png, 720 wide, in a picture element -->

</div>

<br />

## Overview

Freshboot is a free and open source web app you host yourself. You give it your app and pick systems. Brand new Windows, Linux and Android machines open in your browser in a moment, install the app and open it. You use them like real computers. When you close them, everything on them is gone, but the screenshots, video and logs stay.

It answers the question "does it work on a computer that is not mine?" without keeping a shelf of virtual machines around.

- A Windows or Linux machine shows its desktop and takes input in under a second
- Nothing from one machine ever shows up in another
- A machine can't reach your server or your private network unless an admin allows it
- No telemetry, no cloud part and no paid tier

This is version 0.1.0. It is young, so expect rough edges and please [report them](https://github.com/Freshboot/Freshboot/issues).

<br />

## Install

You need a Linux server with KVM and Docker. The quickest way is:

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

Then open http://your-server:8400 and make the first account right away. Until there is one, whoever opens the page first becomes the admin. The first run checks your server and builds your first system.

Over plain HTTP the screen is sent as pictures. Put HTTPS in front for smooth video. [compose.yaml](compose.yaml) has the other settings, and the [install docs](https://docs.freshboot.site/start/install) cover HTTPS, more servers and updates.

<br />

## Features

- Windows 11, Debian, Ubuntu, Fedora and Android phones and tablets, built on your server with one click
- Open several systems at once and see them side by side and live
- Install your app for you: .exe, .msi, .msix, .deb, .rpm, AppImage, Flatpak, snap, .apk and more
- Says plainly if the app opened, ran without a window or crashed, and why
- Recordings, screenshots, logs and what the installer changed, kept after the machines are gone
- Share a running machine or a result with a link
- A GitHub Action, a command line tool, an API and a server for AI coding agents
- Users with roles, two step codes, single sign on and an audit log

<details>
<summary>Show every feature</summary>

### Systems

- Windows 11 Pro from Microsoft's own download, from your ISO and key, or from the 90 day evaluation
- Debian 13 with Xfce, Ubuntu 26.04 with GNOME and Fedora 45 with KDE Plasma, built from the official images
- Android 16 and 17 as a phone and as a tablet, with Google's emulator and Play services
- Watch a build with its steps, screen and log, and update the packages of a system by hand or every month

### Machines

- Sound, video, copy and paste, any keyboard layout, touch and an on screen keyboard on phones
- One person controls, others watch and can take over
- Offline, slow 3G or 4G, bad Wi-Fi, satellite or your own numbers, changed while the machine runs
- Every site a machine contacted and every connection it tried, with why it was blocked
- Rotate, back, home and volume on phones, with dark mode, text size, language and location
- Time limits, idle limits and a queue with a reason when there is no room

### Apps and tests

- Add builds by file, link, GitHub repo or release, or web address
- Follow a repo on GitHub, GitLab, Gitea or Forgejo so new releases are tested by themselves
- Silent installs of the common installers, install settings for each app and system, or install it yourself
- Lists of added, changed and removed files, programs, services and registry settings, and what an uninstall leaves behind
- Compare two versions, mark results as works or problem, and download a test as a zip with a report
- Notices in the app and webhooks for Discord, Slack, ntfy or JSON

### Sharing

- Links to watch or control, also for people without an account, with a password, an end date and a QR code
- Share a result with only the parts you pick, or a build so others get their own clean machines

### Automation

- The `freshboot` command line tool for Linux, macOS and Windows, with exit codes and JUnit results for CI
- [Freshboot Action](https://github.com/Freshboot/Action) to try a pull request on clean machines
- An API with an OpenAPI description and Prometheus metrics
- A Model Context Protocol server, so AI agents can open a clean machine and try a build

### Running it

- One image and one command, never `--privileged`
- Add more servers that run machines with one pasted command
- Limits per person, API keys with roles and allowed addresses, and an audit log that shows tampering
- Signed releases with SBOMs and checksums

</details>

<br />

## What you need

- A Linux server on x86-64 with Intel VT-x or AMD-V and `/dev/kvm`. A virtual machine works when it has nested virtualization. Many rented cloud servers don't have it. See [KVM](https://docs.freshboot.site/install/kvm)
- Docker or Podman
- Memory for the machines you want open at once. Each one keeps its own memory free:

| Memory of the server | Debian machines (2 GB) | Windows, Ubuntu or Fedora (4 GB) | Phones |
| -------------------- | ---------------------- | -------------------------------- | ------ |
| 16 GB                | 5                      | 3                                | 2      |
| 32 GB                | 12                     | 6                                | 5      |

- Disk space for the systems you build: about 5 GB for Debian, 9 GB for Ubuntu, 12 GB for a phone and 16 GB for Windows. Building Windows needs 45 GB free and downloads about 9 GB

Without KVM the web app still starts and says what is missing. The image for arm64 has the web app only, and machines then run on added x86-64 servers.

Windows is downloaded from Microsoft and is not activated. Having a license for what you do with it is up to you.

<br />

## How it compares

BrowserStack and services like it are better when you need thousands of browser versions or real phones, and they also have iPhones and Macs. Freshboot has no iOS or macOS, its phones are emulated, and you run the server yourself. What you get for that is whole computers where you can install anything, on your own hardware, where your unreleased builds never leave your server, with no price per minute or per seat. If you want a remote desktop to your own computers, use [Termix](https://github.com/Termix-SSH/Termix) instead.

<br />

## Support

Questions and bugs go to [GitHub issues](https://github.com/Freshboot/Freshboot/issues), see [SUPPORT.md](https://github.com/Freshboot/.github/blob/main/SUPPORT.md). Report security problems privately, see [SECURITY.md](https://github.com/Freshboot/.github/blob/main/SECURITY.md). To help with the code, read [CONTRIBUTING.md](CONTRIBUTING.md).

<br />

## License

Freshboot is under the Apache License 2.0, see [LICENSE](LICENSE). The Docker image also has programs with other licenses, like QEMU and ffmpeg. [THIRD_PARTY.md](THIRD_PARTY.md) lists them and where their source is.
