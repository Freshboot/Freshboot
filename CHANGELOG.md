# Changelog

## 0.1.0

### Added

- Machines show their screen as sharp pictures in every browser, and as smooth H.264 video over HTTPS
- Sound from machines
- Use machines in the browser with keyboard, mouse and touch, with an on screen keyboard on phones, full screen, zoom and a menu for keys like Ctrl+Alt+Del
- Type accents, emoji and other characters that are on no key, whatever keyboard layout the machine has
- Copy and paste text between your computer and a machine
- One person controls a machine and others watch. Whoever may can take over
- A machine's screen says when the picture is old, and connects again on its own
- Recordings as MP4 with sound and the pointer, which still play when the server crashes in the middle
- Screenshots as PNG in full quality
- Clean machines start from a saved running system in a fraction of a second, and close without leaving anything behind
- Every machine has its own name, id, random numbers, time and time zone
- Machines that don't fit wait in line with the reason, and start on their own when there is room
- Machines stay open for 10 minutes when the server is away, for example during an update
- Time limits and idle limits for machines, with a warning before they close
- `freshboot-host check` says in plain words if a server can run machines
- A system is saved again on its own when the processor or QEMU changed, without installing it again
- Machines reach the internet, but not the server, the host, private networks or other machines unless an admin allows it
- Machines can be offline or on a slow 3G, 4G, bad Wi-Fi or satellite connection, changed while they run
- List of every connection a machine made or tried, with its name, size and why it was blocked
- Accounts with the roles admin, member and viewer. The first account is the admin, others join with an invite link
- One time links to set a new password, also from the command line when nobody can sign in
- List of where you are signed in, with a way to end each session
- API keys with a role, an end date and allowed addresses
- Audit log of every change, which shows when somebody tampered with it
- API with an OpenAPI description at `/api/v1/openapi.json`
- Tests: open several systems at once, add more later, run the same again. A test stays with a timeline after its machines are closed
- Machines wait in line when there is no room and show their place and the reason
- Machines keep running when the server restarts
- Install files, open apps, run commands, type, click, copy files and take screenshots through the API
- Several people can watch one machine, one of them is in control and others can take over
- Limits for machines per person and in total, how long they run and when unused ones close
- Private tests that only their owner and admins see
- More than one host, each can be turned off or removed
- Dark and light themes that follow the system
- Web app with a sidebar of open tests and their machines, which can be resized and hidden, and fits a phone
- Find box (Ctrl or Cmd and K) for pages, tests, systems, settings and actions
- Every page has its own address, so reload and the back button keep your place
- Pages for the first account, sign in, invite links and new password links
- Settings for your profile, password, sessions and API keys, and for admins people, limits, network defaults and the audit log
- Accent color, density, font and your own theme
- The web app can be installed from the browser
- Add apps by dropping files, or from a direct link, a GitHub repo or release, or a web address
- Uploads go on where they were cut
- Name, version, icon and processor are read from Windows, Linux and Android packages
- Each system gets the file that fits it, with the reason, and your own pick is remembered for later builds
- Open a test from any build: every machine installs it and opens the app
- Install settings for each app and system: quiet or by hand, installer options, what to open and how long to wait
- Keep only the newest builds of an app, limit the room for apps and keep an app private
- GitHub token for private repos and higher limits, stored sealed
- Links to private addresses are refused unless an admin allows them
