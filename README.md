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

Freshboot is a web app you host on your own server. It's free and open source. You give it your app, pick the systems, and it boots brand new Windows, Linux and Android machines in your browser. They install your app and open it, and you can click around like on a normal computer. Close them and they're gone, but you keep the screenshots, video and logs.

I made it so you can check if your app works on somebody else's computer without having a pile of VMs sitting around that you have to keep clean.

- Windows and Linux machines are usually on screen in less than a second
- Every machine is new, nothing carries over from the last one
- Machines can't get to your server or home network unless you allow it
- No telemetry, no cloud thing, nothing to pay for

It's only version 0.1.0 so some stuff will be broken. If you find something please [open an issue](https://github.com/Freshboot/Freshboot/issues).

<br />

## Install

You need Linux with KVM and Docker. Easiest way:

```sh
docker run -d --name freshboot --restart unless-stopped --device /dev/kvm -p 8400:8400 -v freshboot-data:/data ghcr.io/freshboot/freshboot:latest
```

Or use Docker Compose:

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

Then go to http://your-server:8400 and make your account right away, because the first person who opens it gets to be the admin. After that it checks your server and builds your first system.

On plain HTTP the screen is just sent as pictures. If you want smooth video you need HTTPS in front of it. The other settings are in [compose.yaml](compose.yaml), and the [install docs](https://docs.freshboot.site/start/install) explain HTTPS, adding servers and updating.

<br />

## Features

- Windows 11, Debian, Ubuntu, Fedora and Android phones and tablets, your server builds them with one click
- Open a bunch of systems at once and watch them side by side
- Installs your app for you (.exe, .msi, .msix, .deb, .rpm, AppImage, Flatpak, snap, .apk and more)
- Tells you if the app opened, crashed or is running with no window, and why
- Keeps recordings, screenshots, logs and a list of what the installer changed
- Send someone a link to a running machine or a result
- GitHub Action, command line tool, API, and AI agents can use it too
- Users and roles, 2FA, SSO and an audit log

<details>
<summary>Show every feature</summary>

### Systems

- Windows 11 Pro, downloaded from Microsoft, or from your own ISO and key, or the 90 day eval
- Debian 13 (Xfce), Ubuntu 26.04 (GNOME) and Fedora 45 (KDE Plasma), built from the official images
- Android 16 and 17 phones and tablets using Google's emulator, with Play services
- You can watch a system build (steps, screen, log), and update its packages by hand or once a month

### Machines

- Sound, video, copy and paste, any keyboard layout, touch, and a keyboard on screen for phones
- One person controls it, others can watch or take over
- Fake a bad network (offline, 3G, 4G, bad Wi-Fi, satellite or your own numbers) while it's running
- See every site the machine talked to and what got blocked and why
- Phones can rotate, go back or home, change volume, dark mode, text size, language and location
- Time limits and idle limits, and if the server is full you wait in line and it tells you why

### Apps

- Add a build by dropping the file, pasting a link, or from a GitHub repo or release
- Follow a repo on GitHub, GitLab, Gitea or Forgejo and new releases get tested on their own
- Installs most installer types silently, you can change how each one installs or just do it yourself
- Shows which files, programs, services and registry keys were added or changed, and what uninstalling leaves behind
- Compare two versions, mark results as working or broken, download a whole test as a zip
- Notifications in the app, or webhooks for Discord, Slack, ntfy or plain JSON

### Sharing

- Links to watch or control a machine, no account needed, with a password, expiry and QR code if you want
- Share just the parts of a result you want, or share a build so people get their own clean machines

### Automation

- `freshboot` command line tool for Linux, macOS and Windows, with exit codes and JUnit output for CI
- [Freshboot Action](https://github.com/Freshboot/Action) to try a pull request on clean machines
- An API (OpenAPI) and Prometheus metrics
- MCP server so AI agents can open a machine and try your build

### Server

- One Docker image, one command, never needs `--privileged`
- Add more servers to run machines by pasting one command on them
- Limits per user, API keys with roles and IP rules, and the audit log notices if someone messed with it
- Releases are signed and come with SBOMs and checksums

</details>

<br />

## Specs

- An x86-64 Linux server with VT-x or AMD-V, so you have `/dev/kvm`. A VM is fine if nested virtualization is on. A lot of cheap cloud servers don't have it, check the [KVM page](https://docs.freshboot.site/install/kvm)
- Docker or Podman
- RAM. Every open machine keeps its own memory, so this is about how many you can have open:

| Server RAM | Debian (2 GB) | Windows, Ubuntu, Fedora (4 GB) | Phones |
| ---------- | ------------- | ------------------------------ | ------ |
| 16 GB      | 5             | 3                              | 2      |
| 32 GB      | 12            | 6                              | 5      |

- Disk space for each system you build. About 5 GB for Debian, 9 GB for Ubuntu, 12 GB for a phone and 16 GB for Windows. To build Windows you need 45 GB free, and it downloads about 9 GB

If you don't have KVM the web app still starts and tells you what's missing. The arm64 image is only the web app, you have to add an x86-64 server to actually run machines.

Windows comes straight from Microsoft and isn't activated. Getting a license for whatever you do with it is on you.

<br />

## Comparisons

If you need thousands of browser versions, real phones, iPhones or Macs, use BrowserStack or something like it, they're way better at that. Freshboot doesn't do iOS or macOS, the phones are emulated, and you have to run the server. The good part is you get a whole computer you can install anything on, it's your hardware so your unreleased builds stay with you, and you don't pay per minute or per user. If you just want remote access to your own computers, that's what [Termix](https://github.com/Termix-SSH/Termix) is for.

<br />

## Support

Put bugs and questions in [GitHub issues](https://github.com/Freshboot/Freshboot/issues), more in [SUPPORT.md](https://github.com/Freshboot/.github/blob/main/SUPPORT.md). If it's a security problem please don't post it publicly, see [SECURITY.md](https://github.com/Freshboot/.github/blob/main/SECURITY.md). Want to help with the code? Read [CONTRIBUTING.md](CONTRIBUTING.md).

<br />

## License

Apache License 2.0, see [LICENSE](LICENSE). The Docker image also ships other programs like QEMU and ffmpeg that have their own licenses, they're all listed in [THIRD_PARTY.md](THIRD_PARTY.md) along with where to get the source.
