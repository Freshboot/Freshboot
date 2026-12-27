# Changelog

## 0.1.0

### Added

- Machines show their screen as sharp pictures in every browser, and as smooth H.264 video over HTTPS
- Sound from machines
- Recordings as MP4 with sound and the pointer, which still play when the server crashes in the middle
- Screenshots as PNG in full quality
- Clean machines start from a saved running system in a fraction of a second, and close without leaving anything behind
- A system is saved again on its own when the processor or QEMU changed, without installing it again
- Machines reach the internet, but not the server, the host, private networks or other machines unless an admin allows it
- Machines can be offline or on a slow 3G, 4G, bad Wi-Fi or satellite connection, changed while they run
- List of every connection a machine made or tried, with its name, size and why it was blocked
- API with an OpenAPI description at `/api/v1/openapi.json`
