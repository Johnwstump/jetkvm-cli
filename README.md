# kvm: shell control of the Lab JetKVM

`kvm` drives the Lab JetKVM's web UI (http://192.168.1.160) with Playwright and the installed Microsoft Edge, so the console can be watched and typed into from a shell on the Rig (BIOS work, a frozen boot, and so on).

## Usage

Run from `F:\KVM` (or put it on PATH). `kvm.cmd` just calls `node kvm.js`.

```
kvm login                  # opens a visible Edge window; you sign in yourself
kvm start                  # start the background daemon (headless Edge)
kvm status                 # logged in / at login page, video size, bytes sent, ATX LEDs if the panel is open
kvm shot [file]            # PNG of the video at native resolution; default shots\kvm-<time>.png
kvm key Delete             # send keys to the target
kvm key ArrowDown --repeat 5 --delay 150
kvm key Shift+Tab F10 Enter Escape + -
kvm type "some text"
kvm atx panel              # just open the ATX panel (no buttons pressed)
kvm atx power|reset|power-long   # ATX buttons; power-long holds Power 4 s (force off)
kvm buttons                # debug: list the UI's visible buttons (read-only)
kvm bios                   # ATX reset, Delete every 200 ms for 25 s, then a shot
kvm stop
```

Key names are Playwright's (`Delete`, `F10`, `Enter`, `ArrowDown`, `Escape`, `Tab`, `PageUp`, letters, digits, `+`, `-`), plus short aliases: `del esc up down left right pgup pgdn shift ctrl alt space`, and `plus`/`minus` for the numeric keypad. Combine with `+`, e.g. `Control+Alt+Delete`.

## The login step

The script never types the password and never automates the login form.
`kvm login` opens a normal Edge window on the KVM with the script's own profile (`F:\KVM\profile`); John signs in, and the command exits once the main KVM view (with its video element) has loaded.
The JetKVM's auth cookie is a session cookie, so the script also copies the cookies to `profile\kvm-cookies.json` and puts them back on every launch.
When the KVM session expires, `kvm status` shows the login page again: `kvm stop`, `kvm login`, `kvm start`.
The daemon and `kvm login` share the profile, so only one runs at a time.

## Design notes

- One daemon (`node kvm.js __daemon`, started by `kvm start`) holds one page open so the WebRTC stream stays up between commands. It listens on `127.0.0.1:47160` only (`KVM_PORT` to change) and runs commands one at a time; the client is the same script.
- Edge is used for its H.264 decoder (Playwright's bundled Chromium lacks it). Playwright was installed with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`. Headless works for the video; set `KVM_HEADED=1` before `kvm start` to watch it.
- Keys are real keyboard events sent into the page, which the JetKVM UI turns into USB HID reports. The script never clicks the video, since that would click the mouse on the target.
- `status` counts bytes sent on each WebRTC data channel (a wrapper on `RTCDataChannel.send`), so a key press can be confirmed as having left the browser.
- Screenshots draw the `<video>` frame to a canvas at its native size.
- `atx` opens the ATX Power Control extension (Extension, then Load if it is not already active) if its panel is not showing, then clicks its buttons. The daemon opens that panel at start so `status` can read the LEDs (icons: green = lit, grey = off).
- Log: `kvm.log`.

## No secrets

Nothing secret goes in this repo. The KVM password stays in John's password manager and his secrets folder; the script never reads it.
`profile/` (browser profile and session cookie), `shots/`, `node_modules/` and logs are gitignored.
