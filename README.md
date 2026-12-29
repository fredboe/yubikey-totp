# YubiKey TOTP

GNOME Shell extension that shows the TOTP codes from your YubiKey in the top bar. One click copies a code. The interface is in German.

- Search, countdown bar and keyboard navigation
- `Super`+`Y` opens the menu
- Supports accounts that require touch
- Clears a copied code from the clipboard after 30 seconds

## Requirements

- GNOME Shell 45 to 51
- [`ykman`](https://github.com/Yubico/yubikey-manager), on Fedora: `sudo dnf install yubikey-manager`

If your YubiKey has an OATH password, run `ykman oath access remember` once.

## Installation

```sh
git clone https://github.com/fredboe/yubikey-totp.git ~/.local/share/gnome-shell/extensions/yubikey-totp@local
```

Log out and back in, then enable it:

```sh
gnome-extensions enable yubikey-totp@local
```

After changing the schema, run `glib-compile-schemas schemas/`.
