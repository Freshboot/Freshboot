# Architecture

How Freshboot is built and the rules its parts agree on. When code and this file disagree, one of them is a bug. Change both in the same commit.

Freshboot is in early development. The server and the host program work for Linux, Windows and Android machines, all systems are built from nothing, and apps are installed, opened and uninstalled on each of them.

## The parts

| Part             | Code                      | What it does                                                               |
| ---------------- | ------------------------- | -------------------------------------------------------------------------- |
| Web UI           | `src/ui`                  | React. Only talks to the API and to screen sockets                         |
| Server           | `src/backend`             | Accounts, tests, apps, results, the API. Decides which host runs what      |
| Host             | `go/cmd/freshboot-host`   | Builds systems and runs machines on one computer                           |
| Helper           | `go/cmd/freshboot-helper` | The small program inside Windows and Linux machines                        |
| Start            | `go/cmd/freshboot-start`  | The first program in the container. Starts the server and the host         |
| Command line     | `go/cmd/freshboot`        | Uses the API from a terminal or a CI job                                   |
| Shared contracts | `src/types`, `protocol/`  | Shapes of the API and the host protocol, and example files both sides test |

A system is something you can open, like Windows 11. A machine is one running clean copy of a system. A host is a server that runs machines. A test is a group of machines opened together.

The host dials the server. The server never dials a host, so a host works behind any router. The host in the main container uses the same protocol as every other one.

```text
browser  -- /api/v1, /ws/v1 -->  server  <-- /host/v1 --  freshboot-host  -- serial port --  helper in a machine
```

### Server folders

`src/backend/<area>/` holds one topic: `auth`, `sso`, `users`, `hosts`, `machines` (with the tests they belong to), `files`, `apps`, `results`, `share`, `settings`, `audit`, `metrics`, `server-info`, `http`, `db` and `events`. A folder appears with its first code.

- Routes are in `<area>/routes/` and stay thin: read the input, call the area, return the answer.
- `services.ts` makes one object of each area at the start. Routes get it as an argument. There are no global objects.
- Tests are in `src/backend/tests/<area>/`, never beside the source.
- Node runs the TypeScript directly in development, so imports have their `.ts` ending and enums and other syntax with code behind it are off. `npm run build` compiles it for the image.

### Go packages

`go/internal/` has one package per job. `cmd/freshboot-host` puts them together.

| Package     | Job                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------- |
| `protocol`  | The messages in this file as Go types                                                     |
| `host`      | The connection to the server, and the life of every machine: room, states, limits, files  |
| `desktop`   | A Windows or Linux machine, made of `vm`, `netwall`, `screen` and `helper`                |
| `computer`  | Measures this server and checks if it can run machines                                    |
| `vm`        | Runs QEMU, saves a running system and opens copies of it                                  |
| `android`   | Runs phones and tablets with Google's emulator                                            |
| `netwall`   | The network of every machine and its rules                                                |
| `screen`    | Picture, sound and input, for viewers and recordings                                      |
| `helper`    | Talks to the helper inside a machine                                                      |
| `guest`     | The helper itself: what runs inside a machine                                             |
| `systems`   | The list of systems, how to build them and where they are kept                            |
| `inventory` | The format of the list of everything in a system                                          |
| `changes`   | Compares two of these lists, and knows what a system does by itself                       |
| `iso`       | Writes the small CD a system is set up with, and reads the CDs of Windows and its drivers |
| `fake`      | Made up systems and machines for development and CI. The only place that makes up things  |

The interfaces between them:

- `host.Backend` answers each request of the protocol. `host.Host` is the only one outside of tests. `host.Link` keeps the connection and calls it.
- `host.Runner` opens copies for one or more families. `desktop` and `fake` are runners, so the fake host uses the same rules for states and room as the real one.
- `host.Machine` is one running copy. QEMU with the helper and the Android emulator both fit it, so the rest can't tell them apart. It does what it is told and says what it saw. Which state that is gets decided in `host`.
- `vm.Engine` builds, saves and opens. A `vm.VM` is one running QEMU and has the connections for `netwall`, `screen` and `helper`. `Config.Settle` says when a system that just started is ready to be saved.
- `netwall.Wall` takes over the network of a machine. Nothing gets through before that. Rules are checked on the real address when dialing, never only on a name.
- `screen.Source` is one kind of screen. `screen.Session` is the one pipeline behind it for all viewers and the recording.
- `helper.Client` talks over a serial port, never the network. When a system can't answer a question, it returns `ErrCantTell`.
- `systems.Builder` builds systems. A failed build never replaces a system that works. `systems.Factory` is the one that does the work, with a `systems.Maker` for each family.

## How a system is built

A system is a folder in `go/internal/systems/catalog/<id>`, and it is part of the host program. A new version of a system is a new folder. `system.json` has its name, sizes, downloads, checks, account, license note and the end of its support, see `systems.Definition`. The other files are for the `Maker` of its family. What systems have in common is in folders without a `system.json`, which `shared` names.

A build runs these steps:

| Step       | What                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------- |
| `space`    | Is there room on the disk                                                                               |
| `download` | Gets the files of the publisher, or takes them from `/data/downloads`, and checks them                  |
| `install`  | Linux boots its cloud image, Windows runs its setup. A small CD has the answers and installs our helper |
| `setup`    | `setup` changes the system through the helper. Then it restarts and `finish` runs in the new desktop    |
| `check`    | Runs the checks of the definition, again for a minute if one fails, then turns the system off           |
| `compact`  | Makes the disk small. After this step a build survives a restart of the host                            |
| `save`     | `Prepare`: boots it again, waits until it is quiet and saves it while it runs                           |
| `test`     | Opens a copy, looks for an empty screen or open windows, runs the checks again and makes the clean list |
| `learn`    | Leaves a copy alone for 15 minutes and notes what changes in it by itself                               |

The first two are the same for every system, the others come from the `Maker`. The table has the ones of `desktop`, which is for Linux and Windows. Its scripts end in `.sh` for Linux and `.ps1` for Windows. The ones of `android` are in [Phones and tablets](#phones-and-tablets).

- The new system goes into a folder of its own, `<id>/<time>/`. The last thing a build does is to write its name into `<id>/system.json`. So one that fails, is cancelled or crashes never touches the system that works. Machines keep the old folder until the last one that uses it is closed.
- A download has to have a checksum that the publisher signed, with the key in the folder of the system. Debian does not sign the checksums of its cloud images. There only the encrypted connection to debian.org vouches for them.
- A line like `::progress 40 Installing the desktop` from a script is what people see. Everything else goes to `build.log`, which `systems.log` gives in parts. While a machine is being set up, people can watch its screen with a stream of the kind `build`.
- `::version` and `::expires` say what was installed and until when it works. `build.json` in the folder of the build keeps both, and where the files came from.
- An update (`refresh`) starts with a copy of the disk that is there and runs `update` instead of `setup`. The setting `systems.monthlyUpdates` does that for systems older than 30 days. It is off at first. Android is left out: Google's images are pinned, so only a newer Freshboot changes them.
- The progress of a build has a `plan` with what each step does, and `screen` says there is something to watch. The server passes that screen to admins on `/ws/v1/hosts/:id/systems/:system/screen`. It is only to watch, no input reaches the machine.
- A license a system needs is accepted once. The server keeps who did and when (`accepted_licenses`) and sends it with every later build. A build that did not start keeps nothing.
- `resultGb` in `system.json` is about what the built system takes, as measured, so people know before they build.
- A build that the host program took down goes on by itself, at most 3 times. One that still waited for room waits again.

The account of Linux systems is `user` with the password `freshboot`. It is signed in by itself. Its keyring has no password, or the first app that keeps a secret would ask for one.

Fedora is the KDE Plasma edition, made from the cloud image with the package group of that edition. For a new version, compare its packages with the edition's own disk: a few apps of the group are not on that disk. SELinux stays enforcing. Its keyring is KWallet, which can only make a new wallet with a window, so `wallet.py` does what the sign in module of KWallet does (`ksecretd --pam-login`) with an empty password. KWallet opens such a wallet without asking, on first use. The check that stores a secret fails when a new KDE does this differently.

### Windows

Freshboot never comes with Windows. A host gets it from the first of these that works, and says which one it was and why the one before did not:

1. An ISO that an admin gave, as an upload or as a file in `/data/iso`, with an own product key if there is one.
2. The normal ISO from the download page of Microsoft, the way a browser gets it. Microsoft says its SHA-256 on the page. Pro is installed with the public key that Microsoft has for setups. It does not activate anything.
3. The evaluation of Windows 11 Enterprise. It has no published hash, so its size and the encrypted connection vouch for it. It works for 90 days. The server builds it again when 14 days are left, and shows the date until then.

When an admin chose one of them, only that one is tried. Every address, also each one it is sent on to, has to be HTTPS on a host of Microsoft.

- The edition, language and build are read from `install.wim` in the ISO. Without an own key the setup installs Pro, or Enterprise if that is the only one.
- Windows is not activated, and nothing here tries to. The person who runs Freshboot has to have the license. The key they give is only in the answers for the setup, and `setup.ps1` deletes those.
- The checks for a TPM and Secure Boot are skipped with the values that Microsoft has for labs. The drivers are the signed ones of the virtio-win project.
- `seed/freshboot/specialize.cmd` runs before the first account is made, for what has to be there before somebody signs in. Everything else is in `setup.ps1`.
- Edge, the Store, Defender and SmartScreen work like on every new computer. Automatic updates, tasks on a schedule, SysMain, sleep, the lock screen and windows with tips are off, because every copy starts at the same moment of the same day and would do all of it at once. The same goes for tasks that wait some minutes after somebody signs in or come back every few hours: the clock of a copy jumps from the time of the save to now, so they are all late. Windows turns its update service on again about a week after the save, so its list of apps that a new computer gets later, like Outlook and Teams, is empty. `TestSystem` moves the clock 5 and 40 days and looks if a copy stays calm. The build updates Edge once. To look for updates in the settings of a machine, first run `sc config UsoSvc start= demand` as an administrator. Smart App Control is off too, since a new Windows tries it for some weeks and then decides alone if it stays.
- Windows has no network while it is installed. Else it loads updates in the middle of its first start, and installs them when it turns off.
- Windows starts some services two minutes after the others, so it is only saved when it runs for three. Meanwhile the Start menu and the menu of the desktop are opened once, since the first time takes long: the desktop menu took 22 seconds in a copy on the test server, and 5 after this.
- The display driver is added after the setup, whose screen stays black with it.
- After updates the build deletes what they replaced, which takes some minutes. Else a system grows by gigabytes with each month. The event logs are emptied too, so what they have in a copy comes from the app or from Windows there.
- Administrators get their rights without a question. To test the question itself, move the slider in "Change User Account Control settings" up, or set `ConsentPromptBehaviorAdmin` to 5 in `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System`. Both work at once.

How long it takes, on a virtual server with 8 cores of a Ryzen 5 3600. "Before" is with the clock of the server that virtual servers use on their own, and without the list of [first pages](#how-a-machine-opens):

| What                                                | Before       | Now                                |
| --------------------------------------------------- | ------------ | ---------------------------------- |
| Building it, without the download                   |              | 30 minutes                         |
| Opening a copy, 30 in a row                         | 2.6 to 3.6 s | half 0.4 s, 95 of 100 within 0.5 s |
| The menu of the desktop, right after that           | 10 s         | 0.3 to 0.4 s                       |
| Getting a file of 369 MB into the machine           | 35 s         | 10 to 11 s                         |
| Installing it (Joplin, an Electron app with 694 MB) | 42 s         | 27 s                               |

The installer itself unpacks with one processor, so nothing outside of it makes it faster. What Defender adds by looking at every file is small, and it stays on because every new computer has it. Files go in slower than the disk could take them, because the Windows driver of the serial port gives out 4 KB at a time and each read is slow. Bigger pieces in QEMU or in the helper did not help.

### The clean list

`clean-2.gz` in the folder of a system has everything a new machine has: files, packages or programs, services, what starts by itself, accounts and settings. It is made in the test copy, so it has what every copy has. `Link.Inventory` makes the same list of any machine, and both are in the same order, so they can be compared side by side. The format is in the package `inventory`. A file has its size and time, and a hash only when it is smaller than 64 kB and in a folder where people and programs keep settings. On Windows the files in a folder that was made after the save have none, since nothing in it can be in the clean list. The store of Windows with its own parts, `WinSxS`, is left out.

The number in the name goes up when the format changes. A system with an older one works, but can't say what an app changed until it is built again or `freshboot-host systems learn` ran.

`noise.txt` beside it has the names of what changes in a machine that nobody uses, one on a line. The step `learn` starts and saves the system once more, since a host does that too for another size, processor or version of the helper. Then it compares a copy with the clean list after 1, 5 and 15 minutes. A `#` stands for a number and a `@` for the name of the computer.

## How a machine opens

`vm` starts QEMU with KVM. Starting Windows takes a minute, so a system is started once and saved while it runs. Every machine after that is a copy of the saved one.

1. `Create` makes the disk of a new system and `Build` boots it, to install it. This is slow.
2. `Prepare` boots the installed system on a new layer, waits until it is ready, stops it and writes its memory and devices to files. Then it reads them, so the kernel has them in memory. The host does this for each system at the start.
3. `Open` starts a new QEMU process with the saved state. That takes about 100 ms.

`host` does the rest at the same time where it can. The rules of the network are there before the copy runs. As soon as it runs, viewers and the recording see its screen, and the helper gives it its identity. The page connects to the screen while the machine still starts, so the first picture doesn't wait for the identity. Phones are the exception, since they are only on when they are ready. Then the machine is `ready`, and the first `ready` has the milliseconds from the start until each part was done: `copy`, `screen` and `identity`. A `queued` machine starts to count when it leaves the line.

Before a system is saved it gets an identity once as a rehearsal. What it reads and starts for that is then in the memory of every copy, which saves about a quarter of the time. Windows also gets a clock that is 6 days ahead for a while. More than its scheduled tasks waits for a time, and a copy of a save from 10 minutes before was busy for 20 seconds, so the first app took 40 seconds instead of 10. Now all of it runs once before the save, and then the logs are emptied. After 7 days its search for updates turns itself on, so the clock goes no further. The helper also lists everything in Windows once and keeps that in its memory, for the lists of changes in every copy. A copy of an older save still works for about 30 seconds of processor time after it opened. So the host looks once an hour for a Windows that was saved more than 6 days ago, and saves it again when nothing is open. The old save is used until the new one is complete, and when somebody opens a machine meanwhile, the host stops and tries again later.

The memory of a copy is a private map of the saved file. All copies share its pages in the memory of the host, and the kernel makes an own page for a copy when it writes to one. The disk is a new layer over the saved one, over the installed one. QEMU gets the saved files already open and only for reading, so no copy can change them or see another one.

The first write to such a page is slow, because the kernel stops all processors of the machine to change the map. The first read of one costs less, but there are many more. The first second has thousands of both, on nearly the same pages in every copy. So after a save one copy is opened and tried out: it gets a name and the time like a real one, somebody watches it, drags the mouse over the desktop, opens a menu and reads the logs. Then we look at what it touched (`touched.go`):

- `busy` has the parts of 2 MB in which it used the most pages, at most half of the memory. A page that it wrote to counts 8 times. Every later copy gets these as its own memory in huge pages. Our QEMU copies them with up to 8 threads while it makes the devices, see [Our QEMU](#our-qemu).
- `busy` also marks the parts that only have zeros. A copy gets new memory in huge pages there, which costs nothing before it is used. They are a quarter to a half of the memory, and what a machine takes when it starts more programs or installs an app. On a server that is a virtual machine itself, the first install is 2 to 4 times faster with this, see [How long it takes](#how-long-it-takes).
- `touched` has the other pages it wrote to. The host gives the copy its own of them before it runs, which takes about 5 ms for each 1000 on a real server, and up to 20 on a nested one.

When this does not work, machines only open slower, and the host says so in its log.

A huge page only helps when the memory of the machine and of QEMU both start on one, so QEMU gets `align=2M`. And Linux only gives one at once while it has some free. When it first has to move other memory out of the way, the copy took 1.5 seconds longer. So the host looks every 15 seconds if there are enough for one copy of each system, at most an eighth of the memory, and lets Linux make them while nothing opens (`huge.go`). When there are too few anyway, QEMU goes on with small pages after about 20 ms.

When the server is a virtual machine itself, each new page also costs work in the server around it. On most that is little, like on the runners of GitHub. On one with a Ryzen 5 3600 and Linux 7.0 around it, about every second copy got new memory 15 times slower for as long as it was open, while opening and computing stayed fast. The time goes into the page tables of the outer server, so we can't change it. But a huge page needs one step where small ones need 512, so most of it is gone since copies get their empty memory in huge pages. The test with real machines prints how long 16 MB take.

The clock of the server matters for Windows. Only when the kernel of the server uses `tsc`, KVM gives a machine a clock that it can read by itself. A virtual server often uses `kvm-clock`, and then each look at the time stops the machine. Windows does that 40,000 times in a second when it is busy, which was half of everything that stopped it. The host warns about it. `echo tsc > /sys/devices/system/clocksource/clocksource0/current_clocksource` changes it until the next restart of the server.

Reading the programs of a system into memory before the save was tried and makes no difference.

The copies are equal, also in their network address. `vmgenid` tells the system to make new random numbers, and the helper sets the clock and the name.

### How long it takes

Measured through Chromium on the same server on December 28, 2026, with `scripts/bench`. The server is a virtual machine inside another one: 8 cores of a Ryzen 5 3600 and 20 GB of memory. A real server is faster. Every number is in milliseconds from the click on Open, half of the opens and then 95 of 100, from 30 opens in a row. Cold is when none of the saved files are in the memory of the server, like for a system that nobody opened for long.

| System                   | First picture | Answers the mouse | Cold, picture | Cold, answers | Wipe        | Close    |
| ------------------------ | ------------- | ----------------- | ------------- | ------------- | ----------- | -------- |
| Windows 11               | 420, 447      | 663, 714          | 1720, 1866    | 1979, 2162    | 522, 553    | 133, 147 |
| Debian 13                | 252, 313      | 480, 547          | 531, 571      | 747, 797      | 277, 310    | 96, 140  |
| Ubuntu 26.04             | 384, 411      | 613, 663          | 938, 982      | 1180, 1231    | 413, 443    | 123, 136 |
| Fedora 45                | 438, 464      | 563, 597          | 1366, 1430    | 1496, 1563    | 477, 499    | 124, 136 |
| Android 17, with a spare | 197, 295      | 619, 1046         |               |               | 564, 1870   | 388, 527 |
| Android 17, without      | 4313, 8098    | 6595, 10413       | 6525, 8033    | 9030, 10612   | 5002, 18021 |          |

- "Answers the mouse" is when the page shows the frame of a selection on the desktop or a lit button, and on a phone the list of apps after a swipe. The mouse only moves once the picture is there, so about 0.2 seconds of it are the drag itself. The menu of the desktop right after that takes 0.06 to 0.4 seconds more.
- Nothing else ran on the server for this table. While other programs used one to two of its cores, Windows answered after 746 to 796, and 95 of 100 after 946 to 1013.
- The phone without a spare has 10 opens. A wipe takes the spare too, so it is slow when the next one is not ready yet.
- One Windows, Debian, Ubuntu and Fedora in one test have all four pictures after 1083, 1264 and cold after 4998, 5332. Four of Debian 13 after 682, 1265 and cold after 788, 832. That is 10 tests each.
- In a page that is larger than 1568 by 920 a machine first changes its size. In 1920 by 1080, Windows shows the new size after 564 and answers after 670, half of 10 opens.
- On a runner of GitHub (4 cores of an AMD EPYC 7763), the small Debian of our tests shows its picture after 198, 266. CI fails when 95 of 100 take more than 2000.

From the request to open a test with an app until its file is in the machine, it is installed, and its window is open, in seconds, half of 5 opens and then the slowest. "Before" is without the empty parts in `busy`:

| App                                | File     | Installed  | Open       | Open, before |
| ---------------------------------- | -------- | ---------- | ---------- | ------------ |
| Notepad++ on Windows 11            | 0.9, 2.0 | 14.4, 17.7 | 15.9, 19.4 | 26.4, 31.9   |
| VSCodium on Windows 11             | 4.3, 4.4 | 32.9, 45.9 | 36.2, 49.0 | 59.6, 70.6   |
| VSCodium on Debian 13              | 0.9, 1.1 | 11.3, 13.9 | 12.4, 14.8 | 40.9, 55.0   |
| VSCodium on Ubuntu 26.04           | 1.2, 1.7 | 10.4, 10.8 | 11.9, 12.4 | 46.6, 54.0   |
| VSCodium on Fedora 45              | 1.1, 1.7 | 17.0, 18.0 | 18.1, 19.0 | 47.7, 67.6   |
| VLC on Android 17, without a spare | 6.6, 8.8 | 14.1, 18.2 | 17.0, 21.8 |              |

Apps that come with a system, from the request to open one until its window is there, in a new machine that is a second old. Again in seconds, half of 5 machines and then the slowest:

| System       | Browser           | Files or Notepad |
| ------------ | ----------------- | ---------------- |
| Windows 11   | Edge, 12.7, 21.3  | 2.6, 4.1         |
| Debian 13    | Firefox, 2.0, 2.1 | 0.2, 0.3         |
| Ubuntu 26.04 | Firefox, 5.3, 7.4 | 2.4, 3.0         |
| Fedora 45    | Firefox, 2.1, 6.2 | 1.5, 1.6         |

What it takes, with nothing open or one machine on the page that nobody touches. Memory is what a program has for itself, in MB, and 100% is one core:

|                      | Processor | Memory                   |
| -------------------- | --------- | ------------------------ |
| Server, nothing open | 0.0%      | 69                       |
| Host, nothing open   | 0.1%      | 12                       |
| Windows 11           | 11%       | 2114                     |
| Debian 13            | 0.4%      | 783                      |
| Ubuntu 26.04         | 0.6%      | 1611                     |
| Fedora 45            | 1.5%      | 2107                     |
| Android 17           | 33%       | 4122                     |
| Recording a machine  | 0.4%      | 43                       |
| Those four desktops  | 17%       | 6546, and 161 for ffmpeg |

The first load of the page is 412 KB and shows after 0.26 seconds. The icons of your apps come on top once.

How many machines fit follows from [Room](#room), so it counts their whole memory and not what they take at first. Here Linux and other programs use 1.2 GB:

| Memory of the server | With 2 GB, like Debian 13 | With 4 GB, like the others | Phones |
| -------------------- | ------------------------- | -------------------------- | ------ |
| 16 GB                | 5                         | 3                          | 2      |
| 32 GB                | 12                        | 6                          | 5      |

This was tried with 18 GB: 7 of Debian 13 opened and the others waited in line with the reason. Then a program in each one filled its memory, up to 1.9 GB for each machine. All went on, 4.9 GB were still free, and after they closed all of it was back.

Over 3.2 hours, two at a time, 1427 machines of all five systems were opened, used and closed, some with an app and some closed again while they still opened. None failed. After each 9 minutes everything was closed and counted: programs, open files, folders and the disk of the systems never changed, and the host had 16 to 19 threads. The host stayed between 35 and 96 MB. The server was between 70 and 135 MB, but most of that waits to be collected. What it keeps was 36 MB after 1028 machines and still 36 MB after 1427. Each test keeps about 1.1 MB of results, mostly its recording, and 7 KB in the database.

### What a saved state fits

A state only works with the same QEMU, processor and virtual hardware. `saved.json` has a hash of each, and `Fits` compares them with this host. When one is different, `Prepare` and `Open` save the system again from its installed disk. Nothing is installed again. The installed disk can move to another host, a saved state can't.

The virtual hardware of a system is its profile in `profile.go`. An installed system keeps its profile, so one that was released does not change.

The hash of our helper is in there too, so an update of Freshboot also puts the new helper into each system.

### Room

Every machine gets a claim on its whole memory plus 256 MB for QEMU and its screen or 768 MB for the Android emulator, and on 4 GB of disk, before it starts. A build has a claim too, on what it may need of the disk. What counts is what is free now, less what others claimed but don't use yet, less a reserve for the server itself: a sixteenth of the memory, between 512 MB and 2 GB, and 5 GB of disk. Free memory is the smaller one of `MemAvailable` and what the cgroup of the container allows.

- What does not fit waits in one line in the order it came, as `queued` with its place and the reason `no_memory`, `no_disk` or `preparing`. Nobody overtakes, and it starts by itself. What can never fit on this server is refused at once.
- Spares are open machines that nobody has used. They are for systems that start slowly, so only for Android unless `FRESHBOOT_SPARES` says more. A spare is offline until it is used, is used once, and is closed when somebody needs its room. The next one waits until no machine opened for 10 seconds, since it takes a lot of the processor. Saving a system goes first, and closes spares when it needs their room.
- When the server still runs low, for example because of another program, the host says so in `host.health`, closes the spares and starts nothing new. A machine somebody uses is never closed for this. When the disk is full, machines pause and go on when there is space.

### The end of a machine

A machine closes when it is asked to, was idle for too long, reached its time limit, turned itself off or crashed. `machine.closing_soon` comes before a limit closes it.

Without a server, machines go on for 10 minutes, or `FRESHBOOT_SERVER_LOST_AFTER`. After a new connection the server gets the full list with every state it missed. On SIGTERM the host closes its machines, saves their recordings and tells the server. After a crash the kernel ends every process of a machine. The next start deletes their folders and keeps what was recorded.

When the server loses its power, files can have their size but not their content. So a saved system, a step of a build and a file from a person are on the disk (`process.ToDisk`) before anything says that they are complete, and the cache of files starts empty after each start of Linux. The database can lose about the last half minute, so a test that was opened right before is gone. Older ones say that their host came back without the machine.

### Walls around QEMU

- Each process has its own user without any rights, from the ids 60600 to 61099, and a folder only that user can enter. The host program needs root for this.
- The seccomp sandbox of QEMU is on. It can't start programs or get more rights, and it has limits for files, threads and sizes.
- Its monitor, network, helper port and screen are socket pairs that only the host program has the other end of. There are no ports and no socket files.
- A filter in the kernel takes away every way to open a socket, wait at a port or look into another program (`process/shut.go`). QEMU never needs one of its own. So a program that breaks out of a machine still can't reach the server, the host or a private address. The host program starts itself as `freshboot-shut`, which sets the limits and the filter and then becomes QEMU.
- It gets no environment and no open files but its own.
- A crash dump never has the memory of the machine in it, and where Linux allows it there is no dump at all.
- The kernel ends it when the host program dies. What is left after a crash is ended and deleted at the next start. When a machine closes, every program its user still has is ended too, before another machine gets that user.
- It has no network namespace of its own, since a container without `--privileged` may not make one. The filter above does the same job.

### Our QEMU

`docker/qemu` builds QEMU with only the devices a machine has, without the emulator, VNC and SPICE. The image is `ghcr.io/freshboot/qemu`. Its tag is the version and a hash of the folder, so CI only builds it when something changes. `busy.patch` is our only change to its code: the option `busy` of `memory-backend-file` is a file with the numbers of the parts of 2 MB to copy, or to make new and empty, before the machine runs. `scripts/test-machines.sh` tests the engine in it with real machines.

`/data/systems/<id>` has `system.json`, which names the build that is used, the `build.log` of the last build and `screen.png` with what its test copy showed. The folder of a build has:

| File                            | What                                                       |
| ------------------------------- | ---------------------------------------------------------- |
| `clean-2.gz`, `noise.txt`       | The clean list, and what changes by itself                 |
| `image.json`                    | The id, profile and disk size                              |
| `disk.qcow2`, `vars.fd`         | The installed disk and the settings of the firmware        |
| `saved/<cpus>x<MB>/`            | A saved state, for machines of this size                   |
| `saved/…/saved.json`            | What the state fits. Written last, so half a state is none |
| `saved/…/memory`, `devices`     | The memory, with holes where it is empty, and the devices  |
| `saved/…/busy`, `touched`       | What a new copy uses first, see above                      |
| `saved/…/disk.qcow2`, `vars.fd` | What changed on the disk since the installation            |
| `saved/…/empty.qcow2`           | The empty layer each machine gets a copy of                |

## Phones and tablets

`go/internal/android` runs Android with Google's emulator. It is a QEMU too, but an old and much changed one, so it shares nothing with `vm` but how its process is started (`process`).

### Where it comes from

Nobody but Google may hand out the emulator and Android, so neither is in our image. The host downloads both from Google after an admin accepted the license of the Android SDK, and compares them with the hashes in `system.json`. The images are the ones Google calls `google_apis`: they have Google Play services but no Play Store. The ones with the store are locked, so nothing can prepare them, and nobody could be root in them.

A build has these steps after `download`:

| Step      | What                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------ |
| `install` | Unpacks both. The phone and the tablet of one Android share their files on the disk and in memory      |
| `setup`   | Starts Android for the first time without a network, runs `setup.sh` as root, which also compiles apps |
| `check`   | Runs the checks and turns the phone off. After this step a build survives a restart of the host        |
| `save`    | Starts it again, waits for a quiet home screen with all its icons, and saves it while it runs          |
| `test`    | Opens a copy, looks for the home screen, runs the checks again and makes the clean list                |

### How a phone opens

It is the same idea as with other machines: a phone is started once and saved, and every copy goes on from there. Each copy has a folder of its own with links to the big saved files, a small new layer on top of each disk, and the state of the processors and devices, which the emulator wants to write to. The saved files belong to root, so no copy can change or delete them.

After a start Android works for a minute or more with every processor it has. A phone that is saved in the middle of that goes on with it in every copy, which then needs 10 seconds instead of 3. So the host waits until the phone uses less than one processor, at most 8 minutes.

The emulator wants the memory of a phone that will be saved in a file. The fence gives it one that is only in memory, and the host writes it to the disk at the end. With a file on the disk, Linux writes the memory again and again while the phone runs, and it took more than 10 minutes until the phone was quiet.

The emulator maps the saved memory, but it copies all of it before Android runs (`-mem-prealloc`). This takes a second or two. Without it, Linux stops the phone at each page that Android changes. On a server that is a virtual machine itself, that made apps open 3 to 5 times slower, and some phones didn't answer for minutes.

So the start itself takes some seconds. For that the host keeps one phone ready for each Android system when there is room, see [Room](#room).

This is how long 20 opens in a row take until `ready`, on a virtual server with 8 cores of a Ryzen 5 3600:

| System           | Half of them | 95 of 100 | The slowest |
| ---------------- | ------------ | --------- | ----------- |
| Android 16       | 3.4 s        | 4.1 s     | 4.1 s       |
| Android 17       | 3.7 s        | 4.4 s     | 4.9 s       |
| 16, with a spare | 0.5 s        | 0.8 s     | 0.9 s       |
| 17, with a spare | 0.4 s        | 0.6 s     | 1.1 s       |

When other machines use most of the processor, a phone without a spare needs up to 6 seconds, and now and then one with a spare needs 1.5.

A copy then gets the time, its own `ANDROID_ID`, the time zone and its name. The time comes as if the mobile network sent it (`cmd time_detector suggest_telephony_time`), because Android goes back to the last time that network told it, and that one is from the save. A spare has the first two before anybody uses it. It also opened the list of apps and went back home. The emulator gets each drawing ready when it is first on the screen, so without this the first swipe is only answered after a second. A phone is `ready` when `sys.boot_completed` is there and a picture was drawn.

### Walls around the emulator

The emulator is a big program that expects to be on somebody's own computer, so it has two walls:

- The Wi-Fi of the phone is a socket pair to `netwall`, which carries the same frames as with QEMU. It has the same address, rules, log and slow connections as every other machine. The network the emulator would make by itself (`10.0.2.x`) is on the SIM card, and that socket leads nowhere.
- The process has a filter in the kernel (`fence.go`) that takes away connecting. Even an app that breaks out of the phone can't reach the server, the host or a private address. The emulator can only wait for connections, which the host makes.

The kernel asks the host about two calls, and the host does them instead of the emulator:

- `connect`: parts of the emulator talk to each other over ports, like the modem and the phone. When the user of this phone is the only one that waits at the port, the host connects to it on the loopback, `127.0.0.1` or `::1`, and hands the connection over. The address the emulator asked for is never used. Everything else is refused.
- `openat` of the saved memory: the emulator opens it for writing but never writes, so it gets a file that is only for reading.

This needs Linux 5.9 and a `kernel.yama.ptrace_scope` of 1 at most, since the host reads the address and the file name from the emulator. `freshboot-host check` tries it, and without it there are no phones on that host.

Like QEMU, each emulator has its own user, from the ids 61100 to 61183, a folder only that user can enter, limits, and no rights. It opens `/dev/kvm` itself, so its user gets the group of that device. It listens on three ports from 28000 on, only on the loopback of the host: gRPC needs a token that is made for each phone, and adb a key that only our host has. There is no adb server and no adb program, `adb.go` speaks to the phone itself.

### What the host does in a phone

- Picture, sound, touch, keys and clipboard go over gRPC. The emulator draws into a file in `/dev/shm`, or in the folder of the phone when that is full, which the host reads. The host compares pictures, so only what changed goes on.
- Typed text goes in key by key with a short pause, because the emulator only holds 16 key changes and drops the rest. Long text and characters without a key are pasted.
- Files, commands, apps and logs go over adb. The shell of a user is the one a developer knows from `adb shell`, the one of an admin is root.
- `.apk` files are installed as they are. `.apks`, `.xapk` and `.apkm` files are unpacked inside the phone, never on the host, and only the parts that fit the phone are installed. `.aab` files are only for app stores, and the answer says what to make instead.
- An app with a "does not respond" window is closed before a phone is saved, or every copy would open with that window. Two programs of Android that only write logs for the emulator are stopped, since they use a part of a processor all the time.
- Android 17 has 4 GB of memory, since the emulator gives it that much whatever we ask for. Android 16 has 2.5 GB.
- Bluetooth and UWB are off. For them the emulator would start more programs and look for servers on the computer it runs on. An app sees Bluetooth that is turned off, and turning it on does not work.

## Installing and opening apps

`go/internal/apps` does it for Windows and Linux, through the helper. `go/internal/android` does it for phones. The server looked into the file before and sends its kind and the tool that made the installer.

There are three ways, chosen for a test and remembered for the app and system:

- `quiet`: Freshboot installs it without questions, then it is opened.
- `manual`: the file goes on the desktop and is opened like with a double click, so people see what their users see. On Windows it has the mark of a download, so SmartScreen asks too. Nothing is opened after that.
- `copy`: the file goes on the desktop, and that is all.

The file is on its way while the machine still starts: `machine.open` has it as `file`. It is copied before anything is installed.

### Installing

| File                              | What runs                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------ |
| NSIS                              | `/S`                                                                                                   |
| Inno                              | `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-` with a log                                             |
| MSI                               | `msiexec /i … /qn /norestart` with a full log                                                          |
| WiX bundle                        | `/quiet /norestart` with a log                                                                         |
| Squirrel                          | `--silent`                                                                                             |
| MSIX, APPX                        | `Add-AppxPackage`                                                                                      |
| `.zip`, `.tar.*`                  | Unpacked beside the file. The program that fits the name best is the app                               |
| Other `.exe`                      | With setup or install in its name it is opened for the person. Otherwise it is the app and only opened |
| `.deb`, `.rpm`                    | `apt-get install` and `dnf install`                                                                    |
| `.flatpak`, `.snap`               | `flatpak install` and `snap install --dangerous`                                                       |
| AppImage and other Linux programs | Allowed to run, then opened                                                                            |

Installers run as the person, and as an administrator when Windows asks for one. The options of a person go behind ours.

Nothing is fixed quietly. When users would have to install another package, a runtime or FUSE first, the answer is a failure that names it.

An installer that shows a window and does nothing for 15 seconds waits for a click. The progress says so with the title of the window. After 2 more minutes the install fails with `installer_waiting`, and its window stays open for the person.

### What to open

The list of what is installed is taken before and after: the start menu, installed packages and services on Windows, `.desktop` files on Linux. What is new are the apps. The one that fits the name of the app best comes first, uninstallers and readmes are left out. The setting "What to open" is the name of one of them or a path.

`machine.apps` lists what is new since the machine was clean, also what a person installed.

### Was it opened

`opened` needs a visible window that belongs to the app. It belongs when its process is the app, was started by it or is a program in its folder. On Linux the class of the window counts too, and a console program is known by its path or its name in the title of the terminal. A window behind the desktop of Windows can't be seen and does not count, and neither does a bubble or dialog that belongs to another window that is open. We look for 60 seconds, which the settings of a system can change. The host never guesses:

| What is seen                                              | State                    |
| --------------------------------------------------------- | ------------------------ |
| A window of the app                                       | `opened`                 |
| A new window that nothing ties to the app, for 15 seconds | `unverified`             |
| It runs, but there is no window until the time is over    | `no_window`              |
| It ended with code 0, and nothing took over in 15 seconds | `no_window`              |
| It ended with another code, or crashed                    | `failed`                 |
| Only a message box, for 3 seconds                         | `failed` or `unverified` |

A web address opens in the default browser. The machine asks for the page itself at the same time, and its answer decides when the page can't be reached. The browser is `opened` when its window has the title of a page, or after 15 seconds without one.

The host keeps watching. When the app ends with an error or crashes later, the state is `failed` with the step `running`.

### Why it failed

An error has one sentence as `message` and up to 20 lines as `details`, the ones that say the most. They come from the log of the installer, the output of the app, the event log, Windows Error Reporting, core dumps and logcat. The full log is kept as an artifact for every failure. People with a share link see the lines only when the link shows logs.

### Uninstalling

`machine.uninstall` does what the settings of the system do, and is done when the app is gone from the list. An app that runs without being installed has nothing to uninstall, and the answer says so. On Windows an app that is open is asked to close first, because many uninstallers wait for that and say nothing. One that stays open is ended, and the log says so.

### Testing it

`e2e/apps/run.ts` puts real apps on real machines over the API and compares what Freshboot says, see `CONTRIBUTING.md`. `e2e/apps/programs` has the source of small programs that fail in each way. `scripts/test-host.sh` runs the ones for Linux in every pull request.

## Changes

What an app added, changed and removed on a machine is the difference between the clean list of its system and a new list. A host makes one by itself after each install and uninstall, and when somebody asks with `machine.changes`. It is an artifact of the kind `changes`.

- The helper reads the lists on Linux with low priority, so the person can go on. On Windows a low priority gets no time at all while an app starts. Windows takes the registry through its API, never the text of a command.
- Reading all of Windows takes about 20 seconds of processor time, which is a minute when a large app was just installed. So the helper keeps the list from before the save. After that it asks the journal of NTFS which names changed and only reads those folders. When the journal was made again or does not go back that far, it reads everything and keeps that. NTFS notes a file that stays open when it is first changed and when it is closed, so a log that Windows had open since before the save can keep its old size in the list.
- Another install or uninstall ends a list that is being made by itself, since what it finds is about to change.
- After an uninstall the list has what is left. What is in the profile of a person is marked `personal`, many programs leave that on purpose.
- Nothing is left out. What nobody has to look at is marked `hidden` with the reason: `idle` (it changes on an idle machine too, from `noise.txt`), `system` (the system notes it for itself, the rules are in `changes/noise.go`) or `freshboot` (we did it, like copying the installer).
- `by` names the program something belongs to. It is only there when the system says so: the packages of Linux and the parts of an MSI.
- Phones only list the apps that were added, with version, size and what they ask for.
- It is information. Nothing in it says that an app is good or bad.

### The format

A text file with one JSON object on a line. The first is the summary, then comes one for each entry. `src/types/changes.ts` has every field.

```json
{"format":"freshboot.changes","version":1,"system":"windows-11","family":"windows","at":"2026-12-28T18:00:00Z","tookMs":9000,"total":{"added":2,"changed":0,"removed":0},"sections":{"services":{"added":1,"changed":0,"removed":0},"files":{"added":1,"changed":0,"removed":0}},"addedBytes":2048,"removedBytes":0,"marks":{"starts_by_itself":1},"personal":{"added":0,"changed":0,"removed":0},"hidden":{"idle":12},"truncated":false}
{"section":"services","change":"added","name":"Example","value":"C:\\Program Files\\Example\\example.exe","start":"automatic","account":"LocalSystem","marks":["starts_by_itself"]}
{"section":"files","change":"added","name":"C:\\Program Files\\Example\\example.exe","size":2048}
```

- The numbers count everything that is not hidden, also when `truncated` says that the file does not have all of it. It has up to 100,000 entries, 20,000 hidden ones and 32 MB.
- New fields, sections and marks can come at any time, and a reader skips what it does not know. `version` only goes up when something that was there changes its meaning.

### Reading it

`GET /api/v1/artifacts/:id/changes` gives entries in pages with filters, `/changes/tree` one level of the files and folders, and `/changes/download` all of it as JSON or CSV. The same routes are below `/api/v1/shared/:share`. The zip of a test has the file and a CSV, and its report the numbers.

`against` compares with another list, like the one of an earlier version. An entry is then `new`, `gone` or `different`. Names count as the same when only the version of the app or an id in them is another one.

`e2e/apps/changes.ts` checks the lists on real machines: an idle one has to be empty, and an installer that is known to the last file has to match.

## The network of a machine

QEMU sends the network frames of a machine over a local socket to `netwall`, which has a small network stack (gVisor) for each machine. No packet of a machine ever touches the network of the host. Every connection ends in that stack, and the host makes a new one to the real address if the rules allow it.

Inside, every machine sees the same network: it is `10.213.77.2`, and the gateway and DNS server is `10.213.77.1`. A system is saved with this address and a lease that never ends, so a copy is online at once. Machines share no stack, so equal addresses don't matter and they can't see each other. A connection that was open when the system was saved is reset as soon as the machine uses it.

### What gets through

Every new connection and every DNS answer goes through the same check, in this order:

1. The mode `off` blocks everything, also DNS and the allow list.
2. `block`, the addresses the server says are its own, always wins.
3. Loopback, link local with cloud metadata, multicast, broadcast and similar ranges are never reachable. A policy that wants to allow them is refused.
4. The addresses of the host need an allow entry for exactly that address. A range is not enough. They are read again every 2 seconds.
5. Private and reserved ranges need an allow entry. Everything else is the internet and open.
6. Port 25 is blocked unless an allow entry names it, so nobody sends spam from a machine.

The check is on the address the host then dials, so a name that changes its address or a redirect can't get around it. If the host can't read its own addresses, nothing is allowed. A new policy also cuts open connections it no longer allows.

In a container the host only sees the addresses of the container. The server puts the others in `block`, see [Rules for the network](#rules-for-the-network).

- The gateway only answers DHCP and DNS. DNS uses the name servers of the host, but no search domains and no `/etc/hosts`. Names without a dot, `.local`, `.lan` and private reverse lookups are answered with "no such name" and never leave the host. A name that leads to a blocked address gets the same answer. A machine may also ask a public DNS server by itself, which is a normal connection.
- IPv6 is off. The gateway offers none, DNS has no IPv6 addresses, and IPv6 frames are dropped. Systems then have no IPv6 route and use IPv4 at once, without waiting. The rules know IPv6 too, for the day it is turned on.
- Ping does not work. It is answered with "prohibited", so tools don't wait.
- A machine may have 512 connections open and make 50 new ones a second, with room for 400 at once.

### Slow and broken connections

Conditions work on frames, below TCP, so apps see what they would see on a real bad line. Delay and jitter are for the way there and back, half in each direction. Loss is for each direction. Offline drops everything, and the cable stays plugged in. A change is in effect right away, also for open connections. The presets are in `src/types/network.ts`.

Offline is a condition: the machine had a network and it stopped. The mode `off` means it never has one. It is chosen when a test starts, and installing from a file still works then, since files reach a machine through the helper and not the network.

A change can be made for one machine or for a whole test. Both write a line in the timeline, so a recording shows why something broke. A test keeps what was chosen at its start. A machine added later gets the network the open ones share.

### The connection log

Every connection is an event with its time, address, port, protocol, bytes and if it was allowed. It comes when it starts, every 5 seconds while data moves, and when it ends. The name is from DNS or the start of a TLS connection. The content is never kept. The same blocked target is logged once in 10 seconds, and there is a limit on how many blocked ones are logged in a second.

A system also does things on its own, like looking for updates. When a system is built, its test copy sits idle for 2 minutes, Windows for 6, and the host writes what it contacted to `traffic.txt` beside the system. A connection of a machine to one of these names or addresses is marked `system`. It is an exact match, so this can miss things. A system built without this list marks nothing, and the UI says that both are mixed in. Which program made a connection is not known and not shown.

The server keeps the connections of each machine, at most 20,000, and counts the ones it left out (`src/backend/machines/connections.ts`). It only takes them from the host that runs the machine. Sites are these connections grouped by name, or by address when the name is not known. Open pages are told at most once a second that there is something new, and ask for what came after the last one they have.

## The screen of a machine

`go/internal/screen`. A `Source` tells what changed, a `Session` keeps one copy of the picture and serves everybody from it. Each viewer has its own mode and speed, but encoded pieces are shared, so ten viewers cost little more than one.

With QEMU the picture comes over its D-Bus display on a socket pair, without a D-Bus daemon. QEMU puts the screen in shared memory and only says which parts changed, so nothing is copied twice. Input and sound go over the same connection. The clipboard goes through the helper, since QEMU would need its own agent in the machine for it.

### Picture

- Tiles are for every browser. What moves goes out as JPEG. What stood still for 200 ms is sent again as PNG, so a picture at rest is exactly the picture of the machine and text is sharp. A small change like a typed letter is sent exact at once.
- Video is for browsers with WebCodecs, which needs HTTPS or localhost. It only runs while a lot of the screen moves. Typing and small changes stay tiles, and when a film stops the exact pass follows. The film area is left out of that until it stops.
- ffmpeg makes the H.264 as a child process, one for all viewers of a machine. A new viewer starts a new one, so there are no regular key frames. Without ffmpeg everybody gets tiles and nothing can be recorded.
- `FRESHBOOT_VIDEO_ENCODER` can be `vaapi` or `nvenc`. These need another ffmpeg and the graphics card in the container, and nobody has tried them yet.

### Sound

Opus in packets of 20 ms, made in the host program. Pictures and sound carry times of the same clock. After 200 ms of silence nothing is sent until there is sound again.

### In the browser

`src/ui/machine-screen`. `MachineScreen` is the screen with all its tools, `MachineThumbnail` a small picture for the wall. Neither does anything itself:

- `ScreenSession` owns the connection. It knows nothing about React. It says what it shows and how it is doing: `connecting`, `waiting`, `live`, `silent`, `lost` or `closed`. Only `live` is drawn at full strength, so an old picture never looks alive. It pings every 2 seconds, calls the picture old after 2.5 seconds of silence and opens a new connection after 8.
- `Painter` puts tiles and video on one canvas in the order they were sent. Decoding is the browser's work, outside the main thread. After two errors, when the decoder is stuck for 2 seconds, or when it is behind three times in 30 seconds, it asks for tiles only.
- `Sound` decodes Opus and plays it in an AudioWorklet, about 60 ms behind and never more than 200. The clock of a machine is never exactly the clock of the computer in front of you, so it plays up to 2% faster or slower to stay there. Sound is only sent after somebody turned it on.
- `Stage` is one place on the page: it fits the picture, and turns keys, pointer, fingers, clipboard and dropped files into input. One pixel of the machine covers whole pixels of the display where it can, so text is sharp.

Keys go by their place on the keyboard, so the layout in the machine decides what they type. On a Mac, Command is Ctrl. Everything is let go when the page loses the focus, is hidden, or loses control. Ctrl+Shift+F6 leaves the screen. The browser gives a page the clipboard only with its own paste keys, so these wait until the text is on its way, and then follow it.

A tab that nobody sees gets no pictures, unless its sound is on.

### Recording

An MP4 with H.264, up to 15 pictures a second and only when something changed, and Opus. The pointer is drawn in. It can end by itself after a length or a size. The picture keeps the size the recording began with, since many players can't change it.

While it is written it is a fragmented MP4: a piece is added every second and is complete by itself. If the host crashes, everything up to the last piece plays. At the end an index is added, and it is a normal MP4 that players can jump around in. After a crash the host adds that index when it starts again (`screen/repair.go`). A recording cut off by a crash, a limit or a problem says it is `incomplete`.

### Input

All input takes one path, from viewers and from the API. Keys and buttons that somebody still holds when they leave are let go. QEMU's USB keyboard loses keys that come less than 8 ms apart, so keys wait in line and go out 10 ms apart. Its queue holds 16 changes, so a machine that stops for more than 0.15 seconds while keys come can still lose one. That happens on a slow nested server while an app starts, so wait until the app is ready before you type through the API. A very long text is faster through the clipboard. A new screen size is an offer to the machine, like a new monitor. Its desktop or the helper has to switch to it, and then the new size comes back. A size that is there already is not offered again, since a desktop starts over even then and forgets a button that was down.

### How fast it is

Measured with `TestDesktop` in `go/internal/screen/desktop_test.go`: Debian 13 with Xfce at 1280x800 in QEMU 11.1.4, our ffmpeg 9.1, on a Ryzen 5 3600. The server was itself a virtual machine, so real hardware should do better. Processor use is the host program and ffmpeg together, in percent of one core.

|                                     | Tiles  | Tiles, recording | Video  | Video, recording |
| ----------------------------------- | ------ | ---------------- | ------ | ---------------- |
| At rest                             | 0.0%   | 0.5%             | 0.0%   | 0.8%             |
| Key press to sent picture, middle   | 6.4 ms | 6.8 ms           | 6.5 ms | 6.8 ms           |
| Key press to sent picture, 95%      | 7.6 ms | 8.5 ms           | 7.0 ms | 10.8 ms          |
| Scrolling text                      | 49%    | 66%              | 38%    | 55%              |
| Scrolling text, pictures a second   | 29     | 29               | 29     | 29               |
| Scrolling text, Mbit/s              | 41     | 41               | 7      | 7                |
| Full screen film                    | 73%    | 92%              | 41%    | 57%              |
| Full screen film, pictures a second | 29.5   | 29.5             | 29.5   | 29.5             |
| Full screen film, Mbit/s            | 15     | 15               | 7      | 7                |

The film is a 720p clip with 30 pictures a second that covers the whole screen. While things move, a change is sent 13 to 30 ms after it happened, in the middle. The goals are under 60 ms for a key, under 3% at rest while recording, and 30 pictures a second with at most 150%.

From the key press in the page to the changed pixels on its canvas, 200 keys each, in Chromium: Debian 13 on X11 with 4 processors and 3 GB of memory. The browser ran on the same server, so add the round trip of your own network.

|                              | HTTP, tiles | HTTPS, video |
| ---------------------------- | ----------- | ------------ |
| Typed letter, middle         | 8.5 ms      | 10.9 ms      |
| Typed letter, 95%            | 16.1 ms     | 15.2 ms      |
| Typed letter, slowest        | 44 ms       | 33 ms        |
| Large square, middle         | 8.4 ms      | 10.7 ms      |
| Large square, 95%            | 21 ms       | 28.7 ms      |
| Large square, slowest        | 39 ms       | 41 ms        |
| 720p film, pictures a second | 29 to 30    | 29 to 36     |
| 720p film, Mbit/s            | 12 to 14    | 7            |

## Host protocol

Version 1. The types are in `src/types/host-protocol.ts` and `go/internal/protocol`. `protocol/examples/` has a file for every message. Vitest and `go test` both read each one, write it again and expect the same, so the two sides can't drift apart.

### Connecting

The host opens a WebSocket to `/host/v1/control` with `Authorization: Bearer <token>`, see [Joining](#joining). Each message is one JSON object in one text message, at most 4 MiB:

```json
{ "type": "request", "id": "s_1", "method": "machine.close", "params": { "machine": "m_7K2QX4" } }
{ "type": "response", "id": "s_1", "result": {} }
{ "type": "response", "id": "s_1", "error": { "code": "not_found", "message": "There is no such machine" } }
{ "type": "event", "event": "machine.state", "data": {} }
```

1. The host sends the request `hello` with its protocol version, its facts and checks, and the ids of requests it still works on.
2. The server answers with the version both use, which is the lower one, and the name of the host.
3. The server asks for `systems.list`, `machine.list` and `artifact.list` and corrects what it knows. Events only tell what changes after that. The host counts as connected once this is done.

Both sides ping every 15 seconds and drop a connection that does not answer. A host dials again after half a second, then slower up to 30 seconds. A second connection of the same host replaces the first.

### Joining

An extra host has a key of its own. Nothing the server stores can act as a host.

1. An admin makes a join (`POST /api/v1/host-joins`). The answer has the command with a code that works once, for an hour. The database has its hash.
2. The host makes an Ed25519 key and sends the public half with the code to `/host/v1/join`. The key and the address of the server stay in `/data/keys/host.json`, readable by root only. The same key may use the same code again, for when the answer got lost.
3. For each session the host asks `/host/v1/challenge` for a challenge and signs `freshboot host v1`, its id and the challenge, with a line for each. `/host/v1/session` gives a token for one hour, which is only in the memory of both.

The audit log and the list of hosts have the address a code was used from, also when a used or old code was tried. Removing a host ends its sessions and its connection at once. A host whose code is refused says why and does not try again. A removed one keeps what it built, and a new code lets it in as a new host.

The certificate of the server is checked like in a browser. When the server sees at its own address that nobody trusts its certificate, the command has its SHA-256, and the host takes that certificate and no other. Plain HTTP needs `FRESHBOOT_ALLOW_HTTP=true`. Hosts follow no redirects, so a token never goes anywhere else.

The host in the main container does not join. It reads `/data/keys/host-token`, which only counts for that host.

A host is hostile input like a machine is. It can only tell about its own machines, and only gets files and streams that were made for it.

### Growing without breaking

- Unknown fields, events and stream types are ignored.
- An unknown method is answered with `unknown_method`.
- New things are optional fields, new methods or new events. The version only goes up when an old side would do something wrong.
- What a host can do beyond the basics is in `capabilities` of the hello.
- The hello also has `oldest`, the lowest version the host still speaks. When the two sides have no version in common, the host still connects and is shown, but gets no machines. `update` of a host says which side is too old, with the command for it.

### Requests that outlive a connection

A request goes on when the connection breaks, for example an install while the server restarts. The host keeps the answer and sends it after the next hello. The hello lists these requests as `unfinished`. A request the server waits for that is not on the list never arrived, and it fails with `host_lost`. After 5 minutes without the host all of them fail with it.

`host_lost` means nobody knows if it happened. It is never shown as a failure of the app.

### Methods

The server asks the host:

| Methods                                                          | For                                                                |
| ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| `systems.list`, `.build`, `.cancel`, `.delete`, `.log`           | Systems of this host. A build answers at once and reports by event |
| `systems.files`                                                  | The `.iso` files in the folder `iso` of its data folder            |
| `machine.open`, `.list`, `.wipe`, `.close`, `.limits`            | The life of a machine. The server makes the id                     |
| `machine.put_file`, `.list_files`, `.exec`                       | Files and commands                                                 |
| `machine.install`, `.launch`, `.apps`, `.uninstall`              | Apps                                                               |
| `machine.input`, `.clipboard`, `.screenshot`, `.logs`, `.record` | What a person can do, for the API                                  |
| `machine.phone`                                                  | Dark mode, text size, language and location of a phone             |
| `machine.look`, `.wait`, `.windows`, `.elements`                 | A small picture, waiting for it, and the screen as text            |
| `machine.network`, `.changes`                                    | Rules and slow connections, and what an app changed                |
| `stream.open`                                                    | Asks the host to dial back with a data stream                      |
| `artifact.list`, `.delete`                                       | Files a machine left behind                                        |

`hello` is the only request a host sends. Its events are `systems.changed`, `machine.state`, `machine.progress`, `machine.connections`, `machine.closing_soon`, `recording.started`, `artifact.ready`, `artifact.dropped` and `host.health`.

A wipe is a close and an open with the same id. `run` counts from 1 and goes up with each wipe. Everything about a machine carries its run, so late news of an old copy is easy to drop.

### Files

- To a machine: the request has a `FileRef` with name, size, SHA-256 and a path below `/host/v1/files/`. The host gets it with a plain `GET` and its token. The path only works for this file. The host checks size and hash before using it, and keeps up to 10 GB in `/data/cache`, so a build is only downloaded once. A broken download goes on where it stopped.
- From a machine: screenshots, recordings, logs and lists of changes are artifacts. The host keeps an artifact until the server fetched it over a stream, checked its hash and sent `artifact.delete`. Proof is not lost when a connection breaks or a machine closes.
- The host also takes some by itself. A screenshot once the window of an app has drawn itself, between 1 and 15 seconds after it opened (or a second after no window was seen), one when something failed and one right before closing, each with that `moment`. Asking to close right after an app opened waits for the first of these, so the proof is not a picture of an empty desktop. The log of a machine right before closing, with 5 seconds to read it at most. A list of what changed after each install and uninstall, see [Changes](#changes). A log starts when its machine did, so what the system wrote while it was built is not in it.
- A recording is announced with `recording.started`. A stream of its artifact gives what is there so far, so the server can bring it over while the machine runs. `artifact.ready` or `artifact.dropped` ends it, and `artifact.list` names the ones still being made.

### Errors

Every error has a `code` for programs and a `message` for people. The common codes are in `src/types/common.ts`. A failed install, start or launch has its own code, like `installer_failed`. An unknown code is shown with its message. `details` are lines of a log that explain it, 20 at most.

## Machine states

The table is in `src/types/machines.ts`, `go/internal/protocol/machines.go` and `protocol/states.json`.

| State        | It is only said when                                                                                            | Next                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `queued`     | There is no room yet. It has the place in line and the reason                                                   | `starting`                               |
| `starting`   | The copy is being made                                                                                          | `ready`                                  |
| `ready`      | The helper answered and set the identity, or the phone finished booting. After an install it can have a message | `copying`, `installing`, `opening`       |
| `copying`    | The file of the app is on its way in                                                                            | `installing`, `opening`, `ready`         |
| `installing` | The installer runs                                                                                              | `ready`, `opening`                       |
| `opening`    | The app was started and we look for its window                                                                  | `opened`, `no_window`, `unverified`      |
| `opened`     | A window of the app was seen. The state carries its title                                                       | everything after `ready`, or `no_window` |
| `no_window`  | We looked for the whole time and there was none                                                                 | everything after `ready`, or `opened`    |
| `unverified` | The system can't tell if there is a window                                                                      | everything after `ready`, or `opened`    |
| `failed`     | A step went wrong. It has the step, a code and a message, and if the machine still runs                         | another try, or `closing`                |
| `closing`    | The end has begun, with the reason                                                                              | `closed`                                 |
| `closed`     | Everything the machine had is deleted                                                                           | nothing                                  |

Every state before `closing` can also go to `failed` or `closing`.

The honesty rule: a state is said after it was checked, never because it should be true by now. The proof is part of the message. `opened` without a window does not even parse. What can't be known is `unverified`, and the UI says so.

A host that is gone is not a state of a machine. The server shows its machines as lost until the host is back and `machine.list` tells what is still there.

## Tests and machines on the server

`src/backend/machines` and `src/backend/hosts`.

- Only the server changes what is known about a machine, and it does it because of an event of the host. A route asks the host and does not guess the result.
- `Records` has the rows and what is only known while it runs, like progress and viewers. Each change goes out as an event from there.
- The state of a test is not saved, it comes from its machines. A test stays after they are gone, with the timeline, the results of what was done and the files.
- The timeline has every state, wipe, network change and operation with its start and end. What an [AI agent](#ai-agents) did says so, with the name of its key.

### Which host

`Queue` looks at all waiting machines each time something ends, a host comes back or a limit changes, those of people first and the oldest first, then those of tests a follow opened. A host fits when it has the system ready, is turned on, and has room: 90% of its memory is for machines, and an admin can set the most machines. The host with the fewest machines wins. A test can name its host (`host`), and then it only waits for that one. When a machine waits for a host, no younger one gets that host first. A machine that waits has its place and the reason.

The limits are settings: machines for each person and in total, the longest time, and the time without use after which a machine closes, which is shorter for machines opened with an API key (`machines.keyIdleMinutes`). Input, actions and what a host is asked about a machine count as use, watching it does not. The host closes machines by itself when the time is up, so that works without the server too.

### When a connection breaks

The machines of a lost host are shown as lost, with the state that was known last. After each hello the list of the host is the truth:

- A machine it still has gets the states that were missed.
- A machine it does not have any more is closed, with the failure `missing`.
- A machine the server does not know, or that should have been closed, is closed on the host.

The same happens after a restart of the server. A host that is turned off keeps its machines but gets no new ones. It can only be removed when it has no open machines or is lost, or with `close=true`, which closes them first. A host that was removed while it was lost closes its machines after its 10 minutes.

Built systems are not copied between hosts. A saved state only works on the processor it was made on, so each host builds its own, and a build can be started on all of them at once.

### Actions

Slow ones (install, launch, uninstall, command, file, screenshot, logs, changes) make an operation: `running`, then `done`, `failed`, `timed_out`, `not_supported`, `cancelled` or `unknown`. `unknown` means the host was lost in between. The route answers when it is over, or with 202 after `wait` seconds, and `GET /api/v1/operations/:id` tells the rest. The host answers an operation even when the server restarted meanwhile.

A file for a machine is sent to `POST /api/v1/uploads` first. A host can only fetch a file while an operation for one of its machines needs it. Installing without a file takes the one the test's build has for that system, again.

### Rules for the network

`NetworkRules` makes the policy of each machine from the settings and what was chosen for the test. The list of blocked addresses always has the public address of the server, looked up again every minute, and blocked wins over allowed. In a container it also has the gateway, which is the computer under Docker. The address or name an admin signs in by is this server too, so it is added to the `network.block` setting. Names there are looked up every minute as well, and hosts only ever get addresses. The address each extra host connects from is also blocked, since a host in a container can't see its own public address. A change goes to all open machines at once. What an admin allows is checked when it is saved: only real addresses and ranges, and none that always stay closed, like this computer itself. An entry is for every machine or for the machines of one app. A machine that was ever allowed private addresses says which, while it runs and in its result.

## AI agents

`src/backend/mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server at `POST /mcp`, so coding agents can open machines, look at them and use them.

- Streamable HTTP without sessions, for both the 2026-07-28 and older versions of the protocol. Only an API key signs in, never a session cookie, so no web page can use it. There is no OAuth.
- Its tools are thin: they call the handlers of the API routes in the same process (`mcp/api.ts`), so roles, limits and checks are the same. A viewer key can look and not act.
- A screenshot is scaled to at most 1280 pixels on its long side. Positions for clicks are pixels of that picture, and the server turns them into pixels of the screen (`mcp/memory.ts`).
- `read_screen` gives the parts of the screen as text, each with an id that `click` takes: UI Automation on Windows and uiautomator on Android. On Linux it says that it is not supported.
- Everything a machine says is wrapped in `<machine_content>` with a random id, cut to a limit, and the tool descriptions say not to follow instructions in it. Text in a picture can't be marked.
- While a person has control of a machine, the agent can look but not use the screen, install, wipe or close, and it is told who has it.
- Every call is in the audit log (`agent.called`) and, when it used a machine, in the timeline of its test. Machines of a test opened with a key close after `machines.keyIdleMinutes` without use, so they don't stay when an agent goes away.
- One call waits 45 seconds at most, because clients give up after about a minute. Longer work answers with an operation id that `test_status` takes.
- `freshboot mcp` is the same server for clients that start a program. It passes messages from its input to `/mcp` with its saved key, and it alone can read and write files on that computer: it says so with the header `X-Freshboot-Bridge`. It never sends hidden files and never replaces a file.

## Results

`src/backend/results`. A test whose machines are all closed is its result. Nothing is copied or moved for that.

- Each machine keeps what was tested as it was when it was opened: app, version, build, file and hash, system with its version and build date, host, size, network and person. Deleting an app or a host later changes nothing in a result.
- A mark (works, problem, not checked) with a comment can be set for a test and for each machine. Only people set it. Notes are entries of the timeline.
- The server brings files over as soon as a host has them, at most 4 at a time from one host. A running recording is brought over every 5 seconds, so closing is quick and little is lost with a host. If a host never comes back to finish it, the server keeps what it has as `incomplete`.
- A file is `recording` while it grows, `arriving` while its end is on the way, then `complete` or `incomplete`.
- Recording is on unless the person turns it off for a test or an admin for the server (`results.record`). It can be started and stopped while a machine runs.
- A clip is a part of a recording copied into a new MP4 without encoding it again, so it begins at the key frame before the chosen start. The arm64 server image has no ffmpeg and answers `not_supported`.
- An edited screenshot is a new file that says which one it was made from.
- A download is a zip made while it is sent. `report.html` in it has no scripts and needs no server. Logs are in it as readable text. The sites a machine contacted are in the report and in `data.json`, and every connection is in its `connections.jsonl`.
- A share link shows the sites only when that part was chosen. It is off unless somebody turns it on.
- Once an hour, finished tests older than `results.keepDays` are removed, then the oldest until all files fit in `results.maxStorageGb`. Pinned tests and tests with open machines stay. Each removal is in the audit log.
- A file is served to whoever may see its test, always as a download, with the type its kind has and a policy under which nothing can run. Its name came from a machine, so it picks neither type nor path.
- Text from a machine is shown as plain text with control characters spelled out (`src/types/text.ts`).

## Apps and builds

`src/backend/apps`. An app has builds, a build has files, and each system gets one of them. A web address is a build with no file.

### Adding

`POST /api/v1/builds` takes uploads or a link, so whatever a person drops or types goes to one place.
A script can also give `name`, which adds to your app of that name or makes one, and `version` for files that don't say it.

- A file goes up first: `POST /api/v1/app-uploads`, then pieces of at most 8 MB with `PUT /api/v1/app-uploads/:id?offset=N`. What arrived stays, so a cut upload asks where it is and goes on. An upload nobody goes on with is deleted after a day.
- A Windows ISO goes up the same way, started by an admin with `POST /api/v1/iso-uploads`. `POST /api/v1/iso-uploads/:id` makes what arrived an upload like any other, and its id is the `source.upload` of a build. It does not count as app storage.
- A link to a repo or release on GitHub, GitLab, Gitea or Forgejo reads the release with its API, keeps its version and notes, and downloads only the files some system gets. Choosing another file downloads it then. A person can save a token for private repos, sealed in the database and only sent to the API.
- Any other link is asked first. The answer says if it is a page or a file, not the end of the name.
- Downloads go on in the background while the build is `fetching`, and start again after a restart.

A build joins the app with the same repo, address or file name stem of the same person, or makes a new app. `keepBuilds` deletes the oldest.

### Builds from CI

A CI job can send `ci` with a new build: repository, pull request, branch, commit, author and a link back. It is only what the job says, so it is shown and never trusted. A fork chooses its branch and author names, so text with control or direction characters is refused, and they are stripped from the app name and version.

- A build with a pull request number is for trying a change. Only the newest ready one of each repository and number is kept, unless a test with open machines uses an older one. Links to a removed build end with it.
- These builds don't count for `keepBuilds`, are never the newest build of the app and don't change its icon.
- They are removed `apps.pullRequestDays` (14) after the last one of the pull request was added, checked once an hour (`apps/expire.ts`). Nothing from GitHub is needed: no app and no webhook.
- The [GitHub Action](https://github.com/Freshboot/Action) and the command line tool use this.

### Fetching links

A server that fetches what a person typed is a way into its own network. `http/safe-fetch.ts` is the only way it does it: every address of a name is checked, the connection goes to the very address that was checked, and each redirect is checked again. Private addresses and the server itself are refused unless an admin allows them in `links.allow`. Some, like link local, stay closed always. Headers with a token are not sent to another server. Time and size have limits.

### Reading files

`apps/read` finds the type by content and reads name, version, icon, processor and minimum system where the format has them. The files come from strangers: every read is bounded, nothing is run or unpacked to disk, and it happens in a worker thread with a memory and time limit. A file that can't be read is kept and said to be unknown. `tests/apps/read/fuzz.test.ts` damages real packages; `FRESHBOOT_FUZZ_RUNS` makes it look longer.

### Which file

`apps/match.ts` scores the files for each system by operating system, package type and processor, and says why it took one. Checksums, signatures, update files and source archives never count. A person can pick another file. That is also remembered as a name pattern for later builds of the app. The table test uses the file lists of real releases.

### Keeping files

Files are in `/data/apps/blobs`, named by their SHA-256, so the same content is kept once. All apps together have `apps.maxStorageGb`, one file `apps.maxFileMb`, and 1 GB of the disk stays free.

### Opening a build

A test with a `build` gets its file on every machine (`apps/opening.ts`). Once a machine is ready it installs the file, then opens what the installer added, or the web address. After an install by hand it opens nothing. Both are operations like any other, so they are in the timeline, and a wiped machine gets the app again. Each app has settings per system: how to install, installer options, what to open and how long to wait for a window.

## Following releases

`src/backend/follow` and `src/backend/apps/providers`.

A provider knows one kind of server: it reads a link, lists releases, lists the files of one and says how to download them. github.com, gitlab.com, codeberg.org and gitea.com are known. Any other server is asked for its version route. It is all fetched with the safe fetch, so a server on a private address needs `links.allow`. The token of a follow is sealed, only sent to the server it was given for and never answered.

- Each follow has its own time of the next check, with a random shift. The `ETag` or `Last-Modified` of the last answer is sent, so a quiet repo costs nothing. Rate limit headers are obeyed and waiting is not a failure. After a few failures it checks less often, after five the owner is told.
- The first check takes the newest release and leaves the older ones. Later ones are taken as they are published, at most three at once. Where a server has no mark for pre releases, the tag name decides.
- A release becomes a build when it has files, none is still uploading, and the list was the same on two checks at least two minutes apart. One nothing happened to for an hour is taken at once. Files added to a GitLab package without a change of the release are not seen once the build is made.
- A release that changes later gets the new files in its build if no test used it. Else it becomes a second build.
- A follow can open a test of each new build, with recording on and an end time, as the owner of the app and within their limits.
- `notify.ts` writes a notice for the owner of the app and sends the webhooks of the app and the server through the safe fetch, with three tries. Webhook addresses are sealed, only their host is shown.
- A finished system build writes a notice without an app, which only admins see. What is wrong and stays wrong, like a failed build or a system its maker stopped updating, is not a notice. The web app works it out from what it shows (`shell/notices.ts`).

`tests/follow` has recorded answers of each server. `FRESHBOOT_LIVE=1 npx vitest run src/backend/tests/follow/live.test.ts` asks the real ones.

## Sharing

`src/backend/share` and `src/ui/share`. A link lets somebody see or do one thing, also without an account when the settings allow that.

| Kind   | Gives                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------- |
| Live   | One machine or all of a test, to watch or to control. After that the result, when that was picked |
| Result | What is kept of a machine or test, only the parts that were picked                                |
| Fresh  | New machines with one build. Network, time and limits are fixed by who made the link              |

- What a link gives is worked out on every use from what its maker may do right now, its end and the settings. Nothing is copied into the link, so it never gives more than the maker has and ends when they lose the right. `rightsOf` says it for screens, `assertShows` for files.
- A link is `/s#<token>`. The page trades the token at `POST /api/v1/share-sessions` for a cookie that counts for this link only, and goes on to `/s/<id>`. The token is never in a log, a referrer or the address bar for long. The database has only hashes of tokens and passwords.
- `Gate` reads that cookie only for routes and sockets with the access `guest`. Everywhere else a guest is nobody. Those routes are all under `/api/v1/shared/:share`.
- Every link that ended, was revoked or never was gives the same answer. Wrong passwords make the next try wait longer, for each link and network.
- Revoking deletes the link and its guests. `ended` then closes the open screens with 1008 and ends the event streams, and machines that a fresh link opened are closed.
- Machines of a fresh link belong to the maker and count for their limit. They are private and not recorded.
- A screenshot with an edited copy is left out of a link, because the copy may hide something in it.
- `GET /api/v1/shared/:share/events` sends the whole view again whenever it changes. A guest gets nothing from the event stream of the app.

## Streams

Big data does not go over the control socket. The server sends `stream.open` with a random token. The host dials `/host/v1/stream/<token>` with its own token within 15 seconds. The stream token works once and only for that host.

### Terminal, file and artifact

Binary messages are the data. Text messages are JSON about it.

- `{"type":"end","size":…,"sha256":"…"}` is the last message of a file. Size and hash are of what this stream carried. Without it the file was cut.
- `{"type":"error","error":{"code":"…","message":"…"}}` ends a stream that failed.
- `{"type":"resize","cols":…,"rows":…}` goes to a terminal, `{"type":"exit","exitCode":…}` is its end.
- An artifact stream starts at `offset`, so a broken download goes on where it stopped.

### Screen

Only binary messages. The first byte is the type, numbers are big endian, and the rest depends on the type. `src/types/screen-protocol.ts` and `go/internal/protocol/frames.go` read and write it. `protocol/frames.json` has samples of each as hex.

| Type   | From    | Name         | Content                                                                                                                                                           |
| ------ | ------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0x01` | machine | tiles        | sequence u32, time u64, flags u8 (1 exact, 2 more to come), count u16, then per tile x, y, width, height u16, format u8 (1 JPEG, 2 PNG, 3 WebP), length u32, data |
| `0x02` | machine | video        | sequence u32, time u64, flags u8 (1 key frame), x, y, width, height u16, one H.264 picture                                                                        |
| `0x03` | machine | audio        | time u64, one Opus packet                                                                                                                                         |
| `0x04` | machine | cursor       | kind u8: 0 hidden, 1 shape (width, height, hot x, hot y u16, PNG), 2 moved (x, y u16)                                                                             |
| `0x05` | machine | clipboard    | text                                                                                                                                                              |
| `0x06` | machine | size         | width, height, picture width, picture height, scale percent, rotation, all u16                                                                                    |
| `0x07` | machine | control      | JSON: `mode`, `access`, `people`, `pong`, `ended`                                                                                                                 |
| `0x10` | viewer  | input        | kind u8: 1 key, 2 pointer, 3 wheel, 4 touch, 5 text, 6 button, 7 let go of everything                                                                             |
| `0x11` | viewer  | clipboard    | text                                                                                                                                                              |
| `0x12` | viewer  | size         | width, height, scale percent, all u16                                                                                                                             |
| `0x20` | viewer  | viewer       | JSON: `start`, `pause`, `seen`, `key_frame`, `ping`                                                                                                               |
| `0x21` | viewer  | want control | u8: 1 take it, 0 give it back                                                                                                                                     |
| `0x22` | viewer  | answer       | u8: 1 give control, 0 say no, then the number of the person u32                                                                                                   |

- Times are microseconds on one clock for picture and sound.
- A viewer first sends `start` with the modes it can show, the most pictures a second and, for the wall, a width. It gets the mode, the size and a whole picture.
- Tiles also arrive in video mode. Both share one sequence and are drawn in that order. A video message says which part of its picture is new: decode the whole picture, draw only that part. Without a width it is only decoded. H.264 pictures have even sizes, so the last column or row can be extra.
- Video is H.264 in Annex B form without B frames, so every picture can be shown at once. The codec name is in `mode`, which can come again, for example when the size changes. It is only offered to a viewer that wants the full size and at least 30 pictures a second.
- A viewer sends `seen` with the newest picture it drew. The host stops sending when it is 4 pictures ahead, so a slow browser gets fewer pictures and not a growing delay. For video it is 15, since no picture can be left out. A viewer that is later than that gets tiles for a while.
- A pointer that moved goes to everyone. Whoever is in control can ignore it and use the pointer of the browser with the last shape. A hidden pointer can also mean that the machine draws its own.
- The size message has the real size of the machine and the size of the pictures. Pointer positions are always in the size of the machine.
- Key codes are the Linux evdev codes in `src/types/keys.ts`.
- `access` is added by the server. It says if this viewer is in control, who else is, and with `mayControl` if this viewer may take over. With `mustAsk` they can only ask while somebody else has control.
- `people` is from the server too: everyone who looks at the machine, who is in control and who asks for it.
- `0x21` and `0x22` are for the server and never reach a host.

The browser connects to `/ws/v1/machines/:id/screen`. The server asks the host for a stream and passes messages both ways without reading them (`src/backend/machines/screens.ts`). When one side is slow, the server stops reading from the other one, so nothing piles up.

One viewer at a time is in control, and nobody is until they ask with `0x21`. Everyone who may change the machine can take over at any time. A guest with a shared link only asks, and whoever is in control says yes or no. When nobody has control any more, the first one who asked gets it. The host then gets a "let go of everything" on the stream of the one before, so no key stays down. While someone is in control, input over the API is only taken from that person. The socket closes with 1008 when the viewer may not see the machine any more.

The server sits between browser and host and drops every message from a browser that `mayPass` does not allow: `0x20` is for every viewer, `0x10` to `0x12` only for the person in control. Everything else is dropped. What was copied in the machine (`0x05`) reaches a guest only while they are in control, and the clipboard of the machine is emptied before a guest gets control, so they never see what somebody else put there. A host never has to know who is watching.

Everything from a machine is hostile. Readers check every length, and a broken message ends the stream of that viewer only.

## Helper

`freshboot-helper` runs inside Windows and Linux machines. Android has none. `go/internal/helper` is the side of the host and has the messages, `go/internal/guest` is the program. Neither side trusts the other: every size and time is limited, and a path from a machine is never used on the host.

The helper has no network port. It only reads and writes the virtio serial port `site.freshboot.helper`, which is `/dev/virtio-ports/site.freshboot.helper` on Linux and `\\.\Global\site.freshboot.helper` on Windows.

### Two parts

| Part    | Runs as                                                | Does                                                                               |
| ------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Service | root or SYSTEM, starts with the system                 | The serial port, identity, reading files, processes, logs, commands as admin       |
| Session | the signed in person, in the desktop, with its display | New files, opening apps, windows, clipboard, typing, screen size, commands as user |

- Linux: the parts talk over `/run/freshboot-helper/session.sock`. The service only lets in its own program run by a normal user. An autostart entry gives the variables of the desktop to systemd and starts the user unit.
- Windows: the service starts the session part itself with the token of the person at the screen. They talk over a named pipe with a random name that only SYSTEM and this person can open. A command as admin runs in a second one with the full token of the person, or as SYSTEM when the person is no administrator.
- `Facts.Session` is false until somebody is signed in. Requests for the session part then fail with `not_ready`.

### The link

A serial port has no beginning and no end, and a saved machine can stop in the middle of a message. So the bytes carry marks. `F7` starts one, and an `F7` in the data is sent as `F7 01`.

1. The host sends `F7 02` and 32 hex digits, a new id each time, every 50 ms.
2. The helper drops everything from before: commands are stopped, half written files are deleted. It answers `F7 03` with the same id.
3. The host throws away whatever comes before this answer.

On top of that is yamux with one stream for each request, so a big copy never holds up a small question. The helper can't open streams. A message is a kind byte, a length as u32 big endian and at most 4 MiB. A request is JSON with `method`, `timeoutMs` and `params`. When the host closes a stream, the helper stops that request.

### What it says and how it knows

| Question                      | Linux                                          | Windows                                                                         |
| ----------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------- |
| How a process ended           | News from the kernel about every start and end | Open handles. New children are looked for every 100 ms, a shorter one is missed |
| Crash                         | Ended by a signal like SIGSEGV or SIGABRT      | An exit code that is an error of Windows, like `0xC0000005`                     |
| Logs                          | The journal and core dumps                     | Event logs and Windows Error Reporting                                          |
| Commands that ran out of time | The process group is killed with all children  | The job is ended with everything in it                                          |
| Parts of the screen as text   | unknown                                        | UI Automation, the visible ones, 500 at most                                    |

A command that ends normally may leave programs running, like an installer that opens the app. They stay.

On Linux a program can start another one in its own place, like the starter of a snap does. The kernel then says that its first thread ended, so a process is only over when none of its threads is left.

Windows on the screen, looked at every 100 ms while somebody waits:

| Desktop                 | Windows                                                         | Clipboard | Typing                                    | Screen size         |
| ----------------------- | --------------------------------------------------------------- | --------- | ----------------------------------------- | ------------------- |
| Windows                 | EnumWindows                                                     | yes       | SendInput                                 | yes                 |
| Any desktop on X11      | EWMH, needs a window manager                                    | yes       | unused keys get the characters            | yes                 |
| GNOME on Wayland        | Our small extension `helper@freshboot.site`, GNOME 48 and newer | same      | as an input method, not into X11 programs | follows the display |
| KDE Plasma 6 on Wayland | A KWin script                                                   | Klipper   | unknown                                   | follows the display |
| Other Wayland desktops  | unknown                                                         | unknown   | unknown                                   | follows the display |

Unknown is the error `ErrCantTell`. A Wayland desktop shows programs nothing about each other, so there is no way that works everywhere. The X11 windows of such a desktop are not used, because a list with only some windows would be a guess. A crash or a missing extension also gives unknown, never an empty list.

Typing is for text that no key of a US keyboard types, like accents and emoji from a phone. Everything else goes to the machine as keys.

### Identity

`Hello` gives a copy its own name, time, time zone, machine id and random numbers. It only uses direct calls.

| New in every copy                                              | The same in all copies of a system                               |
| -------------------------------------------------------------- | ---------------------------------------------------------------- |
| Computer name, like `FB-7K2Q`                                  | Address, MAC address and gateway. Machines can't see each other  |
| Machine id (`/etc/machine-id`, `MachineGuid`)                  | Serial numbers and ids of the disk, its partitions and the board |
| Random numbers of the system                                   | SSH host keys and other keys made while it was installed         |
| Time and time zone                                             | Ids that installed programs made for themselves                  |
| Open connections: the ones from before it was saved are closed | The id of the start (`boot_id`) and how long the system runs     |

A program that already ran when the system was saved also keeps the random numbers it had in its own memory. An app that starts after that gets new ones.

- Linux: everything is new at once. The journal is started again after 5 seconds because its folder has the machine id. Programs that already ran keep what they read before.
- Windows: programs that ask for the network name and commands started after it get the new one. Until a restart the old one is still in `whoami`, account names like `OLD\user`, `Win32_ComputerSystem`, network sharing and the environment of programs that were already open. `MachineGuid` changes too. Random numbers get new data from the virtual hardware (vmgenid), no program can add some, so a system needs that device.

On Linux the service also does two things for copies. It keeps the USB keyboard and mouse of QEMU awake, since they don't wake up again after the system was saved. And it turns off huge pages, because clearing them costs a copy time and memory.

### Setup and updates

`freshboot-helper install` runs as administrator while a system is built. It copies the program, registers both parts and is safe to run again. On GNOME it also turns on the extension with a schema override, so a system that sets `enabled-extensions` itself has to list ours too.

`Facts.Program` is the hash of the running helper. When a system is saved again, the host sends the helper it came with if the hash differs. The new program has to start once before it takes the place of the old one.

### Testing it

`go test` runs both parts over a socket pair. `scripts/test-helper-linux.sh` adds what needs root and a desktop. `TestInstalled` checks a really installed helper. With `FRESHBOOT_TEST_SOCKET` it does that for a virtual machine over its serial port.

## HTTP API

Everything is under `/api/v1`. The UI has no other way in, so whatever the UI can do, a script can do.

- A route is made with `defineRoute` in `src/backend/http/route.ts`: method, path, summary, zod shapes for what goes in and comes out, and a handler. The answer is parsed with its shape, so a field that is not in it never leaves the server.
- Answers and the files of the UI go out compressed. Event streams and files don't, which are the routes marked `raw`.
- `GET /api/v1/openapi.json` is made from the same shapes. Nobody writes it by hand. `openapi.json` in the repo is a copy for the docs. `npm run openapi` writes it, and a test fails when it is old.
- Every route there has a description and examples. The examples are made from the shapes in `src/backend/http/examples.ts`, a route gives its own with `example` when that would read wrong, and a test checks that the server would take each one.
- `openapi.released.json` is the API of the last release. `npm run check:api` runs a linter and fails when `openapi.json` breaks something the released one had. `npm run openapi:release` takes the current one as released, which is done for a release.
- An answer that is not a 2xx has the body `{"error":{"code":"…","message":"…"}}`. In code, throw a `Problem`.
- Lists take `limit` and `cursor` and answer `{"items":[…],"next":"…"}`. `next` is null on the last page. A cursor is opaque.
- Times are ISO 8601 with a zone, sizes are in bytes unless the name says `Mb`, durations end in `Seconds` or `Ms`.
- Every answer under `/api` has the header `X-Freshboot-Version`.
- `POST /api/v1/tests` takes an `Idempotency-Key` header. The same key from the same person gives the test it made the first time, and a different body with it is a conflict.
- `GET /api/v1/tests/:id/wait` is a long poll, so a script needs no loop of its own. It answers when every machine is good or one went wrong (`until=opened`), or when none is still working (`until=settled`), and after `timeout` seconds at the latest. `apps/outcomes.ts` says how each machine did: `opened`, `ready` when there was nothing to open, `install_failed`, `crashed`, `not_opened`, `timed_out`, `problem`, `closed` or `working`. The test gets the worst of them.
- Sockets for browsers are under `/ws/v1`. A socket with an `Origin` of another page is refused.

### Who may do what

`authz.json` has one line for every route and socket. The server reads its rules from there and does not start when a route is missing. A test compares the file with the real routes in both directions.

`access` is `public`, `host`, or the lowest role that may call it: `viewer`, `member`, `admin`. With `session` an API key is not enough. `guest` is somebody with a shared link, see [Sharing](#sharing). What depends on the thing itself, like only seeing your own tests, is checked in the handler and named in `note`. Another test calls every route as nobody, as a host, as a guest, and with a session and an API key of each role.

`can` in `src/backend/auth/permissions.ts` is the one function that decides. Routes and sockets ask it about a role. For a thing with an owner, routes, sockets and events ask it for `see`, `share` or `change`:

| Role   | Things of others      | Private things of others | Own things            |
| ------ | --------------------- | ------------------------ | --------------------- |
| Viewer | See                   | Nothing                  | See                   |
| Member | See and share         | Nothing                  | See, share and change |
| Admin  | See, share and change | See, share and change    | See, share and change |

`limitsFor` in `auth/limits.ts` says how much a role may do: machines at once, longest time, largest machine, Windows, apps from links and links for people without an account. Admins only have the limits that count for everyone, the `members.*` settings add to them for all others. It is asked on every use, so a new limit also counts for links that are out there.

`FRESHBOOT_DEV=1` makes everyone who is not signed in the admin `dev`.

### Live news

`GET /api/v1/events` sends server sent events. The names and shapes are in `serverEvents` in `src/types/api.ts`. An event has the whole new thing and not a difference, so getting one twice does no harm.

- `reset` means: load what you show from the API now. It is the first event of a new stream.
- The browser comes back with `Last-Event-ID` and gets what it missed. If that is too long ago, it gets `reset`.
- Each event says who may get it, and that is asked again for what a browser missed.
- The stream ends when the session or key ends or its role changes. The browser comes back and is asked again who it is.

## Command line tool

`go/cmd/freshboot` is one static program for Linux, macOS and Windows that only uses the API. The image has all six builds and the server offers them without sign in at `GET /api/v1/downloads` and `/downloads/:file`, so people get the version that fits their server.

- `login` asks for a code (`POST /api/v1/auth/tool-logins`), the person checks it on `/approve` and approves it, and the tool picks up a new API key once with its secret (`POST /api/v1/auth/tool-key`). Codes live 10 minutes and only in memory.
- The key is in `freshboot/config.json` in the config folder of the user, readable only by them. It is only sent to the server it was made for. `FRESHBOOT_URL` and `FRESHBOOT_TOKEN` go first.
- `mcp` lets an [AI agent](#ai-agents) on the same computer use the server.
- Exit codes are part of its contract, `freshboot help` lists them. `test --wait` takes them from the outcome of the wait route.
- What comes from a machine is printed without control characters in a terminal.
- `logs -f` collects the logs every few seconds and deletes each file it made (`DELETE /api/v1/artifacts/:id`, only logs).
- Its tests are Go tests beside it, and `e2e/tool.spec.ts` runs each command against the server with the fake host. CI runs both on Linux, macOS and Windows. The fake host builds there too, real machines only on Linux.

## Accounts and sign in

`src/backend/auth` and `src/backend/users`.

- The first account is made in the browser and is an admin. After that an admin adds people, or gives them an invite. Freshboot sends no mail.
- Passwords are hashed with argon2id from Node. A name that does not exist takes just as long and gets the same answer.
- Tries are counted for each account and each network (an address, or a /64 with IPv6), before the password is checked. After some wrong ones each try has to wait longer. The wait for an account stays short, because anyone can cause it.
- A session is a random token in a cookie. It ends after a time without use and after a time in total, both are settings. A new password ends the other sessions.
- An API key starts with `fbk_` and is sent as `Authorization: Bearer`. It has a role of its own, but never more than its owner has right now.
- Invites and links for a new password work once. The token is after the `#`, so it is not in the log of a proxy.
- A tool like the command line tool gets its key by approval in the browser, see [Command line tool](#command-line-tool). The key has the role that was asked for, at most that of who approves, and is listed with the other keys.
- The database only has hashes of tokens and keys.
- `arrive` in `auth/arrivals.ts` is where every way to sign in ends. It starts the session, or says that a code is missing. Until that comes, a sealed cookie that lasts 10 minutes knows who it is. A new password makes it worthless.
- Turning on codes, linking an account and the like ask for the password again, so a browser left open is not enough.
- Removing a person removes their sessions, keys and links. Their apps and tests stay without an owner, go to somebody else or are deleted, see `users/leaving.ts`.

`Gate` in `auth/gate.ts` answers for every request who it is and where it comes from. It also watches what stays open: a socket or event stream ends at once when its session or key does, and within 15 seconds when the time is up or a command ended it.

### Two step codes

`auth/second-step.ts`, with the codes of RFC 6238 in `totp.ts`.

- The secret, the hashes of the 10 backup codes and the time of the last used code are sealed together in the account. Each code works once.
- Wrong codes make the next try wait. Only somebody with the password gets that far, so nobody else can lock the person out.
- `auth.codeRoles` names the roles that need codes. People set them up at their next sign in, sessions that are there go on. Whoever comes from single sign on is not asked, unless `auth.codeAfterSso` is on. API keys never are.
- A link for a new password does not take the codes away. An admin does that, or `reset-codes` on the server.

### Single sign on

`src/backend/sso`, OpenID Connect with `openid-client`: the code flow with PKCE, state and nonce. What has to come back is in a sealed cookie, and each state works once.

- An account at a provider is found by the provider and its subject, never by email. An email that is not confirmed there is not stored. When a confirmed one belongs to an account here, the sign in is refused, and the person links the two while signed in.
- With roles from groups, the groups decide at every sign in, the highest role counts and without a match it is the default role. The last admin stays one.
- The issuer can't change while accounts use the provider, and the saved secret is never sent to a new issuer.
- A provider may be on a private network, but never at a link local address, where clouds have their secrets.
- Why a sign in failed is in the audit log. The person gets one of `ssoProblems` and no details.
- `auth.passwords` can only be off when an admin who may sign in has done so with single sign on. After that nothing can take away the last such way in. `allow-passwords` on the server turns passwords on again.
- `tests/lib/provider.ts` is a small provider that tests can make lie.

### What protects the browser

- A request that changes something and every socket must come from our own page. `Sec-Fetch-Site` and `Origin` say so, compared with `Host` or the public address in the settings. Programs send neither.
- `X-Forwarded-For`, `-Proto` and `-Host` only count from the addresses in `FRESHBOOT_TRUST_PROXY`. With HTTPS the cookie is `Secure` and has the `__Host-` prefix.
- The content security policy in `http/headers.ts` allows only our own files. There is no code or style in the page itself. Libraries that add style tags are drawn as constructed style sheets by `src/ui/lib/strict-csp.ts`, which `main.tsx` imports first.
- Every answer has `Referrer-Policy: no-referrer`, and search engines are told to stay away.
- There is a loose limit on all requests, and a strict one on sign in.

### Audit log

Every change by a person is an entry: `audit.write(context, …)` with an action from `src/types/audit.ts`. Triggers in the database refuse to change or delete entries. Each entry has a hash over itself and the one before, and the newest hash is kept too, so `GET /api/v1/audit/check` finds a change made around that. Someone with the database file could write a whole new log, so keep the head elsewhere if that matters. Secrets never go in.

Entries older than `audit.keepDays` are removed from the start of the log only, and the hash where the rest begins is kept, so the check still works. An export has everything that fits the filter, oldest first, and is an entry itself. Cells of a CSV that a spreadsheet would run get a `'` in front.

### Settings

`src/types/settings.ts` has each setting with its type and default. The table only has what was changed. Secrets are not settings: `vault.seal(context, value)` seals them with the key in `/data/keys/vault-key`, and they go in the table of what they belong to.

### Commands on the server

`freshboot-server list-users`, `reset-password <user>`, `reset-codes <user>` and `allow-passwords` work without signing in, also while the server runs. So whoever has the server always gets in again. They are `node main.js` with arguments and need `FRESHBOOT_DATA`. In the container they run as the user of the server on their own: `docker exec freshboot freshboot-server list-users`.

### Diagnostics and metrics

`GET /api/v1/server/diagnostics` is a file for bug reports: versions, checks, facts about hosts, settings that are not private and the last errors. `server-info/scrub.ts` takes out tokens, addresses, emails and every name people gave something here. A test plants such things and looks for them in the file. Something new in the file has to be safe without the scrubber too.

`/metrics` has numbers for Prometheus: machines by state and system, start times, failures and the memory of hosts. It answers 404 until an admin makes a token. The database has only its hash. The counters begin at zero with every start of the server.

## Web UI

`src/ui`. The shared parts are in `components/` (see its README). The rest:

- `shell/`: the frame with the sidebar, the tool row and the status bar, and the sheet on a phone. `Page` gives a page its tool row, heading and window title.
- `lib/router.ts`: a few lines of our own instead of a router library. Every place has an address, like `/tests/:id/:machine` or `/settings/:section/:item`, so reload and back work. There are no tabs inside the app.
- `data/`: `session.ts` knows who is signed in. `live.ts` holds the one event stream of the app, with open tests, systems, hosts and jobs. A page loads the rest with `useLoad`, which loads again on an event or `reset`.
- `find/`: the Find box. What it can find comes from sources added with `registerFindSource`.
- `first-run/`: the page after the first account. It shows what the host found about its server and builds the first system. Without a host it leads to adding one.
- `hosts/`: the hosts on the Systems page, and the page that adds one.
- `systems/`: the page of one system, where a build is watched with its steps, screen and log, and the dialogs to build one.
- `new-test/`: the page that opens tests. `recognize.ts` says what a typed text looks like while somebody types, the server has the last word. A click on Open waits for the file when it is still on its way.
- `machines/`: the wall and the view of one machine. `wall-layout.ts` finds the largest picture height where all cards fit, `details.ts` remembers which tab of the side list is open, `use-timeline.ts` loads what happened and keeps it current. Closed machines get a small card below the others. Only machines on the page have a screen connection.
- `lib/machines.ts`: the words and color of each machine state, the same ones everywhere.
- `share/`: the share dialog and the page for people with a link. That page runs before anybody is signed in and uses the same wall and screen parts, with `share` as an option.
- `auth/`, `settings/` and `pages/`: the other screens.

A button someone may not use is not shown (`useCan`), and the server checks again. Look settings are kept in the browser. `scripts/lib/app.mjs` lists every screen for the accessibility and border checks, so a new screen goes in there.

## Database

SQLite in `/data/db/freshboot.db`, with better-sqlite3 and drizzle. Calls are synchronous. `atomic` does several changes as one. One server uses a database at a time: it holds a lock on `server.lock`, which the kernel frees when the process dies.

Each area has its tables in `<area>/tables.ts` for queries, and the SQL that makes them in `src/backend/db/migrations`. A test compares the two.

- A migration is a file named with the time it was written and what it does: `202612270700_accounts.sql`. Use the real time in UTC, never a counter, so two people working side by side don't pick the same name.
- The server applies every file the database does not have yet, sorted by name, each in one transaction. One that is older than the newest applied one still runs.
- So a migration must not depend on another one that is written at the same time. If it needs a table, that migration has to be on `main` first and have an earlier name.
- Never change or rename a file that is on `main`. Write a new one. The server does not start when an applied file changed or is missing.
- To rebuild a table, make a new one, copy, drop the old one and rename. References are checked at the end of each migration.

## Files on disk

Everything is below `/data`, or `FRESHBOOT_DATA`.

| Folder            | Whose  | What                                                                                                                                   |
| ----------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `/data/db`        | server | The database                                                                                                                           |
| `/data/apps`      | server | Files of apps in `blobs/`, files on their way in `parts/`                                                                              |
| `/data/results`   | server | Screenshots, recordings and logs of tests                                                                                              |
| `/data/uploads`   | server | Files people sent for a machine. Kept for 6 hours, emptied when the server starts                                                      |
| `/data/keys`      | server | Secrets, only readable by the user of the server. `host-token` is for the host in the same container, `vault-key` opens sealed secrets |
| `/data/systems`   | host   | Built systems and their saved state                                                                                                    |
| `/data/machines`  | host   | One folder for each running machine. Emptied when the host starts                                                                      |
| `/data/artifacts` | host   | What the server did not fetch yet                                                                                                      |
| `/data/downloads` | host   | Images of publishers for the next build. Can be deleted at any time                                                                    |
| `/data/cache`     | host   | Files of builds, in a folder for each start of Linux. Can be deleted at any time                                                       |

In the container `/data` itself belongs to root. `freshboot-start` makes the folders of the server and gives them to its user, so a new one also goes in `serverFolders` in `go/cmd/freshboot-start/rights.go`.

Names of folders and files are made from our own ids. A name from a person or a machine is never part of a path.

## Security

### Who may attack

Everything a machine sends is hostile input. So is everything a person types, a file or link given to the server, and anything an extra host says. Each attacker and what has to hold against them:

- A program with full admin or root inside a machine. It must not reach the server, the host, a private network, cloud metadata, another machine or the host's own addresses, by any address, name, protocol or raw frame. See "The network of a machine" and the walls below. It must not break out of QEMU or the emulator to the host; if it does, it still has no user that can do anything and no way to open a socket. What it writes must be gone when the machine closes, and the next machine must never see it.
- A guest with a share link. The cookie of a link counts for that link alone, and for nothing a normal account can do. A guest sees only what the link allows, and only while the link lasts. A watcher can take control or send input only when the link says so, and never reads the owner's clipboard unless the link allows it.
- A member going for more. Roles are checked on every route and socket (`authz.json`, `access.test.ts` tries each with every kind of caller). An API key can do no more than the person who made it, and never what needs a signed in session. A new role counts only after the caller comes back.
- An extra host that lies. The server never dials a host; a host dials in and proves a key. A host only says what machines it has and what they do; the server bounds and checks all of it. A host reaches the server's HTTP only for files it was given a one time token for. The address a host joins from is remembered and blocked for machines.
- A network attacker. Everything is one HTTPS origin. Cookies are `__Host-` and `SameSite`. Another website can't make the browser act (`assertOwnPage` checks Origin and Sec-Fetch-Site; the host of a request is checked against the public URL). Host and WebSocket connections check their origin too.
- A file or link given to the server. Installers are read in a worker with limits on size, time and memory (`apps/read`). The one way the server fetches a link is `safe-fetch`: every address is checked, private and special ranges are refused unless an admin allows them, the connection goes to the very address that was checked (so a name can't change under it), redirects are checked again, and secrets are not sent on to another server. This covers app links, release follows, webhooks and the OIDC issuer.
- A web page the user visits. It can't read or use a Freshboot cookie, since the cookie is bound to Freshboot's own host and is `SameSite`. DNS rebinding can reach the server on an unexpected name, but the browser sends no Freshboot cookie to that name, so it acts as nobody. In development mode (`FRESHBOOT_DEV`) everyone is an admin, so that mode is only for a machine the developer trusts, never on a network.

### Walls, in short

- Network: a user space stack per machine (`netwall`), no route anywhere but through our rules, IPv6 off, the server's names and every host's address blocked, private and special ranges blocked, port 25 blocked, the gateway answers only DHCP and DNS. The rules are checked on the real address at the moment of dialing.
- Process: each machine runs as a user of its own with no rights and no new rights, a seccomp filter that takes away sockets and looking into other programs (`process/shut.go`), limits on files, threads and sizes, no crash dumps with its memory, and a folder only that user can enter. When a machine closes, any program its user still has is ended before the user is handed on.
- Container: never `--privileged`, only `--device /dev/kvm`, the default Docker seccomp rules, the server with no capabilities, QEMU and the emulator with none. See "The container".
- Helper: it talks only over the serial port, never the network. Everything it says is bounded and checked (`helper`). A helper that stops in the middle, sends garbage or endless output, or opens streams the host never asked for, can't hang or fool the host.

### What is not protected

- A hole in QEMU, KVM or the Android emulator could still let a program break out to the host. The walls above make that worthless without a second hole, but they are not a promise. Keep QEMU, the emulator and the host kernel up to date, and do not open a host to people you would not trust with the machines on it.
- The network wall stops a machine from reaching things, not from using its own allowed bandwidth. A machine with the internet can send and receive as much as the host's line allows.
- A machine can read split horizon names (a name that answers differently by who asks) through the host's resolver, since the host looks names up for it. Only the address is used to decide anything; the name is only shown.
- On a host shared by several people, a build of a private app is cached on that host (`/data/cache`) so the next machine opens faster. Anyone who can open a machine on that host could install that build. Do not put private builds on a host open to others.
- Development mode (`FRESHBOOT_DEV`) turns off sign in and makes everyone an admin, with only a log warning. It is for local work, never for a reachable server.
- System source downloads are checked against a checksum before use. Windows and the Android images have the checksum pinned in the catalog; Ubuntu and Fedora fetch a checksum list and verify its publisher GPG signature against a pinned key. Debian's cloud images publish only a checksum list over HTTPS with no GPG signature, so a Debian build trusts the TLS connection to cloud.debian.org for that list. QEMU and ffmpeg are built from pinned, checksummed source tarballs; base images are pinned by digest.

## The container

`docker/Dockerfile` makes the one image, `docker-bake.hcl` puts our QEMU and ffmpeg into it, and `scripts/build-image.sh` builds it. Machines need amd64. The arm64 image only has the server. `compose.yaml` is what people use.

`freshboot-start` is the first program. `FRESHBOOT_MODE` says what it runs: `all`, `server` for the web app alone, or `host` for one more host, which joins with `FRESHBOOT_SERVER` and `FRESHBOOT_JOIN_CODE`. After that it knows its server, so a newer image only needs the mode and the same volume.

- The host starts when the server answers. A part that crashes starts again after 1 to 30 seconds and the other one stays, so machines live on when the server crashes.
- When a part never worked, the container ends with the reason. That is so for a data folder that can't be written, or a database from a newer Freshboot.
- On stop the host ends first, so machines close and recordings are saved, then the server. Both together have 9.5 seconds, less than the 10 of Docker.
- `freshboot-start health` is the health check. It asks the server and looks if the host runs, whichever the mode has.
- Every line of the log starts with who wrote it: `start`, `server` or `host`.
- Without `/dev/kvm` everything but machines works, and the list of hosts says how to turn it on.

### Rights

It never needs `--privileged`, only `--device /dev/kvm`, and works with the default seccomp rules of Docker.

| Program           | User                    | Capabilities                                            |
| ----------------- | ----------------------- | ------------------------------------------------------- |
| `freshboot-start` | root                    | The ones of the host, and `SETPCAP` to give up the rest |
| Server            | 8400                    | None                                                    |
| `freshboot-host`  | root                    | `CHOWN DAC_OVERRIDE FOWNER KILL SETGID SETUID`          |
| QEMU, emulator    | one of its own, no name | None                                                    |

All but the first also can't get new rights (`no_new_privs`). The host opens `/dev/kvm` and hands it to QEMU, so it does not matter which group the device has. The emulator opens it itself and gets the group of the device.

Rootless Docker and rootless Podman work too. There the person who runs the container needs the right to use `/dev/kvm`. For Podman that is the group `kvm` and `--group-add keep-groups`. Docker has no such option, so the device itself has to be open to that user.

### Tests

`scripts/test-image.sh` uses the image like a person would: it makes the first account, opens a real machine, looks and types, checks rights and the wall, crashes each part, stops, and starts again as if QEMU was updated. CI does this for every change, scans the image with `scripts/scan-image.sh` and pushes it from `main` as `dev` and `dev-<commit>`. It never pushes `latest`.

## Releases

A person starts `.github/workflows/release.yml` with a version. It only goes on when every version number agrees (`scripts/release/check.mjs`), CI passed for the commit and the version is new. It builds the image for amd64 and arm64 with all parts from their source, scans it, uses it with a real machine and gathers the files of the release (`scripts/release/files.sh`): the command line tool for six systems, `compose.yaml` with the version, the SBOMs, the license texts (listed in `THIRD_PARTY.md`), the source of the GPL and LGPL programs and `SHA256SUMS`. GitHub attestations sign the files and the image.

A dry run, the default, ends there with everything as artifacts. A real run waits for a reviewer of the environment `release`, then `scripts/release/publish.sh` makes a draft release with every file, pushes the image with the version as its tag, publishes the release and moves `latest` last. Releases are immutable, so a fix is always a new version.

## Settings of the programs

| Variable                       | Default                                       | For                                                       |
| ------------------------------ | --------------------------------------------- | --------------------------------------------------------- |
| `FRESHBOOT_MODE`               | `all`                                         | What the container runs: `all`, `server` or `host`        |
| `FRESHBOOT_PORT`               | `8400`                                        | Port of the server                                        |
| `FRESHBOOT_BIND`               | `0.0.0.0`                                     | Address the server listens on                             |
| `FRESHBOOT_DATA`               | `/data`                                       | The folder above                                          |
| `FRESHBOOT_TRUST_PROXY`        | none                                          | Addresses and ranges of proxies, with commas between      |
| `FRESHBOOT_DEV`                | off                                           | Development only: everyone is an admin                    |
| `FRESHBOOT_IMAGE`              | `ghcr.io/freshboot/freshboot` of this version | Image in the commands for hosts                           |
| `FRESHBOOT_GITHUB_API`         | `https://api.github.com`                      | Where GitHub releases are read. Another one is for tests  |
| `FRESHBOOT_SERVER`             | `http://127.0.0.1:8400`                       | Where the host finds the server                           |
| `FRESHBOOT_JOIN_CODE`          | none                                          | Lets an extra host in, once                               |
| `FRESHBOOT_SERVER_FINGERPRINT` | none                                          | SHA-256 of a certificate of the server nobody else trusts |
| `FRESHBOOT_ALLOW_HTTP`         | off                                           | `true` lets an extra host use a plain HTTP address        |
| `FRESHBOOT_HOST_TOKEN_FILE`    | `/data/keys/host-token`                       | File with the token of the host beside the server         |
| `FRESHBOOT_FFMPEG`             | `ffmpeg`                                      | The ffmpeg for video, recordings and clips                |
| `FRESHBOOT_VIDEO_ENCODER`      | `software`                                    | Or `vaapi` or `nvenc`                                     |
| `FRESHBOOT_QEMU`               | `/opt/qemu`                                   | Folder of our QEMU                                        |
| `FRESHBOOT_HELPERS`            | beside the host program                       | Folder with the helpers for inside machines               |
| `FRESHBOOT_MEMORY_MB`          | what is free                                  | The most memory for all machines                          |
| `FRESHBOOT_SPARES`             | one for each Android                          | Unused machines to keep open: `android-17-phone=2`        |
| `FRESHBOOT_SERVER_LOST_AFTER`  | `10m`                                         | How long machines stay open without a server              |

`freshboot-host systems build debian-13` builds a system without a server, and `systems list` shows what is there. Only one host program can use a data folder at a time.

`freshboot-host check` says if this server can run machines: KVM, processor, memory, disk and QEMU, each with a plain answer. The same checks are in the hello. The host needs root, and other users have to be able to enter the data folder.

## The fake host

`freshboot-host --fake` needs no KVM. It has every system, opens machines in 200 ms (3 seconds for Android), draws a screen that shows the pointer and typed keys, beeps, runs a pretend terminal and makes artifacts. Everything but the machines is the real host, so the server, the UI and the browser tests can't tell. It says that it is fake in its facts, and the UI shows that.

With `--fake-empty` nothing is built yet, a build takes 20 seconds and the first one of Fedora fails.

To see the unhappy paths, put one of these in the name of the file you install: `slow`, `fail-install`, `wait-install`, `fail-launch`, `crash-later`, `no-window` or `fail-uninstall`. With `video` the app plays a film with sound. `go/internal/fake/host.go` has all of them.
