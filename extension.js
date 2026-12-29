import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const PERIOD = 30;
const LOW_SECONDS = 6;
const CLEAR_CLIPBOARD_MS = 30_000;
const COLORS = [
    '#1c71d8', '#2190a4', '#26a269', '#5e8c31', '#c88800', '#e66100', '#c01c28',
    '#d6336c', '#9141ac', '#4c55c9', '#865e3c', '#5e6b78', '#a0328c',
];

const secondsLeft = () => PERIOD - (Math.floor(Date.now() / 1000) % PERIOD);

function formatCode(code) {
    return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

function splitName(name) {
    const bare = name.replace(/^\d+\//, '');
    const i = bare.indexOf(':');
    return i > 0 ? [bare.slice(0, i), bare.slice(i + 1)] : [bare, ''];
}

function hashIndex(text) {
    let h = 0;
    for (const ch of text.toLowerCase())
        h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return h % COLORS.length;
}

function assignColors(entries) {
    const byIssuer = new Map();
    const used = new Set();
    for (const {name} of entries) {
        const issuer = splitName(name)[0].trim().toLowerCase();
        if (byIssuer.has(issuer))
            continue;
        let i = hashIndex(issuer);
        while (used.has(i) && used.size < COLORS.length)
            i = (i + 1) % COLORS.length;
        used.add(i);
        byIssuer.set(issuer, COLORS[i]);
    }
    return entries.map(({name}) => byIssuer.get(splitName(name)[0].trim().toLowerCase()));
}

function vbox(params = {}) {
    const box = new St.BoxLayout(params);
    if ('orientation' in box)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
    return box;
}

function isCancelled(e) {
    return e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

function friendlyError(stderr) {
    const s = stderr.toLowerCase();
    if (s.includes('no yubikey'))
        return 'Kein YubiKey eingesteckt';
    if (s.includes('multiple yubikey'))
        return 'Bitte nur einen YubiKey einstecken';
    if (s.includes('password'))
        return 'OATH-Passwort gesetzt – einmal „ykman oath access remember“ im Terminal ausführen';
    if (s.includes('timed out'))
        return 'Nicht angetippt – bitte nochmal versuchen';
    return stderr.trim().split('\n').pop() || 'Unbekannter Fehler';
}

function parseCodes(stdout) {
    const entries = [];
    for (const line of stdout.split('\n')) {
        if (!line.trim())
            continue;
        const m = line.match(/^(.*\S)\s{2,}(\S.*)$/);
        const name = m ? m[1] : line.trim();
        const value = m ? m[2].trim() : '';
        if (name.startsWith('_hidden:'))
            continue;
        entries.push({
            name,
            code: /^\d+$/.test(value) ? value : null,
            touch: value.includes('Touch'),
        });
    }
    return entries;
}

class Ykman {
    constructor() {
        this._cancellable = new Gio.Cancellable();
    }

    _binary() {
        const local = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'ykman']);
        return GLib.find_program_in_path('ykman') ??
            (GLib.file_test(local, GLib.FileTest.IS_EXECUTABLE) ? local : null);
    }

    async run(args) {
        const bin = this._binary();
        if (!bin)
            throw new Error('ykman nicht gefunden – „sudo dnf install yubikey-manager“');
        const proc = Gio.Subprocess.new([bin, ...args],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        const [stdout, stderr] = await proc.communicate_utf8_async(null, this._cancellable);
        if (!proc.get_successful())
            throw new Error(friendlyError(stderr ?? ''));
        return stdout ?? '';
    }

    cancel() {
        this._cancellable.cancel();
    }
}

const AccountItem = GObject.registerClass(
class AccountItem extends PopupMenu.PopupBaseMenuItem {
    _init(indicator, entry, color) {
        super._init({style_class: 'yubitotp-item'});
        if (PopupMenu.Ornament.HIDDEN !== undefined)
            this.setOrnament(PopupMenu.Ornament.HIDDEN);

        this._indicator = indicator;
        this.entry = entry;
        this.busy = false;
        this._dead = false;
        this.connect('destroy', () => (this._dead = true));

        const [issuer, account] = splitName(entry.name);

        const avatar = new St.Bin({
            style_class: 'yubitotp-avatar',
            style: `background-color: ${color};`,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Label({
                text: (issuer.charAt(0) || '?').toUpperCase(),
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });

        const texts = vbox({x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        texts.add_child(new St.Label({text: issuer, style_class: 'yubitotp-issuer'}));
        if (account && account.trim().toLowerCase() !== issuer.trim().toLowerCase()) {
            const accountLabel = new St.Label({text: account, style_class: 'yubitotp-account'});
            accountLabel.opacity = 170;
            texts.add_child(accountLabel);
        }

        this._code = new St.Label({style_class: 'yubitotp-code', y_align: Clutter.ActorAlign.CENTER});
        this._icon = new St.Icon({
            icon_name: 'edit-copy-symbolic',
            style_class: 'yubitotp-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._icon.opacity = 180;

        this.add_child(avatar);
        this.add_child(texts);
        this.add_child(this._code);
        this.add_child(this._icon);
        this.update();
    }

    _setCode(text, state = null) {
        if (this._dead)
            return;
        this._code.text = text;
        for (const s of ['copied', 'error'])
            this._code.remove_style_class_name(`yubitotp-${s}`);
        if (state === 'copied' || state === 'error')
            this._code.add_style_class_name(`yubitotp-${state}`);
        this._code.opacity = state === 'dim' ? 130 : 255;
    }

    update() {
        if (this._dead || this.busy)
            return;
        const {code, touch} = this.entry;
        if (code)
            this._setCode(formatCode(code));
        else
            this._setCode(touch ? 'antippen' : '••• •••', 'dim');
        this._icon.icon_name = 'edit-copy-symbolic';
    }

    setPending(text) {
        this.busy = true;
        this._setCode(text, 'dim');
    }

    setCopied(code) {
        this.busy = false;
        this._setCode(formatCode(code), 'copied');
        if (!this._dead)
            this._icon.icon_name = 'object-select-symbolic';
    }

    setError() {
        this.busy = false;
        this._setCode('Fehler', 'error');
    }

    activate(_event) {
        this._indicator.copyFrom(this);
    }
});

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'YubiKey TOTP');

        this._ykman = new Ykman();
        this._timeouts = new Set();
        this._items = [];
        this._pending = 0;
        this._refreshing = false;
        this._tickId = 0;
        this._lastLeft = 0;
        this._lastCopied = null;

        this.add_child(new St.Icon({
            icon_name: 'dialog-password-symbolic',
            style_class: 'system-status-icon',
        }));
        this.menu.box.add_style_class_name('yubitotp-menu');

        this._buildHeader();
        this._buildTimer();
        this._buildStatus();
        this._buildList();

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._onOpen();
            else
                this._onClose();
        });
        this.connect('destroy', () => this._onDestroy());
    }

    _addSection(actor) {
        const section = new PopupMenu.PopupMenuSection();
        section.actor.add_child(actor);
        this.menu.addMenuItem(section);
    }

    _buildHeader() {
        const box = new St.BoxLayout({style_class: 'yubitotp-header', x_expand: true});

        this._search = new St.Entry({
            style_class: 'yubitotp-search',
            hint_text: 'Suchen…',
            can_focus: true,
            x_expand: true,
        });
        const text = this._search.clutter_text;
        text.connect('text-changed', () => this._filter());
        text.connect('activate', () => {
            const first = this._items.find(it => it.visible);
            if (first)
                this.copyFrom(first);
        });
        text.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Down)
                return Clutter.EVENT_PROPAGATE;
            this._items.find(it => it.visible)?.grab_key_focus();
            return Clutter.EVENT_STOP;
        });

        const refresh = new St.Button({
            style_class: 'yubitotp-button',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 16}),
        });
        refresh.connect('clicked', () => this._refresh());

        box.add_child(this._search);
        box.add_child(refresh);
        this._addSection(box);
    }

    _buildTimer() {
        const box = new St.BoxLayout({style_class: 'yubitotp-timer', x_expand: true});
        this._track = new St.Widget({
            style_class: 'yubitotp-track',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            layout_manager: new Clutter.BinLayout(),
        });
        this._fill = new St.Widget({style_class: 'yubitotp-fill', x_expand: true, y_expand: true});
        this._fill.set_pivot_point(0, 0.5);
        this._fill.connect('notify::mapped', () => this._startBar());
        this._track.add_child(this._fill);

        this._seconds = new St.Label({style_class: 'yubitotp-seconds', y_align: Clutter.ActorAlign.CENTER});
        this._seconds.opacity = 170;

        box.add_child(this._track);
        box.add_child(this._seconds);
        this._addSection(box);
    }

    _buildStatus() {
        this._status = new St.Label({style_class: 'yubitotp-status', x_expand: true});
        this._status.clutter_text.line_wrap = true;
        this._status.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._status.opacity = 210;
        this._status.hide();
        this._addSection(this._status);
    }

    _buildList() {
        this._list = new PopupMenu.PopupMenuSection();
        const scroll = new St.ScrollView({
            style_class: 'yubitotp-scroll',
            overlay_scrollbars: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        if (scroll.set_child)
            scroll.set_child(this._list.actor);
        else
            scroll.add_actor(this._list.actor);
        this._addSection(scroll);
    }

    _setStatus(text) {
        this._status.text = text ?? '';
        this._status.visible = Boolean(text);
    }

    _addTimeout(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
    }

    _sleep(ms) {
        return new Promise(resolve => this._addTimeout(ms, resolve));
    }

    _onOpen() {
        this._search.text = '';
        this._lastLeft = 0;
        this._updateTimer();
        this._scheduleTick();
        this._addTimeout(0, () => {
            this._search.grab_key_focus();
            this._startBar();
        });
        this._refresh();
    }

    _onClose() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
    }

    _scheduleTick() {
        const ms = 1000 - (Date.now() % 1000) + 10;
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._tickId = 0;
            this._updateTimer();
            this._scheduleTick();
            return GLib.SOURCE_REMOVE;
        });
    }

    _startBar() {
        if (!this.menu?.isOpen || !this._fill.mapped)
            return;
        const remaining = PERIOD - (Date.now() / 1000) % PERIOD;
        this._fill.remove_all_transitions();
        this._fill.scale_x = remaining / PERIOD;
        this._fill.ease({
            scale_x: 0,
            duration: Math.round(remaining * 1000),
            mode: Clutter.AnimationMode.LINEAR,
        });
    }

    _updateTimer() {
        const left = secondsLeft();

        if (left > this._lastLeft && this._lastLeft !== 0) {
            this._startBar();
            this._refresh();
        }

        if (left <= LOW_SECONDS)
            this._fill.add_style_class_name('yubitotp-low');
        else
            this._fill.remove_style_class_name('yubitotp-low');

        this._seconds.text = `${left} s`;
        this._lastLeft = left;
    }

    async _refresh() {
        if (this._refreshing || this._pending > 0)
            return;
        this._refreshing = true;
        if (!this._items.length)
            this._setStatus('YubiKey wird gelesen…');
        try {
            const entries = parseCodes(await this._ykman.run(['oath', 'accounts', 'code']));
            this._render(entries);
            this._setStatus(entries.length ? null : 'Keine TOTP-Einträge auf dem YubiKey');
        } catch (e) {
            if (isCancelled(e))
                return;
            this._render([]);
            this._setStatus(e.message);
        } finally {
            this._refreshing = false;
        }
    }

    _render(entries) {
        const same = entries.length === this._items.length &&
            entries.every((e, i) => e.name === this._items[i].entry.name);

        if (same) {
            entries.forEach((e, i) => {
                const item = this._items[i];
                if (!item.busy) {
                    item.entry = e;
                    item.update();
                }
            });
        } else {
            this._list.removeAll();
            const colors = assignColors(entries);
            this._items = entries.map((e, i) => {
                const item = new AccountItem(this, e, colors[i]);
                this._list.addMenuItem(item);
                return item;
            });
        }
        this._filter();
    }

    _filter() {
        const q = this._search.text.trim().toLowerCase();
        for (const item of this._items)
            item.visible = !q || item.entry.name.toLowerCase().includes(q);
    }

    _copy(code) {
        const clipboard = St.Clipboard.get_default();
        clipboard.set_text(St.ClipboardType.CLIPBOARD, code);
        this._lastCopied = code;
        this._addTimeout(CLEAR_CLIPBOARD_MS, () => this._clearClipboard(code));
    }

    _clearClipboard(code) {
        const clipboard = St.Clipboard.get_default();
        clipboard.get_text(St.ClipboardType.CLIPBOARD, (_cb, text) => {
            if (text === code)
                clipboard.set_text(St.ClipboardType.CLIPBOARD, '');
        });
    }

    async copyFrom(item) {
        if (item.busy)
            return;

        let code = item.entry.code;
        if (!code || secondsLeft() <= 2) {
            item.setPending(!code && item.entry.touch ? 'antippen…' : '…');
            this._pending++;
            try {
                if (code)
                    await this._sleep(secondsLeft() * 1000 + 300);
                code = (await this._ykman.run(['oath', 'accounts', 'code', '-s', item.entry.name])).trim();
            } catch (e) {
                if (isCancelled(e))
                    return;
                item.setError();
                this._setStatus(e.message);
                this._addTimeout(3000, () => item.update());
                return;
            } finally {
                this._pending--;
            }
            item.entry.code = code;
        }

        this._copy(code);
        item.setCopied(code);
        this._addTimeout(2000, () => item.update());

        if (this.menu.isOpen)
            this._addTimeout(600, () => this.menu.close());
        else
            Main.notify('YubiKey TOTP', `Code für ${splitName(item.entry.name)[0]} kopiert`);
    }

    _onDestroy() {
        this._ykman.cancel();
        this._onClose();
        for (const id of this._timeouts)
            GLib.source_remove(id);
        this._timeouts.clear();
        if (this._lastCopied)
            this._clearClipboard(this._lastCopied);
    }
});

export default class YubiTotpExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._indicator = new Indicator();
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        Main.wm.addKeybinding('toggle-menu', this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._indicator?.menu.toggle());
    }

    disable() {
        Main.wm.removeKeybinding('toggle-menu');
        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }
}
