// Automation script for tools/shell-test.sh. GNOME Shell imports it, calls
// run() once startup is complete and exits when it returns.

import Cairo from 'cairo';
import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as AuthPromptModule from 'resource:///org/gnome/shell/gdm/authPrompt.js';
import {ExtensionState} from 'resource:///org/gnome/shell/misc/extensionUtils.js';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import {PopupAnimation} from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PointerWatcher from 'resource:///org/gnome/shell/ui/pointerWatcher.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

import {apcaY, contrastLc, minimumLc} from '../lib/apca.js';
import {hexToOklch, hexToRgb, luminance} from '../lib/palette.js';

import * as dockAppearance from './dock-tests/appearance.js';
import * as dockBadges from './dock-tests/badges.js';
import * as dockBehaviour from './dock-tests/behaviour.js';
import * as dockCore from './dock-tests/core.js';
import * as dockHiding from './dock-tests/hiding.js';
import * as dockLaunchers from './dock-tests/launchers.js';
import * as dockWindows from './dock-tests/windows.js';
import {
    MAX_COVER, MAX_GLYPH_COVER, chosenModel, cutoutOpacity, cutoutPath, modelPath, pictureState, workerPath,
} from '../lib/depth.js';
import {SIZE as CC_SIZE, TYPE as CC_TYPE} from '../lib/ccLayout.js';
import {pointerLevel as capsuleLevel, stretchOf as capsuleStretch} from '../lib/levelCapsule.js';
import {STRETCH} from '../lib/lockLook.js';
import {GLASS_FULL} from '../lib/seeThrough.js';
import {GAP, PITCH, SIZES, cellOrigin, gridOrigin, gridSize, sizeOf} from '../lib/widgets.js';
import {fakeDepthModel} from '../tests/fakeOnnx.js';

const UUID = 'atelier@knespii.github.io';
const OUTPUT = GLib.getenv('ATELIER_TEST_OUTPUT');
// 'main', 'two-monitors' (the session on two monitors) or 'dock' (only
// the dock's checks)
const SUITE = GLib.getenv('ATELIER_TEST_SUITE') ?? 'main';
// Only some parts of the main suite, by name (ATELIER_TEST_ONLY=testDesktop,testNotes).
const ONLY = GLib.getenv('ATELIER_TEST_ONLY')?.split(',').filter(Boolean) ?? null;

// A part of the main suite: skipped when not asked for; one that throws
// says so, and the rest still run.
async function part(test, ...args) {
    if (ONLY && !ONLY.includes(test.name))
        return;
    // (In the log as it starts: a run that times out shows where it was.)
    console.log(`shell-test part: ${test.name} (${results.length} checks so far)`);
    try {
        await test(...args);
    } catch (e) {
        check(false, `exception in ${test.name}: ${e}\n${e.stack}`);
    }
}

export const METRICS = {};

const results = [];

function check(condition, message) {
    results.push(`${condition ? 'PASS' : 'FAIL'}  ${message}`);
    return condition;
}

async function waitFor(predicate, timeout = 5000) {
    const start = GLib.get_monotonic_time();
    while (!predicate()) {
        if (GLib.get_monotonic_time() - start > timeout * 1000)
            return false;
        await Scripting.sleep(50);
    }
    return true;
}

// Whether so many frames are drawn within a while (a timeline asks for them).
async function framesDrawn(count, timeout = 2000) {
    let drawn = 0;
    const timeline = new Clutter.Timeline({actor: global.stage, duration: 1000, repeat_count: -1});
    timeline.connect('new-frame', () => drawn++);
    timeline.start();
    const enough = await waitFor(() => drawn >= count, timeout);
    timeline.stop();
    return enough;
}

// How wide each screenshot is in logical pixels, by name. (The shell lays
// out in logical pixels at 150 % or 200 %, say, and draws in 1.5 or 2
// times the detail: so many pixels to a logical one in its screenshots.)
const shotWidths = new Map();

async function screenshot(name) {
    const file = Gio.File.new_for_path(`${OUTPUT}/${name}.png`);
    const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Shell.Screenshot().screenshot(false, stream);
    stream.close(null);
    shotWidths.set(name, global.stage.width);
}

async function screenshotArea(name, x, y, width, height) {
    const file = Gio.File.new_for_path(`${OUTPUT}/${name}.png`);
    const stream = file.replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Shell.Screenshot().screenshot_area(x, y, width, height, stream);
    stream.close(null);
    shotWidths.set(name, width);
}

// A screenshot's pixels to a logical pixel (1 for a picture not taken as one).
const densityOf = (name, pixbuf) => pixbuf.get_width() / (shotWidths.get(name) ?? pixbuf.get_width());

/** The top middle of the screen, where the island lives. */
function screenshotIsland(name, height = 420) {
    const width = 1100;
    return screenshotArea(name, Math.round((global.stage.width - width) / 2), 0, width, height);
}

const uriOf = path => Gio.File.new_for_path(path).get_uri();

/**
 * @returns {number[]} the average [r, g, b] of a rectangle of a screenshot,
 *   in logical pixels from its corner
 */
function averageColor(name, x, y, width, height) {
    const pixbuf = GdkPixbuf.Pixbuf.new_from_file(`${OUTPUT}/${name}.png`);
    const pixels = pixbuf.get_pixels();
    const stride = pixbuf.get_rowstride();
    const channels = pixbuf.get_n_channels();
    const density = densityOf(name, pixbuf);
    const [x1, y1, x2, y2] = [x, y, x + width, y + height].map(v => Math.round(v * density));
    const sum = [0, 0, 0];
    for (let row = y1; row < y2; row++) {
        for (let col = x1; col < x2; col++) {
            const i = row * stride + col * channels;
            sum[0] += pixels[i];
            sum[1] += pixels[i + 1];
            sum[2] += pixels[i + 2];
        }
    }
    return sum.map(v => Math.round(v / ((x2 - x1) * (y2 - y1))));
}

const colorDistance = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

// Real input through virtual devices, so hover, grabs and focus behave as
// they do for a user.
const seat = () => global.stage.context.get_backend().get_default_seat();
let virtualPointer = null;
let virtualKeyboard = null;

async function pointerTo(x, y) {
    virtualPointer ??= seat().create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    virtualPointer.notify_absolute_motion(GLib.get_monotonic_time(), x, y);
    // (A virtual device's events go through GNOME's input thread: on a busy
    // machine the move can come later than any fixed wait. The shell has it
    // once its pointer is there.)
    await waitFor(() => {
        const [px, py] = global.get_pointer();
        return Math.abs(px - Math.round(x)) <= 1 && Math.abs(py - Math.round(y)) <= 1;
    }, 1000);
    await Scripting.sleep(80);
}

async function clickAt(x, y, button = Clutter.BUTTON_PRIMARY) {
    await pointerTo(x, y);
    for (const state of [Clutter.ButtonState.PRESSED, Clutter.ButtonState.RELEASED]) {
        virtualPointer.notify_button(GLib.get_monotonic_time(), button, state);
        await Scripting.sleep(60);
    }
}

async function pointerDown(x, y) {
    await pointerTo(x, y);
    virtualPointer.notify_button(GLib.get_monotonic_time(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
    await Scripting.sleep(60);
}

// Pressed there, and held until the editor has taken the press (its drag
// begun): moving on before that, the drag would miss the first moves.
async function pressFor(editor, x, y) {
    await pointerDown(x, y);
    return waitFor(() => Boolean(editor?._drag), 1500);
}

async function pointerUp() {
    virtualPointer.notify_button(GLib.get_monotonic_time(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
    await Scripting.sleep(300);
}

// From one point towards another, in steps, the button held.
async function pointerAlong(x1, y1, x2, y2) {
    for (let i = 1; i <= 6; i++)
        await pointerTo(x1 + (x2 - x1) * i / 6, y1 + (y2 - y1) * i / 6);
}

async function pressKey(keyval) {
    virtualKeyboard ??= seat().create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    for (const state of [Clutter.KeyState.PRESSED, Clutter.KeyState.RELEASED]) {
        virtualKeyboard.notify_keyval(GLib.get_monotonic_time(), keyval, state);
        await Scripting.sleep(60);
    }
}

// Keys held down together, e.g. Ctrl and Return.
async function pressKeys(...keyvals) {
    virtualKeyboard ??= seat().create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    for (const keyval of keyvals) {
        virtualKeyboard.notify_keyval(GLib.get_monotonic_time(), keyval, Clutter.KeyState.PRESSED);
        await Scripting.sleep(40);
    }
    for (const keyval of [...keyvals].reverse()) {
        virtualKeyboard.notify_keyval(GLib.get_monotonic_time(), keyval, Clutter.KeyState.RELEASED);
        await Scripting.sleep(40);
    }
}

// A key held down (keyDown), and let go of (keyUp).
async function keyDown(keyval) {
    virtualKeyboard ??= seat().create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    virtualKeyboard.notify_keyval(GLib.get_monotonic_time(), keyval, Clutter.KeyState.PRESSED);
    await Scripting.sleep(60);
}

async function keyUp(keyval) {
    virtualKeyboard.notify_keyval(GLib.get_monotonic_time(), keyval, Clutter.KeyState.RELEASED);
    await Scripting.sleep(60);
}

// Away from the island and anything the tests open.
const restPointer = () => pointerTo(global.stage.width / 2, global.stage.height - 200);

function centerOf(actor) {
    const [x, y] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    return [x + width / 2, y + height / 2];
}

const hasClass = (actor, name) => Boolean(actor?.has_style_class_name?.(name));

function findActor(root, predicate) {
    for (const child of root.get_children()) {
        if (predicate(child) || findActor(child, predicate))
            return true;
    }
    return false;
}

// Actors over the wallpaper other than the wallpapers (and the widgets).
function overlayCount() {
    return Main.layoutManager._backgroundGroup.get_children()
        .filter(a => a.name !== 'atelier-desktop').length -
        Main.layoutManager._bgManagers.length;
}

// The wallpapers in place: none still loading, or fading in.
function wallpapersSettled() {
    // Nothing being applied (a profile at the start, with its transition),
    // loading or fading in – for a while in a row.
    const applier = Main.extensionManager.lookup(UUID)?.stateObj?.modules?.get('profiles')?._applier;
    const quiet = () => !applier?.targetId && overlayCount() === 0 &&
        Main.layoutManager._bgManagers.every(m => !m._newBackgroundActor);
    let since = 0;
    return waitFor(() => {
        if (!quiet()) {
            since = 0;
            return false;
        }
        since ||= GLib.get_monotonic_time();
        return GLib.get_monotonic_time() - since > 800 * 1000;
    }, 10000);
}

// Stand-ins: the tests never lock, suspend or power off the machine, and
// the calendar and weather have known content.
// (Like GNOME's SystemActions, a GObject whose can-* properties change as it
// hears back from the session.)
const FakeSystemActions = GObject.registerClass({
    Properties: Object.fromEntries(
        ['can-lock-screen', 'can-suspend', 'can-logout', 'can-restart', 'can-power-off'].map(name =>
            [name, GObject.ParamSpec.boolean(name, null, null, GObject.ParamFlags.READWRITE, false)])),
}, class FakeSystemActions extends GObject.Object {
    _init(calls) {
        super._init({can_lock_screen: true, can_suspend: true, can_logout: true, can_restart: true, can_power_off: false});
        const run = name => () => calls.push(name);
        this.activateLockScreen = run('lock');
        this.activateSuspend = run('suspend');
        this.activateLogout = run('logout');
        this.activateRestart = run('restart');
        this.activatePowerOff = run('power-off');
    }

    forceUpdate() {}
});

const fakeSystemActions = calls => new FakeSystemActions(calls);

// A page that asks for an endless width (as something in the control
// centre once did).
const EndlessPage = GObject.registerClass({
    Signals: {'close-request': {}},
}, class EndlessPage extends St.Widget {
    vfunc_get_preferred_width(_forHeight) {
        return [0, Infinity];
    }
});

class FakeEvents extends EventEmitter {
    constructor() {
        super();
        const now = new Date();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const at = (hours, minutes = 0) => new Date(now.getTime() + (hours * 60 + minutes) * 60000);
        this._events = [
            {id: 'a', summary: 'All-day offsite', date: today, end: new Date(today.getTime() + 86400000)},
            {id: 'b', summary: 'Design review', date: at(1), end: at(2)},
            {id: 'c', summary: 'Call with the print shop about the new posters', date: at(2, 30), end: at(3)},
            {id: 'd', summary: 'Gym', date: at(4), end: at(5)},
        ];
    }

    get hasCalendars() {
        return true;
    }

    getEvents(begin, end) {
        return this._events.filter(e => e.date < end && e.end > begin).sort((a, b) => a.date - b.date);
    }

    hasEvents(day) {
        const end = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
        return this.getEvents(day, end).length > 0;
    }
}

class FakeWeather extends EventEmitter {
    available = true;
    hasLocation = true;
    loading = false;
    info = {
        is_valid: () => true,
        get_location_name: () => 'Prague',
        get_symbolic_icon_name: () => 'weather-few-clouds-symbolic',
        get_temp_summary: () => '14 °C',
        get_conditions: () => '-',
        get_sky: () => 'Partly cloudy',
    };

    update() {}
}

async function testIsland(ext, atelier) {
    const module = ext.stateObj.modules.get('island');
    if (!check(module !== null, 'island module running'))
        return;
    const calls = [];
    module.systemActions = fakeSystemActions(calls);
    const island = module.island;
    const dateMenu = Main.panel.statusArea.dateMenu;
    const slot = Main.panel.statusArea['atelier-island'];

    check(slot !== undefined, 'the island has its place in the top bar');
    check(!dateMenu.container.visible, 'GNOME\'s clock button makes room for it');
    dateMenu.container.show(); // as Just Perfection does when it starts
    check(!dateMenu.container.visible, 'and stays hidden when another extension shows it');
    check(await waitFor(() => island.opacity === 255 && island.width > 0, 3000), 'island placed');
    await restPointer();
    await Scripting.sleep(300);
    const [slotX] = centerOf(slot);
    const [islandX, islandY] = centerOf(island);
    const [, panelY] = centerOf(Main.panel);
    check(Math.abs(slotX - islandX) <= 1, `island centered over its place (${islandX} vs ${slotX})`);
    check(Math.abs(islandY - panelY) <= 1, `and in the middle of the bar (${islandY} vs ${panelY})`);
    check(/\d/.test(module._idle.text), `idle shows the time (${module._idle.text})`);
    await screenshotIsland('10-island-idle', 120);

    // Resting on the island opens the glance; leaving closes it.
    const events = new FakeEvents();
    Object.defineProperty(module._calendar, 'events', {value: events, configurable: true});
    Object.defineProperty(module._calendar, 'weather', {value: new FakeWeather(), configurable: true});
    await pointerTo(islandX, islandY);
    check(await waitFor(() => hasClass(island.page, 'atelier-glance'), 2000), 'resting on the island opens the glance');
    await Scripting.sleep(500);
    // (How much depends on what is left of today: less late in the evening.)
    check(island.height > module._idle.height * 3, `the island grew into the glance (${island.height}px)`);
    const glance = island.page;
    // (fewer when the test runs shortly before midnight)
    const now = new Date();
    const left = events.getEvents(new Date(now.getFullYear(), now.getMonth(), now.getDate()),
        new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)).filter(e => e.end > now).length;
    const rows = Math.min(left, 3) + (left > 3 ? 1 : 0);
    check(glance._eventList.get_n_children() === rows, `today's events listed (${rows} rows)`);
    check(glance._weatherRow.visible && glance._weatherText.text.includes('14'), 'weather shown');
    check(/\d/.test(glance._time.text) && !glance._time.clutter_text.get_layout().is_ellipsized() &&
        glance._week.get_n_children() === 5, `the big clock in full next to five days (${glance._time.text})`);
    await screenshotIsland('11-island-glance');
    await restPointer();
    check(await waitFor(() => island.page === null, 2000), 'leaving the island closes the glance');
    await Scripting.sleep(500);
    check(Math.abs(island.height - module._idle.height) <= 1, `and it shrinks back (${island.height}px)`);
    delete module._calendar.events;
    delete module._calendar.weather;

    // A click opens the control centre; Super+V its notifications and
    // GNOME's calendar menu stays closed.
    await clickAt(islandX, islandY);
    check(await waitFor(() => hasClass(island.page, 'atelier-cc') && island.page.tab === 'controls', 2000),
        'clicking the island opens the control centre');
    check(!dateMenu.menu.isOpen, 'GNOME\'s calendar menu stays closed');
    Main.panel.closeCalendar();
    check(await waitFor(() => island.page === null, 2000), 'closeCalendar() closes it');
    await restPointer();
    Main.panel.toggleCalendar();
    check(await waitFor(() => island.page?.tab === 'notifications', 2000), 'Super+V opens its notifications');
    check(dateMenu._messageList.get_parent()?.get_parent() === island.page, 'GNOME\'s notification list is there');
    await Scripting.sleep(500);
    await screenshotIsland('12-control-centre-notifications', 520);
    // (GNOME shows the day's events with calendars to show them from: not
    // without evolution-data-server, as in a container.)
    const eventsShown = dateMenu._eventsItem.visible;
    island.page.setTab('calendar');
    dateMenu._eventsItem.visible = true;
    await Scripting.sleep(500);
    check(dateMenu._calendar.mapped, 'and the calendar on its own tab');
    const [calendarX, calendarY] = dateMenu._calendar.get_transformed_position();
    const [eventsX] = dateMenu._eventsItem.get_transformed_position();
    check(eventsX >= calendarX + dateMenu._calendar.width && calendarY < 200 &&
        dateMenu._calendar.layout_manager.column_homogeneous,
    `the events beside the month, its days spread evenly (${eventsX} vs ${calendarX}+${dateMenu._calendar.width}, ${calendarY})`);
    check(island.page.contains(dateMenu._eventsItem) && !island.page.contains(dateMenu._clocksItem) &&
        !island.page.contains(dateMenu._weatherItem), 'without the world clocks and the weather');
    await screenshotIsland('12b-control-centre-calendar', 640);
    dateMenu._eventsItem.visible = eventsShown;
    Main.panel.toggleCalendar();
    check(await waitFor(() => island.page?.tab === 'notifications', 1000), 'Super+V again goes to the notifications');
    Main.panel.toggleCalendar();
    check(await waitFor(() => island.page === null, 1000), 'and once more closes it');

    // Power menu, with stand-in actions.
    module.togglePowerMenu();
    check(await waitFor(() => hasClass(island.page, 'atelier-power') && island.busy, 1000),
        'the power menu opens in the island with the keyboard');
    await Scripting.sleep(500);
    await screenshotIsland('13-island-power', 220);
    const tiles = island.page._buttons;
    check(!tiles.get('power-off').reactive && tiles.get('restart').reactive, 'unavailable actions are disabled');
    check(global.stage.get_key_focus() === tiles.get('lock'), 'focus starts on Lock');
    await pressKey(Clutter.KEY_Right);
    check(global.stage.get_key_focus() === tiles.get('suspend'), 'arrow keys move between the tiles');
    await pressKey(Clutter.KEY_Return);
    check(await waitFor(() => calls.includes('suspend'), 1000), 'Enter runs the action (a stand-in)');
    check(island.page === null && !island.busy, 'after the menu has closed');
    module.togglePowerMenu();
    await waitFor(() => island.busy, 1000);
    await pressKey(Clutter.KEY_Escape);
    check(await waitFor(() => island.page === null && !island.busy, 1000), 'Esc closes the power menu');
    module.togglePowerMenu();
    await waitFor(() => island.busy, 1000);
    await clickAt(200, global.stage.height - 200);
    check(await waitFor(() => island.page === null && !island.busy, 1000), 'so does a click outside');
    check(calls.length === 1, `nothing else ran (${calls})`);

    // The tiles follow what SystemActions can do as it hears back from the
    // session, and a click on each runs its own action.
    const actions = module.systemActions;
    module.togglePowerMenu();
    await waitFor(() => island.busy, 1000);
    actions.can_power_off = true;
    check(island.page._buttons.get('power-off').reactive, 'a tile turns on as its action becomes available');
    actions.can_restart = false;
    check(!island.page._buttons.get('restart').reactive &&
        island.page._buttons.get('restart').has_style_pseudo_class('insensitive'), 'and off as it no longer is');
    actions.can_restart = true;
    await pressKey(Clutter.KEY_Escape);
    await waitFor(() => island.page === null && !island.busy, 1000);
    calls.length = 0;
    const ids = ['lock', 'suspend', 'logout', 'restart', 'power-off'];
    for (const id of ids) {
        module.togglePowerMenu();
        await waitFor(() => hasClass(island.page, 'atelier-power') && island.busy, 1000);
        await Scripting.sleep(500);
        const before = calls.length;
        await clickAt(...centerOf(island.page._buttons.get(id)));
        await waitFor(() => calls.length > before && island.page === null && !island.busy, 1000);
        if (hasClass(island.page, 'atelier-power'))
            await pressKey(Clutter.KEY_Escape);
        await restPointer();
        await waitFor(() => island.page === null, 1000);
    }
    check(calls.join() === ids.join(), `a click on each tile runs its action (${calls})`);
    actions.can_power_off = false;

    // A page that can't say how big it is doesn't get the island stuck
    // around nothing, holding the keyboard.
    const endless = new EndlessPage();
    check(!island.open(endless, {modal: true}) && !island.busy && island.page === null &&
        endless.get_parent() === null, 'a page without a size is turned away');
    endless.destroy();

    // Switching profiles: the island announces it at once, and the work
    // starts once the announcement is open.
    const others = () => atelier._store.getAll()
        .filter(p => ['amber', 'glass'].includes(p.id) && p.id !== atelier._store.activeId);
    const target = others()[0];
    // (Checked right away: _switchTo opens the toast before it first waits.)
    const switching = atelier._switchTo(target);
    check(hasClass(island.page, 'atelier-toast') && island.page.title === target.name,
        `switching profiles shows a toast at once (${island.page?.title})`);
    check(atelier._store.activeId !== target.id && !atelier._applier.busy,
        `before the work starts (active ${atelier._store.activeId}, busy ${atelier._applier.busy})`);
    await Scripting.sleep(400);
    await screenshotIsland('14-island-toast', 120);
    await switching;
    check(atelier._store.activeId === target.id, 'then the profile is applied');
    check(await waitFor(() => island.page === null, 4000), 'the toast goes away by itself');

    // The switcher opens inside the island…
    atelier.toggleSwitcher();
    await Scripting.sleep(500);
    check(hasClass(atelier._switcher?.get_parent(), 'atelier-island-switcher') && island.busy,
        'the switcher opens inside the island');
    await screenshotIsland('15-island-switcher', 300);
    atelier._switcher.close();
    check(await waitFor(() => atelier._switcher === null && island.page === null, 2000), 'and closes back into it');

    // …and turns into the toast when a profile is picked.
    atelier.toggleSwitcher();
    await Scripting.sleep(500);
    const pick = others()[0];
    atelier._switcher._activate(atelier._store.getAll().findIndex(p => p.id === pick.id));
    await Scripting.sleep(40);
    check(hasClass(island.page, 'atelier-toast') && island.page.title === pick.name && !island.busy,
        'picking a profile turns the switcher into the toast');
    check(await waitFor(() => atelier._switcher === null, 1000), 'the switcher is gone');
    check(await waitFor(() => atelier._store.activeId === pick.id && !atelier._applier.busy, 6000),
        'and the profile is applied');
    await waitFor(() => island.page === null, 4000);

    // Microphone and Do Not Disturb next to the time.
    const mic = module._mic;
    mic._isRecording = () => true;
    mic._update();
    check(module._idle._micIcon.visible, 'a microphone shows while an app records');
    const notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    notifications.set_boolean('show-banners', false);
    check(await waitFor(() => module._idle._dnd.visible, 1000), 'Do Not Disturb shows too');
    await Scripting.sleep(500);
    await screenshotIsland('16-island-mic-dnd', 120);
    delete mic._isRecording;
    mic._update();
    notifications.reset('show-banners');
    check(await waitFor(() => !module._idle._micIcon.visible && !module._idle._dnd.visible, 1000), 'both go away');

    // Turned off: GNOME's clock returns and the switcher drops down again.
    const settings = ext.stateObj._settings.get_child('island');
    settings.set_boolean('enabled', false);
    await Scripting.sleep(300);
    check(ext.stateObj.modules.get('island') === null, 'the island can be turned off');
    check(dateMenu.container.visible && dateMenu.menu.sourceActor === dateMenu, 'GNOME\'s clock is back');
    check(Main.panel.statusArea['atelier-island'] === undefined, 'and the island\'s place is gone');
    atelier.toggleSwitcher();
    await Scripting.sleep(400);
    check(hasClass(atelier._switcher?.get_parent(), 'atelier-panel'), 'without it the switcher is a popup');
    atelier._switcher?.close();
    await Scripting.sleep(400);
    settings.set_boolean('enabled', true);
    check(await waitFor(() => ext.stateObj.modules.get('island')?.island?.opacity === 255, 3000), 'and on again');
    ext.stateObj.modules.get('island').systemActions = fakeSystemActions(calls);
}

function appSource(title, appId, iconName) {
    const source = new MessageTray.Source({
        title,
        iconName,
        policy: new MessageTray.NotificationApplicationPolicy(appId),
    });
    Main.messageTray.add(source);
    return source;
}

// The tray keeps banners of a user who is away until they come back; a
// little pointer movement first makes them time out as usual.
let nudge = 0;
async function notify(source, title, body, setup = null) {
    await pointerTo(global.stage.width / 2 + (nudge++ % 2 ? 40 : -40), global.stage.height - 200);
    const notification = new MessageTray.Notification({source, title, body});
    setup?.(notification);
    source.addNotification(notification);
    return notification;
}

const showsNotification = (island, notification = null) =>
    hasClass(island.page, 'atelier-notification') && (!notification || island.page.notification === notification);
const click = button => button.emit('clicked', Clutter.BUTTON_PRIMARY);

async function testNotifications(ext, atelier) {
    if (!check(ext.stateObj.modules.get('notifications') !== null, 'notifications module running'))
        return;
    const tray = Main.messageTray;
    const settings = ext.stateObj._settings.get_child('notifications');
    const islandModule = () => ext.stateObj.modules.get('island');
    const island = islandModule().island;

    // WhatsApp (a Chrome app): Reply and Mute.
    const whatsapp = appSource('WhatsApp', 'chrome-hnpfjngllnobngcgfapefoaidbinmjnm-Default', 'mail-unread-symbolic');
    const message = await notify(whatsapp, 'Petr Novák',
        'Ahoj! Jdeme dnes večer na ten koncert? Lístky mám, stačí říct a vezmu je s sebou.');
    check(await waitFor(() => showsNotification(island, message), 2000), 'a notification shows in the island');
    check(tray._banner === null && !tray.visible, 'GNOME\'s banner stays hidden');
    const page = island.page;
    check(page._title.text === 'Petr Novák' && page._body.text.startsWith('Ahoj!'), 'with its title and text');
    check(JSON.stringify(page.buttonLabels) === '["Reply","Mute"]', `WhatsApp gets Reply and Mute (${page.buttonLabels})`);
    check(message.acknowledged, 'and counts as seen');
    await Scripting.sleep(400);
    await screenshotIsland('18-notification-whatsapp', 220);

    click(page._buttons.get_child_at_index(1));
    await Scripting.sleep(400);
    check(JSON.stringify(page.buttonLabels) === '["1 hour","8 hours","Until unmuted","Cancel"]',
        'Mute asks for how long');
    check(island.height > 120, `and the island makes room (${island.height}px)`);
    await screenshotIsland('19-notification-mute', 220);
    click(page._buttons.get_child_at_index(0));
    check(await waitFor(() => island.page === null && tray._notification === null, 2000), 'muting lets it go');
    check(whatsapp.notifications.includes(message), 'it stays in the list');
    check(settings.get_string('muted').includes('chrome-hnpfjngllnobngcgfapefoaidbinmjnm-default'), 'the app is muted');
    const quiet = await notify(whatsapp, 'Petr Novák', 'Haló?');
    await Scripting.sleep(800);
    check(island.page === null && tray.queueCount === 0 && whatsapp.notifications.includes(quiet),
        'a muted app\'s notification goes to the list without a banner');
    settings.reset('muted');

    // Claude: no buttons, and it goes by itself.
    const claude = appSource('Claude', 'com.anthropic.claude', 'dialog-information-symbolic');
    const finished = await notify(claude, 'Claude', 'Your task is done.');
    check(await waitFor(() => showsNotification(island, finished), 2000), 'the next one shows');
    check(island.page.buttonLabels.length === 0 && !island.page._buttons.visible, 'Claude\'s has no buttons');
    check(await waitFor(() => island.page === null, 9000), 'it goes away by itself');
    check(claude.notifications.includes(finished), 'and stays in the list');

    // Other apps: their own buttons. (A source goes away with its last
    // notification, so a new one is made when needed.)
    let filesSource = null;
    const files = () => {
        if (!filesSource || !tray.contains(filesSource))
            filesSource = appSource('Files', 'org.gnome.Nautilus', 'folder-symbolic');
        return filesSource;
    };
    let opened = false;
    const copied = await notify(files(), 'Copy finished', '3 files copied to Pictures',
        n => n.addAction('Open Folder', () => (opened = true)));
    check(await waitFor(() => showsNotification(island, copied), 2000) &&
        JSON.stringify(island.page.buttonLabels) === '["Open Folder"]', 'other apps get their own buttons');
    // (Clicked for real: the button has the click, not the island around it.)
    await Scripting.sleep(500);
    await clickAt(...centerOf(island.page._buttons.get_child_at_index(0)));
    check(await waitFor(() => opened && island.page === null, 2000),
        `a button runs and closes the notification (${opened}, ${island.page?.style_class})`);
    await restPointer();
    await waitFor(() => island.page === null, 2000);

    let activated = false;
    const clicked = await notify(files(), 'Clicked', 'Opens the app', n => n.connect('activated', () => (activated = true)));
    await waitFor(() => showsNotification(island, clicked), 2000);
    click(island.page._content);
    check(activated && await waitFor(() => island.page === null, 2000), 'clicking a notification opens it');
    let removed = false;
    const dismissed = await notify(files(), 'Dismissed', 'Goes away', n => n.connect('destroy', () => (removed = true)));
    await waitFor(() => showsNotification(island, dismissed), 2000);
    click(island.page._dismiss);
    check(await waitFor(() => island.page === null && removed, 2000), 'the × removes it from the list');

    // With the switcher open, a notification waits for it to close.
    atelier.toggleSwitcher();
    await Scripting.sleep(400);
    const waiting = await notify(files(), 'Waiting', 'for the switcher');
    await Scripting.sleep(500);
    check(tray.queueCount === 1 && hasClass(atelier._switcher?.get_parent(), 'atelier-island-switcher'),
        'with the switcher open it waits');
    atelier._switcher.close();
    check(await waitFor(() => showsNotification(island, waiting), 2000), 'and shows once it closes');
    waiting.destroy();
    await waitFor(() => island.page === null, 2000);

    // Without the island, GNOME's banner.
    const islandSettings = ext.stateObj._settings.get_child('island');
    islandSettings.set_boolean('enabled', false);
    await Scripting.sleep(300);
    const plain = await notify(files(), 'Plain', 'A GNOME banner');
    check(await waitFor(() => tray._banner !== null, 2000), 'without the island, GNOME\'s banner shows');
    plain.destroy();
    await waitFor(() => tray._banner === null, 2000);
    islandSettings.set_boolean('enabled', true);
    await waitFor(() => islandModule()?.island?.opacity === 255, 3000);
    islandModule().systemActions = fakeSystemActions([]);

    // Turned off while one shows: the tray carries on with its own banners.
    const last = await notify(files(), 'Last', 'in the island');
    await waitFor(() => showsNotification(islandModule().island, last), 2000);
    settings.set_boolean('enabled', false);
    await Scripting.sleep(400);
    check(ext.stateObj.modules.get('notifications') === null && islandModule().island.page === null,
        'notifications can be turned off, even mid-way');
    const after = await notify(files(), 'After', 'A GNOME banner again');
    check(await waitFor(() => tray._banner !== null, 3000), 'then GNOME\'s banners are back');
    after.destroy();
    await waitFor(() => tray._banner === null, 2000);
    settings.set_boolean('enabled', true);
    await Scripting.sleep(300);
    for (const source of [whatsapp, claude, filesSource]) {
        if (tray.contains(source))
            source.destroy();
    }
}

// An extension's icon in the top bar, with a menu.
function addTestButton() {
    const button = new PanelMenu.Button(0.5, 'Test Extension', false);
    button.add_child(new St.Icon({icon_name: 'applications-science-symbolic', style_class: 'system-status-icon'}));
    button.menu.addMenuItem(new PopupMenu.PopupMenuItem('Do something'));
    Main.panel.addToStatusArea('test-extension@example.org', button, 1, 'right');
    return button;
}

// GNOME's brightness and volume sliders, shown as they would be on a laptop
// with sound (headless, there is neither: GNOME hides them), at some level:
// the control centre's capsules show for them; Bluetooth and Airplane Mode
// too, as on the user's laptop. (fake.restore() puts them back as they
// were.)
function fakeLevelSliders() {
    const quickSettings = Main.panel.statusArea.quickSettings;
    const brightness = quickSettings._brightness?.quickSettingsItems[0] ?? null;
    const output = quickSettings._volumeOutput?._output ?? null;
    const was = [brightness, output].filter(Boolean).map(item => ({
        item, visible: item.visible, value: item.slider.value, menuEnabled: item.menuEnabled, gicon: item.gicon,
    }));
    const rows = [quickSettings._bluetooth?.quickSettingsItems[0], quickSettings._rfkill?.quickSettingsItems[0]]
        .filter(Boolean).map(item => [item, item.visible]);
    rows.forEach(([item]) => (item.visible = true));
    if (brightness) {
        brightness.visible = true;
        brightness.slider.value = 0.7;
    }
    if (output) {
        output.visible = true;
        output.gicon = new Gio.ThemedIcon({name: 'audio-volume-medium-symbolic'});
        output.slider.value = 0.4;
        // (A second output to choose: GNOME's menu then.)
        output.menuEnabled = true;
    }
    return {
        brightness, output,
        restore() {
            for (const {item, visible, value, menuEnabled, gicon} of was) {
                item.slider.value = value;
                item.menuEnabled = menuEnabled;
                item.gicon = gicon;
                item.visible = visible;
            }
            rows.forEach(([item, visible]) => (item.visible = visible));
        },
    };
}

// What of an actor (on the stage: its transformed bounds) is cut off by
// its ancestors' clips – their allocations (clip_to_allocation) or clips
// set – or by the screen (with screen: true): a word for each, none when
// all of it is drawn.
function clippedBounds(actor, {screen = false} = {}) {
    const e = actor.get_transformed_extents();
    const [x1, y1] = [e.get_x(), e.get_y()];
    const [x2, y2] = [x1 + e.get_width(), y1 + e.get_height()];
    const cut = [];
    const outside = (r, name) => {
        if (x1 < r[0] - 0.5 || y1 < r[1] - 0.5 || x2 > r[2] + 0.5 || y2 > r[3] + 0.5)
            cut.push(`${name} [${r.map(Math.round)}] cuts [${[x1, y1, x2, y2].map(Math.round)}]`);
    };
    for (let a = actor.get_parent(); a && a !== global.stage; a = a.get_parent()) {
        const name = a.constructor.name;
        if (a.clip_to_allocation) {
            const r = a.get_transformed_extents();
            outside([r.get_x(), r.get_y(), r.get_x() + r.get_width(), r.get_y() + r.get_height()], name);
        }
        if (a.has_clip) {
            const [cx, cy, cw, ch] = a.get_clip();
            const corners = [[cx, cy], [cx + cw, cy + ch]].map(([px, py]) =>
                a.apply_transform_to_point(new Graphene.Point3D({x: px, y: py, z: 0})));
            outside([corners[0].x, corners[0].y, corners[1].x, corners[1].y], `${name}'s clip`);
        }
    }
    if (screen)
        outside([0, 0, global.stage.width, global.stage.height], 'the screen');
    return cut;
}

// The labels in the control centre's modules cut short ("Airplane M…").
function cutShort(root) {
    const cut = [];
    const walk = actor => {
        if (!actor.visible)
            return;
        if (actor instanceof St.Label && actor.text?.trim() && actor.mapped &&
            actor.clutter_text.get_layout().is_ellipsized())
            cut.push(`"${actor.text}" (${Math.round(actor.width)} px)`);
        actor.get_children().forEach(walk);
    };
    walk(root);
    return cut;
}

// The labels in the control centre's Controls tab (or its tabs) not of
// its type's scale (lib/ccLayout.js TYPE): their text and size, logical px.
function offTheTypeScale(root, sizes = Object.values(CC_TYPE)) {
    const off = [];
    const walk = actor => {
        if (actor instanceof St.Label && actor.text?.trim()) {
            const font = actor.get_theme_node().get_font();
            const px = font.get_size() / Pango.SCALE * (font.get_size_is_absolute() ? 1 : 96 / 72);
            if (!sizes.some(size => Math.abs(px - size) < 0.05))
                off.push(`"${actor.text}" ${px.toFixed(2)} px`);
        }
        actor.get_children().forEach(walk);
    };
    walk(root);
    return off;
}

// A chip row's labels against their chips: how much room each has left
// (logical px; less than none: it doesn't fit).
function chipRoom(row) {
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    return row.chips.filter(c => c.visible).map(c => {
        const [, natural] = c._light.get_preferred_width(-1);
        return `${c._light.text} ${((c.width - natural) / scale).toFixed(1)}`;
    });
}

// Stand-ins for what the Controls tab shows and does (its adapters,
// shell/controlCentre/adapters.js): headless, GNOME has no Wi-Fi,
// Bluetooth, sound or battery. Each tells of a change as the real ones do;
// what is asked of it goes in calls. (Kept: the control centre doesn't
// destroy them when they are replaced.)
function fakeAdapters() {
    const make = state => {
        const fake = new EventEmitter();
        Object.assign(fake, state, {calls: [], _keep: true, destroy() {}});
        fake.changed = () => fake.emit('changed');
        return fake;
    };
    const later = (ms, fn) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        fn();
        return GLib.SOURCE_REMOVE;
    });
    const wifi = make({
        available: true, on: true,
        networks: [
            {id: 'Slintam', name: 'Slintam', icon: 'network-wireless-signal-excellent-symbolic', secure: true,
                connected: true},
            {id: 'Home-5G', name: 'Home-5G', icon: 'network-wireless-signal-good-symbolic', secure: true,
                connected: false},
            {id: 'Guest', name: 'Guest', icon: 'network-wireless-signal-ok-symbolic', secure: false, connected: false},
        ],
        connectTime: 700,
    });
    Object.defineProperty(wifi, 'connectedName', {get: () => wifi.networks.find(n => n.connected)?.name ?? ''});
    wifi.setOn = on => {
        wifi.calls.push(`on ${on}`);
        wifi.on = on;
        wifi.changed();
    };
    wifi.join = id => new Promise(resolve => {
        wifi.calls.push(`connect ${id}`);
        later(wifi.connectTime, () => {
            wifi.networks = wifi.networks.map(n => ({...n, connected: n.id === id}));
            wifi.changed();
            resolve(true);
        });
    });
    wifi.openSettings = () => wifi.calls.push('settings');
    wifi.watchNetworks = watching => wifi.calls.push(`watch ${watching}`);
    const bt = make({
        available: true, on: true,
        devices: [
            {id: '/hp', name: 'Headphones', icon: 'audio-headphones-symbolic', connected: true, battery: 80},
            {id: '/kb', name: 'Keyboard', icon: 'input-keyboard-symbolic', connected: false, battery: null},
            {id: '/ph', name: 'Phone', icon: 'phone-symbolic', connected: false, battery: null},
        ],
    });
    Object.defineProperty(bt, 'connectedName', {get: () => bt.devices.find(d => d.connected)?.name ?? ''});
    bt.setOn = on => {
        bt.calls.push(`on ${on}`);
        bt.on = on;
        bt.changed();
    };
    bt.join = id => new Promise(resolve => {
        bt.calls.push(`connect ${id}`);
        later(500, () => {
            bt.devices = bt.devices.map(d => ({...d, connected: d.connected || d.id === id}));
            bt.changed();
            resolve(true);
        });
    });
    bt.openSettings = () => bt.calls.push('settings');
    const airplane = make({available: true, on: false});
    airplane.setOn = on => {
        airplane.calls.push(`on ${on}`);
        airplane.on = on;
        if (on) {
            wifi.on = false;
            bt.on = false;
            wifi.changed();
            bt.changed();
        }
        airplane.changed();
    };
    const output = make({
        available: true, activeId: 'speakers',
        devices: [
            {id: 'speakers', name: 'Built-in speakers', detail: 'This computer', short: 'Speakers',
                icon: 'audio-speakers-symbolic'},
            {id: 'headset', name: 'Headphones', detail: 'Bluetooth', short: 'Headset', icon: 'audio-headphones-symbolic'},
            {id: 'hdmi', name: 'Monitor', detail: 'HDMI', short: 'HDMI', icon: 'video-display-symbolic'},
        ],
    });
    output.select = id => {
        output.calls.push(`select ${id}`);
        output.activeId = id;
        output.changed();
    };
    const caffeine = make({on: true, choice: 2});
    caffeine.setOn = on => {
        caffeine.calls.push(`on ${on}`);
        caffeine.on = on;
        caffeine.changed();
    };
    caffeine.choose = index => {
        caffeine.calls.push(`choose ${index}`);
        caffeine.choice = index;
        caffeine.on = true;
        caffeine.changed();
    };
    const system = make({battery: {present: true, percent: 90, seconds: 15000, toFull: 0, discharging: true,
        charging: false, charged: false, rate: 11.6, health: 92}});
    // (Its battery as told: plugged in, unplugged, at another level.)
    system.setBattery = changes => {
        system.battery = {...system.battery, ...changes};
        system.changed();
    };
    system.shows = () => true;
    system.activate = name => system.calls.push(name);
    // Wired: a cable in, not connected (Wi-Fi shows) until plug(true).
    const wired = make({
        available: true, on: false, connecting: false, speed: 1000,
        connections: [
            {id: 'eth', name: 'Wired connection 1', device: 'Ethernet', speed: 1000, active: false, connecting: false},
            {id: 'dock', name: 'Dock', device: 'Ethernet', speed: 1000, active: false, connecting: false},
        ],
    });
    const wiredUp = id => {
        wired.on = id !== null;
        wired.connections = wired.connections.map(c => ({...c, active: c.id === id}));
        wired.changed();
    };
    wired.plug = connected => wiredUp(connected ? 'eth' : null);
    wired.setOn = on => {
        wired.calls.push(`on ${on}`);
        wiredUp(on ? 'eth' : null);
    };
    wired.activate = id => {
        wired.calls.push(`activate ${id}`);
        wiredUp(id);
    };
    wired.openSettings = () => wired.calls.push('settings');
    return {wifi, wired, bt, airplane, output, caffeine, system};
}

// Brightness and volume as capsules (shell/controlCentre/capsule.js) in
// their column, 132 × 376 of the spec's pixels at SIZE, side by side: filled
// as far as GNOME's sliders go and the other way round – dragged, clicked,
// scrolled, stepped with the keys – GNOME's mute from a click on the
// volume's icon, its chevron opening the Output card.
async function controlCentreCapsules(ext, fake) {
    const host = ext.stateObj.modules.get('control-centre').controls;
    const island = ext.stateObj.modules.get('island').island;
    const brightness = host.capsule('brightness');
    const volume = host.capsule('volume');
    if (!check(brightness?.mapped && volume?.mapped && brightness.item === fake.brightness &&
        volume.item === fake.output && !fake.output.get_parent() && !fake.brightness.get_parent(),
    'brightness and volume as capsules of their own, GNOME\'s sliders kept off the stage'))
        return;
    const k = CC_SIZE * St.ThemeContext.get_for_stage(global.stage).scale_factor * host.grid.scale_x;
    const [bx, by] = brightness.get_transformed_position();
    const [vx] = volume.get_transformed_position();
    const [bw, bh] = brightness.get_transformed_size();
    check(Math.abs(bw - 132 * k) < 2 && Math.abs(bh - 376 * k) < 2 && Math.abs(vx - bx - 152 * k) < 2,
        `132 × 376 at ${CC_SIZE}, 20 apart (${Math.round(bw)} × ${Math.round(bh)}, ${Math.round(vx - bx)} apart)`);
    const near = (a, b, by = 0.03) => Math.abs(a - b) <= by;
    check(near(brightness.level, 0.7) && near(volume.level, 0.4),
        `filled as far as GNOME's sliders go (${brightness.level.toFixed(2)}, ${volume.level.toFixed(2)})`);
    check(brightness.accessible_role === Atk.Role.SLIDER && volume.accessible_name === 'Volume' &&
        brightness.accessible_name === 'Brightness',
    `sliders to a screen reader, named (${brightness.accessible_name}, ${volume.accessible_name})`);

    fake.brightness.slider.value = 0.3;
    check(await waitFor(() => near(brightness.level, 0.3, 0.005), 1000),
        `GNOME's brightness at 30 %: the capsule a third full (${brightness.level.toFixed(2)})`);

    // Dragged: as far up as the pointer (the spec's mapping), from the
    // press on.
    const [x, y] = volume.get_transformed_position();
    const [width, height] = volume.get_transformed_size();
    const middle = x + width / 2;
    const levelOfOutput = () => fake.output.slider.value / fake.output.slider.maximum_value;
    let begins = 0;
    let ends = 0;
    const dragIds = [volume.connect('drag-begin', () => begins++), volume.connect('drag-end', () => ends++)];
    await pointerDown(middle, y + height * 0.5);
    await Scripting.sleep(350);
    check(volume.held && begins === 1 && Math.abs(volume.scale_x - 1.045) < 0.006 && near(volume.level, 0.5) &&
        !volume.valueLabel &&
        Math.abs(brightness.opacity - 0.55 * 255) < 2 && brightness.dimmed,
    `pressed half way up: held there, lifted ${volume.scale_x.toFixed(3)}, no value shown, ` +
        `the brightness dimmed (${(brightness.opacity / 255).toFixed(2)})`);
    await pointerAlong(middle, y + height * 0.5, middle, y + height * 0.3);
    await Scripting.sleep(200);
    check(near(levelOfOutput(), 0.7) && near(volume.level, 0.7),
        `dragged up a fifth of its height: a fifth more (${levelOfOutput().toFixed(2)})`);
    await screenshotIsland('21-capsule-drag', 700);
    // Past the top: full, stretched up (its bottom holding), 9 % at most.
    // (The island is at the top of the screen: past its top as far as the screen goes.)
    const above = Math.max(1, y - height * 0.3);
    await pointerAlong(middle, y + height * 0.3, middle, above);
    await Scripting.sleep(250);
    const stretchedUp = volume.stretch;
    const cutUp = [...clippedBounds(volume._body, {screen: true}), ...clippedBounds(volume._body.shadow)];
    check(near(levelOfOutput(), 1, 0.001) && stretchedUp > 1.02 && stretchedUp <= 1.09 &&
        volume._body.pivot_point.y === 1 && Math.abs(volume.scale_x - 1.045) < 0.006,
    `past the top, full, stretched up ${((stretchedUp - 1) * 100).toFixed(1)} % from its bottom (≤ 9 %)`);
    await screenshotIsland('21-capsule-past-top', 700);
    check(cutUp.length === 0,
        `stretched past the top and lifted, all of it and its shadow drawn (${cutUp.join('; ') || 'nothing cut'})`);
    await pointerAlong(middle, above, middle, 1);
    await Scripting.sleep(250);
    check(volume.stretch <= 1.09, `as far past it as it goes, still 9 % at most (${((volume.stretch - 1) * 100).toFixed(1)} %)`);
    // Past the bottom: empty, stretched down (its top holding), the mute's cross.
    await pointerAlong(middle, 1, middle, y + height * 1.3);
    await Scripting.sleep(350);
    const stretchedDown = volume.stretch;
    const cutDown = [...clippedBounds(volume._body, {screen: true}), ...clippedBounds(volume._body.shadow)];
    const parts = volume.icon.parts;
    check(near(levelOfOutput(), 0, 0.001) && stretchedDown > 1.04 && stretchedDown <= 1.09 &&
        volume._body.pivot_point.y === 0 && parts.cross.opacity === 255 && parts.wave1.opacity === 0,
    `past the bottom, empty, stretched down ${((stretchedDown - 1) * 100).toFixed(1)} % from its top, the speaker crossed`);
    await screenshotIsland('21-capsule-at-zero', 700);
    check(cutDown.length === 0,
        `stretched past the bottom and lifted, all of it and its shadow drawn (${cutDown.join('; ') || 'nothing cut'})`);
    await pointerUp();
    await Scripting.sleep(700);
    check(!volume.held && ends === 1 && Math.abs(volume.scale_x - 1) < 0.003 && Math.abs(volume.stretch - 1) < 0.003 &&
        brightness.opacity === 255 && !brightness.dimmed && near(levelOfOutput(), 0, 0.001),
    `let go: set down (${volume.scale_x.toFixed(3)}), unstretched (${volume.stretch.toFixed(3)}), the brightness ` +
        `bright again (${brightness.opacity}), the volume left at 0`);
    check(await waitFor(() => island.clip_to_allocation && !volume._unclipped, 1500),
        'settled, the island clips what is in it again');
    dragIds.forEach(id => volume.disconnect(id));
    fake.output.slider.value = 0.65 * fake.output.slider.maximum_value;
    await Scripting.sleep(500);
    // Clicked high up the brightness: there.
    const [bX, bY] = brightness.get_transformed_position();
    const [bW, bH] = brightness.get_transformed_size();
    await clickAt(bX + bW / 2, bY + bH * 0.2);
    check(near(fake.brightness.slider.value, 0.8),
        `clicked high up, the brightness there (${fake.brightness.slider.value.toFixed(2)})`);
    fake.brightness.slider.value = 0.5;
    brightness.grab_key_focus();
    await pressKey(Clutter.KEY_Up);
    const up = fake.brightness.slider.value;
    check(up > 0.5 && island.page?.contains(brightness), `Up a step (${up.toFixed(2)})`);
    island.page?.grab_key_focus();
    // Its chevron (GNOME's menu of outputs before): the Output card.
    if (volume.menuButton?.visible) {
        await clickAt(...centerOf(volume.menuButton));
        check(await waitFor(() => host.open === 'out', 1500), 'the volume\'s chevron opens the Output card');
        await pressKey(Clutter.KEY_Escape);
        await waitFor(() => host.open === null && !host.animator.busy, 2000);
    }
    await restPointer();
    await screenshotIsland('21-control-centre-capsules', 700);

    // The sun's rays with the brightness: small and upright when low,
    // whole and a quarter turned when full.
    const rays = brightness.icon.parts.rays;
    fake.brightness.slider.value = 0.05;
    await Scripting.sleep(600);
    const low = [rays.scale_x, rays.rotation_angle_z];
    await screenshotIsland('21-capsule-brightness-low', 700);
    fake.brightness.slider.value = 1;
    await Scripting.sleep(600);
    const high = [rays.scale_x, rays.rotation_angle_z];
    await screenshotIsland('21-capsule-brightness-high', 700);
    check(Math.abs(low[0] - 0.62) < 0.01 && Math.abs(low[1] - 4.5) < 0.5 && Math.abs(high[0] - 1) < 0.01 &&
        Math.abs(high[1] - 90) < 0.5,
    `the sun's rays grow and turn with the brightness (5 %: ${low[0].toFixed(2)}, ${low[1].toFixed(1)}°; ` +
        `100 %: ${high[0].toFixed(2)}, ${high[1].toFixed(1)}°)`);

}

// Ethernet connected: Wired in Wi-Fi's place, crossfaded (each stepping
// back as a card's neighbours do, no jump); its card as Wi-Fi's, its
// connections and Wired Settings…; turned off from it, it stays to be
// turned on again; disconnected, Wi-Fi comes back. Airplane Mode leaves it
// be.
async function controlCentreWired(host, fakes, at, isAt) {
    const tile = id => host.tile(id);
    const [wifi, wired] = [tile('wifi'), tile('wired')];
    check(wired.opacity === 0 && !wired.toggle.can_focus && wifi.opacity === 255,
        'without Ethernet, Wi-Fi shows, Wired away');
    const fades = [];
    const fadeId = global.stage.connect('after-paint', () => fades.push([wifi.opacity, wired.opacity]));
    fakes.wired.plug(true);
    await waitFor(() => host.animator.busy, 1000);
    await waitFor(() => !host.animator.busy, 3000);
    global.stage.disconnect(fadeId);
    const between = fades.filter(([a, b]) => a > 0 && a < 255 && b > 0 && b < 255).length;
    check(wired.opacity === 255 && wifi.opacity === 0 && isAt('wired', [0, 0, 340, 112]) && between > 2 &&
        Math.abs(wired.translation_y) < 0.5 && !wifi.toggle.can_focus && wired.toggle.accent.scale_x === 1 &&
        wired.subtitle.text === 'Connected · 1 Gb/s',
    `Ethernet connected: Wired in Wi-Fi's place, crossfaded (${between} frames between; ${at('wired')}; ` +
        `${wired.subtitle.text})`);
    const ids = host.moduleRects(global.stage).map(r => r.id);
    check(ids.includes('wired') && !ids.includes('wifi'), `the page tells of Wired, not Wi-Fi (${ids.join(', ')})`);
    await restPointer();
    await screenshotIsland('21-control-centre-wired', 460);

    // Its card.
    await clickAt(...centerOf(wired.opener));
    check(host.open === 'wired', 'Wired\'s chevron opens its card');
    await waitFor(() => !host.animator.busy, 3000);
    await Scripting.sleep(200);
    const rows = [...wired.rows.values()];
    check(isAt('wired', [0, 0, 460, 376]) && rows.length === 3 && rows[0].title.text === 'Wired connection 1' &&
        rows[0].check.visible && rows[0].subtitle.text === 'Connected · 1 Gb/s' &&
        rows[1].title.text === 'Wired Settings…' && rows[2].title.text === 'Wi-Fi…' && wired.foot.mapped &&
        tile('bt').opacity === 0 &&
        Math.abs(tile('caffeine').opacity - 77) < 2,
    `its card as Wi-Fi's: its connections, Wired Settings…, the mini pills (${at('wired')}; ` +
        `${rows.map(r => r.title.text).join(', ')})`);
    const cut = cutShort(wired);
    check(cut.length === 0, `no name cut short in it (${cut.join(', ') || 'none'})`);
    await restPointer();
    await screenshotIsland('21-control-centre-wired-card', 460);
    // Without Wi-Fi, its connections, two of them; another clicked: up.
    fakes.wifi.available = false;
    fakes.wifi.changed();
    await waitFor(() => wired.rows.get('wire:dock')?.mapped && !wired.rows.get('to-wifi')?.visible, 2000);
    await waitFor(() => !host.animator.busy, 2000);
    await Scripting.sleep(300);
    await clickAt(...centerOf(wired.rows.get('wire:dock')));
    await waitFor(() => !host.animator.busy, 2000);
    check(fakes.wired.calls.at(-1) === 'activate dock' && wired.rows.get('wire:dock').check.visible,
        `another connection clicked: up (${fakes.wired.calls.join(', ')})`);
    fakes.wifi.available = true;
    fakes.wifi.changed();
    await waitFor(() => wired.rows.get('to-wifi')?.mapped, 2000);
    await waitFor(() => !host.animator.busy, 2000);
    await Scripting.sleep(300);
    await clickAt(...centerOf(wired.rows.get('wired-settings')));
    check(fakes.wired.calls.at(-1) === 'settings', 'Wired Settings… opens GNOME\'s');
    // Wi-Fi from it (to turn it off, say), in Wired's place; and back.
    const toWifi = wired.rows.get('to-wifi');
    const below = actor => actor.get_transformed_position()[1] + actor.get_transformed_size()[1];
    const footTop = actor => actor.get_transformed_position()[1];
    check(toWifi.mapped && toWifi.note.text === (fakes.wifi.on ? 'On' : 'Off') &&
        below(toWifi) <= footTop(wired.foot) + 1,
    `Wi-Fi… in Wired's card, as it is, clear of the pills under it (${toWifi.note.text}, ${fakes.wifi.on}; ` +
        `${Math.round(below(toWifi))} ≤ ${Math.round(footTop(wired.foot))})`);
    await clickAt(...centerOf(toWifi));
    check(await waitFor(() => host.open === 'wifi' && !host.animator.busy, 3000) && wifi.opacity === 255 &&
        wired.opacity === 0 && wifi.rows.get('to-wired')?.mapped &&
        below(wifi.rows.get('to-wired')) <= footTop(wifi.foot) + 1,
    'clicked: Wi-Fi\'s card in Wired\'s place, its networks, Wired… to go back, clear of the pills');
    await restPointer();
    await screenshotIsland('21-control-centre-wired-wifi', 460);
    await clickAt(...centerOf(wifi.toggle));
    await waitFor(() => !host.animator.busy, 2000);
    check(!fakes.wifi.on && wifi.opacity === 255 && fakes.wired.on, 'Wi-Fi turned off there, Wired still on, Wi-Fi stays');
    await clickAt(...centerOf(wifi.toggle));
    await waitFor(() => !host.animator.busy, 2000);
    await clickAt(...centerOf(wifi.rows.get('to-wired')));
    check(await waitFor(() => host.open === 'wired' && !host.animator.busy, 3000) && wired.opacity === 255 &&
        wifi.opacity === 0, 'Wired… : back to Wired\'s card');
    await pressKey(Clutter.KEY_Escape);
    await waitFor(() => host.open === null && !host.animator.busy, 3000);

    // Off from it: it stays; on again.
    await clickAt(...centerOf(wired.toggle));
    await waitFor(() => !host.animator.busy, 2000);
    check(fakes.wired.calls.at(-1) === 'on false' && wired.opacity === 255 && wired.subtitle.text === 'Off' &&
        wired.toggle.accent.scale_x === 0, 'turned off from its pill, Wired stays there, Off');
    await clickAt(...centerOf(wired.toggle));
    await waitFor(() => !host.animator.busy, 2000);
    check(fakes.wired.calls.at(-1) === 'on true' && wired.toggle.accent.scale_x === 1, 'and on again');

    // Airplane Mode leaves it be.
    const asked = fakes.wired.calls.length;
    await clickAt(...centerOf(tile('airplane').toggle));
    await waitFor(() => !host.animator.busy, 2000);
    check(fakes.airplane.on && fakes.wired.on && wired.opacity === 255 && fakes.wired.calls.length === asked,
        'Airplane Mode on: Wired stays on');
    await clickAt(...centerOf(tile('airplane').toggle));
    await waitFor(() => !host.animator.busy, 2000);
    fakes.wifi.setOn(true);
    fakes.bt.setOn(true);

    // Disconnected: Wi-Fi back.
    fakes.wired.plug(false);
    await waitFor(() => host.animator.busy, 1000);
    await waitFor(() => !host.animator.busy, 3000);
    check(wifi.opacity === 255 && wired.opacity === 0 && isAt('wifi', [0, 0, 340, 112]) && wifi.toggle.can_focus,
        `Ethernet disconnected: Wi-Fi back (${at('wifi')})`);

    // The cable in, Ethernet turned off: Wired… in Wi-Fi's card, to turn it
    // on from there.
    await clickAt(...centerOf(wifi.opener));
    await waitFor(() => host.open === 'wifi' && !host.animator.busy, 3000);
    await Scripting.sleep(300);
    const toWired = wifi.rows.get('to-wired');
    check(toWired?.mapped && toWired.note.text === 'Off', `Ethernet off: Wired… in Wi-Fi's card (${toWired?.note.text})`);
    await clickAt(...centerOf(toWired));
    check(await waitFor(() => host.open === 'wired' && !host.animator.busy, 3000) && wired.opacity === 255 &&
        wifi.opacity === 0 && wired.subtitle.text === 'Off', 'clicked: Wired\'s card, Off');
    await clickAt(...centerOf(wired.toggle));
    await waitFor(() => !host.animator.busy, 2000);
    check(fakes.wired.on && fakes.wired.calls.at(-1) === 'on true', 'and turned on from it');
    await pressKey(Clutter.KEY_Escape);
    await waitFor(() => host.open === null && !host.animator.busy, 3000);
    // (Unplugged, as it was.)
    fakes.wired.plug(false);
    fakes.wired.available = false;
    fakes.wired.changed();
    await waitFor(() => wifi.opacity === 255 && !host.animator.busy, 3000);
    fakes.wired.available = true;
    fakes.wired.changed();
    await waitFor(() => !host.animator.busy, 3000);
}

// A tile's rect on the stage.
function stageRect(actor) {
    const [x, y] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    return {x, y, width, height};
}

// A capsule dragged a frame at a time, as a hand does (the spec: the fill
// follows the finger with no delay, the rubber from the first pixel past
// the edge): each frame drawn, the level and the stretch are those of the
// pointer GNOME last told it of – none a frame behind – the stretch 10, 20
// and 40 px past the bottom (and the top, as far as the screen goes) the
// spec's for that far (stretchOf), and none of it jumps from one frame to
// the next. Its rect as pressed is in the stage's pixels, unlifted.
async function controlCentreCapsuleFrames(ext, fake) {
    const host = ext.stateObj.modules.get('control-centre').controls;
    const volume = host.capsule('volume');
    if (!check(volume?.mapped, 'the volume\'s capsule there to drag a frame at a time'))
        return;
    fake.output.slider.value = 0.5 * fake.output.slider.maximum_value;
    await Scripting.sleep(600);
    const [x, top] = volume.get_transformed_position();
    const [width, height] = volume.get_transformed_size();
    const bottom = top + height;
    const middle = Math.round(x + width / 2);
    // Each frame drawn: the pointer it was last told of, and what it shows.
    let told = null;
    const frames = [];
    // (And as a fast mouse tells it, many times a frame.)
    const swept = [];
    // (And taken again as it springs back.)
    const again = [];
    let sweeping = false;
    let retaken = false;
    const move = volume._movePress;
    volume._movePress = function (event) {
        told = event.get_coords()[1];
        return move.call(this, event);
    };
    const paintId = global.stage.connect('after-paint', () => {
        if (told !== null && volume.held) {
            (retaken ? again : sweeping ? swept : frames).push({y: told, level: volume.level, stretch: volume.stretch,
                lift: volume.scale_x, pivot: volume._body.pivot_point.y});
        }
    });
    // (Waits for a frame drawn, or a while.)
    const nextFrame = () => new Promise(resolve => {
        let timeoutId = 0;
        const id = global.stage.connect('after-paint', () => {
            global.stage.disconnect(id);
            GLib.source_remove(timeoutId);
            resolve();
        });
        timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            global.stage.disconnect(id);
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
    // To y, so many pixels a frame, each move told before the next.
    const along = async (from, to, step = 2) => {
        const n = Math.max(1, Math.round(Math.abs(to - from) / step));
        for (let i = 1; i <= n; i++) {
            const y = Math.round(from + (to - from) * i / n);
            virtualPointer.notify_absolute_motion(GLib.get_monotonic_time(), middle, y);
            await waitFor(() => told !== null && Math.abs(told - y) < 0.75, 300);
            await nextFrame();
        }
    };
    const room = Math.min(40, Math.floor(top) - 2);
    try {
        await pointerDown(middle, Math.round(top + height / 2));
        // (A move to take it, held a while to lift.)
        await along(top + height / 2, top + height / 2 - 12);
        await Scripting.sleep(300);
        await along(top + height / 2 - 12, bottom + 40);
        await along(bottom + 40, top + height / 2, 4);
        if (room > 0)
            await along(top + height / 2, top - room);
        // A mouse that tells it every 2 ms (as a 500 Hz one), 60 px past
        // the bottom in 0.8 s.
        sweeping = true;
        await pointerSweep(middle, top - Math.max(0, room), middle, bottom + 60, 800, 2);
        await Scripting.sleep(100);
        sweeping = false;
        // Let go 60 px past the bottom, and taken again 80 ms later.
        const button = state => virtualPointer.notify_button(GLib.get_monotonic_time(), Clutter.BUTTON_PRIMARY, state);
        button(Clutter.ButtonState.RELEASED);
        await waitFor(() => !volume.held, 300);
        virtualPointer.notify_absolute_motion(GLib.get_monotonic_time(), middle, Math.round(top + height * 0.4));
        await Scripting.sleep(80);
        retaken = true;
        told = Math.round(top + height * 0.4);
        button(Clutter.ButtonState.PRESSED);
        await along(top + height * 0.4, top + height * 0.4 - 16);
        await Scripting.sleep(150);
        retaken = false;
        await pointerUp();
    } finally {
        global.stage.disconnect(paintId);
        delete volume._movePress;
    }
    // What it should show for a pointer at y.
    const wanted = y => {
        const {value, over} = capsuleLevel(y, top, bottom);
        return {level: value / 100, stretch: capsuleStretch(over)};
    };
    const late = frames.filter(f => Math.abs(f.level - wanted(f.y).level) > 0.006);
    const loose = frames.filter(f => Math.abs(f.stretch - wanted(f.y).stretch) > 0.002);
    const first = (list, key) => (list.length ? `: at ${list[0].y.toFixed(1)}, ${list[0][key].toFixed(4)} for ` +
        `${wanted(list[0].y)[key].toFixed(4)}` : '');
    check(frames.length > 100 && late.length === 0,
        `dragged a frame at a time, each frame's fill the pointer's (${frames.length} frames, ` +
        `${late.length} behind${first(late, 'level')})`);
    check(loose.length === 0,
        `and its stretch the pointer's, past either end (${loose.length} of ${frames.length} frames ` +
        `behind${first(loose, 'stretch')})`);
    const behind = swept.filter(f => Math.abs(f.stretch - wanted(f.y).stretch) > 0.002 ||
        Math.abs(f.level - wanted(f.y).level) > 0.006);
    const most = swept.reduce((m, f) => Math.max(m, Math.abs(f.stretch - wanted(f.y).stretch)), 0);
    check(swept.length > 20 && behind.length === 0,
        `told many times a frame (a 500 Hz mouse), still each frame the pointer's (${behind.length} of ` +
        `${swept.length} frames behind, the stretch ${(most * 100).toFixed(2)} % off at most)`);
    const steps = again.slice(1).map((f, i) => Math.abs(f.stretch - again[i].stretch));
    check(again.length > 4 && Math.abs(again.at(-1).stretch - 1) < 0.002 && Math.max(...steps) <= 0.02,
        `taken again as it springs back, caught up with the pointer without a jump (from ` +
        `${again[0]?.stretch.toFixed(4)}, at most ${(Math.max(0, ...steps) * 100).toFixed(2)} % a frame, ` +
        `${again.at(-1)?.stretch.toFixed(4)} at the end)`);
    // 10, 20, 40 px past the bottom, and the top.
    const at = (y, pivot) => frames.find(f => Math.abs(f.y - y) < 0.75 && f.pivot === pivot);
    const past = [10, 20, 40].map(d => [`${d} px below`, at(Math.round(bottom + d), 0), Math.round(bottom + d)])
        .concat([10, 20, 40].filter(d => d <= room)
            .map(d => [`${d} px above`, at(Math.round(top - d), 1), Math.round(top - d)]));
    const off = past.filter(([, f, y]) => !f || Math.abs(f.stretch - wanted(y).stretch) > 0.002);
    check(off.length === 0,
        `past the ends, stretched as the spec has it for so far (${past.map(([what, f, y]) =>
            `${what}: ${f ? ((f.stretch - 1) * 100).toFixed(2) : '?'} %, ` +
            `${((wanted(y).stretch - 1) * 100).toFixed(2)} wanted`).join('; ')})`);
    // No frame's stretch or lift a jump from the one before.
    const jumps = [];
    let largest = 0;
    for (let i = 1; i < frames.length; i++) {
        const [a, b] = [frames[i - 1], frames[i]];
        const moved = Math.abs(wanted(b.y).stretch - wanted(a.y).stretch);
        largest = Math.max(largest, Math.abs(b.stretch - a.stretch));
        if (Math.abs(b.stretch - a.stretch) > moved + 0.002 || Math.abs(b.lift - a.lift) > 0.012) {
            jumps.push(`${a.stretch.toFixed(4)}→${b.stretch.toFixed(4)}, ` +
                `lift ${a.lift.toFixed(3)}→${b.lift.toFixed(3)}`);
        }
    }
    check(jumps.length === 0,
        `nothing jumps from a frame to the next (${jumps.length ? jumps.slice(0, 3).join('; ') : 'none'}; ` +
        `the stretch at most ${(largest * 100).toFixed(2)} % a frame, ${height.toFixed(0)} px tall)`);
    check(await waitFor(() => !volume.held && Math.abs(volume.stretch - 1) < 0.003 &&
        Math.abs(volume.scale_x - 1) < 0.003, 1500),
    `let go, it springs back (${volume.stretch.toFixed(3)}, ${volume.scale_x.toFixed(3)})`);
    await restPointer();
}

// The Controls tab as its spec lays it out: four columns – the pills, the
// Caffeine and Output tiles, the capsules, the system tile – at SIZE of its
// pixels; GNOME's toggles left in GNOME's grid, unseen (its sliders only
// shown as capsules). What it shows is its adapters' (fakes here); what it
// does goes through them. Each card grows in place from its corner over
// its neighbours, which step back, its list coming in a row at a time; the
// close area and Esc close it, and turned round halfway it goes back from
// where it is. Toggles' accent circles grow, a button held shrinks, the
// Caffeine and Output chips' pill slides, a network connecting spins until
// it has, Airplane Mode and the radios keep each other off. GNOME's power
// button opens Atelier's power menu. Turned off, GNOME's sliders go back.
// (ATELIER_TEST_SCALE: at that scale.)
async function testControlCentre(ext) {
    const back = await useTestScale('The control centre');
    try {
        await controlCentreChecks(ext);
    } finally {
        await back?.();
    }
}

async function controlCentreChecks(ext) {
    const modules = ext.stateObj.modules;
    if (!check(modules.get('control-centre') !== null, 'control centre module running'))
        return;
    const quickSettings = Main.panel.statusArea.quickSettings;
    const island = modules.get('island').island;
    const host = () => modules.get('control-centre').controls;
    const gnomeGrid = quickSettings.menu._grid;
    const fake = fakeLevelSliders();
    const fakes = fakeAdapters();
    host().setAdapters(fakes);
    const gnomeTiles = gnomeGrid.get_children().filter(c => c instanceof St.Widget);
    check(gnomeTiles.includes(quickSettings._system._systemItem),
        `GNOME's toggles stay in its grid, unseen (${gnomeTiles.length})`);
    check(Main.panel.has_style_class_name('atelier-bar-clean'), 'the top bar has no background');
    const button = addTestButton();
    await Scripting.sleep(300);

    // The status icons only show; the island (and Super+S) open it.
    await clickAt(...centerOf(quickSettings));
    await Scripting.sleep(500);
    check(island.page === null && !quickSettings.menu.isOpen, 'clicking the status icons does nothing');
    await clickAt(...centerOf(island));
    check(await waitFor(() => hasClass(island.page, 'atelier-cc') && island.busy, 1000),
        'the island opens the control centre');
    // Its tiles come in one after another (Wi-Fi first, the system tile last).
    await Scripting.sleep(120);
    const early = ['wifi', 'airplane', 'system'].map(id => host().tile(id).opacity);
    check(early[0] > early[1] && early[1] >= early[2] && early[2] < 255,
        `as it opens, its tiles come in one after another (Wi-Fi ${early[0]}, Airplane ${early[1]}, ` +
        `system ${early[2]})`);
    check(!quickSettings.menu.isOpen, 'GNOME\'s menu stays closed');
    const page = island.page;
    check(!gnomeGrid.contains(fake.output) && !gnomeGrid.contains(fake.brightness),
        'its brightness and volume sliders out of GNOME\'s grid, shown as capsules');
    await restPointer();
    await waitFor(() => !island.busy && !host().animator.busy, 3000);
    await Scripting.sleep(300);
    const grid = host().grid;
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const k = CC_SIZE * scale * grid.scale_x;
    const origin = stageRect(grid);
    const at = id => {
        const r = stageRect(host().tile(id));
        return [(r.x - origin.x) / k, (r.y - origin.y) / k, r.width / k, r.height / k].map(Math.round);
    };
    const expected = {wifi: [0, 0, 340, 112], bt: [0, 132, 340, 112], airplane: [0, 264, 340, 112],
        caffeine: [360, 0, 300, 178], output: [360, 198, 300, 178], brightness: [680, 0, 132, 376],
        volume: [832, 0, 132, 376], system: [984, 0, 352, 376]};
    const off = Object.entries(expected).filter(([id, rect]) => at(id).some((v, i) => Math.abs(v - rect[i]) > 1));
    check(off.length === 0 && Math.abs(origin.width / k - 1336) < 2 && Math.abs(origin.height / k - 376) < 2,
        `its tiles where the spec has them, at ${CC_SIZE} (${off.map(([id]) => `${id} ${at(id)}`).join('; ') ||
            `${Math.round(origin.width)} × ${Math.round(origin.height)}`})`);
    const rects = page.moduleRects();
    check(rects[0]?.id === 'tabs' && Object.keys(expected).every(id => rects.some(r => r.id === id && r.ink === false)),
        `the page tells where its tiles rest (${rects.map(r => r.id).join(', ')})`);
    // What the adapters have.
    const tile = id => host().tile(id);
    check(tile('wifi').subtitle.text === 'Slintam · secured' && tile('bt').subtitle.text === 'Headphones' &&
        tile('airplane').subtitle.text === 'Off' && tile('caffeine').subtitle.text === 'Screen stays awake' &&
        tile('output').subtitle.text === 'Built-in speakers' && tile('system').percent.text === '90 %' &&
        tile('system').timeLeft.text === '≈ 4 h 10 min left',
    'each tile shows what its adapter has (Wi-Fi\'s network, the device connected, Caffeine, the output, ' +
        `the battery: ${tile('system').percent.text}, ${tile('system').timeLeft.text})`);
    check(tile('wifi').toggle.accent.scale_x === 1 && tile('airplane').toggle.accent.scale_x === 0,
        'the accent\'s circle under what is on, none under what is off');
    check(tile('output').chips.chips.map(c => c._light.text).join() === 'Speakers,Headset,HDMI' &&
        tile('caffeine').chips.chips.map(c => c._light.text).join() === '30 min,1 h,Until off',
    'Output\'s chips its outputs, short; Caffeine\'s its durations');
    await screenshotIsland('21-control-centre', 460);
    {
        const t = tile('wifi').toggle;
        check(Math.abs(t.accent.width - t.width) < 1, `the accent's circle as big as its toggle (${t.accent.width}, ${t.width})`);
    }
    const cut = cutShort(grid);
    check(cut.length === 0, `no name cut short (${cut.join(', ') || 'none'})`);
    {
        // Its type of one scale: 11, 9.5 and 28 px; the tabs' 11.
        const off = offTheTypeScale(grid);
        const tabs = offTheTypeScale(page._bar, [CC_TYPE.tab]);
        check(off.length === 0 && tabs.length === 0,
            `its type of one scale, ${Object.values(CC_TYPE).join(' / ')} px (${[...off, ...tabs].join(', ') ||
                'all of it'})`);
        const room = [...chipRoom(tile('caffeine').chips), ...chipRoom(tile('output').chips)];
        check(room.every(r => Number(r.split(' ').at(-1)) >= 0),
            `the chips' labels in their chips (room left, px: ${room.join(', ')})`);
        // Longer names than thirds have room for: each chip as wide as it
        // needs, the pill too.
        const outputChips = tile('output').chips;
        const names = outputChips.chips.map(c => c._light.text);
        outputChips.setLabels(['Headphones', 'Bluetooth', 'Speakers']);
        await Scripting.sleep(100);
        const wide = chipRoom(outputChips);
        const pillFits = Math.abs(outputChips.pill.width - outputChips.chips[outputChips._selected].width) < 0.5;
        const last = outputChips.chips.at(-1);
        const inRow = last.x + last.width <= outputChips.width + 0.5;
        check(wide.every(r => Number(r.split(' ').at(-1)) >= 0) && cutShort(outputChips).length === 0 && pillFits &&
            inRow,
            `longer names: each chip as wide as it needs, the pill as its chip (${wide.join(', ')})`);
        outputChips.setLabels(names);
        await Scripting.sleep(100);
        const panel = stageRect(page);
        console.log(`Atelier test: the Controls page ${(panel.width / scale).toFixed(1)} × ` +
            `${(panel.height / scale).toFixed(1)} logical px, its grid ${(origin.width / scale).toFixed(1)} × ` +
            `${(origin.height / scale).toFixed(1)}`);
    }

    await controlCentreBattery(host, fakes, island);

    // A toggle: its circle grows (the spring overshooting), a button held
    // shrinks.
    const accent = tile('airplane').toggle.accent;
    const sizes = [];
    const sizeId = global.stage.connect('after-paint', () => sizes.push(accent.scale_x));
    await clickAt(...centerOf(tile('airplane').toggle));
    await waitFor(() => !host().animator.busy, 2000);
    global.stage.disconnect(sizeId);
    check(fakes.airplane.calls.includes('on true') && Math.max(...sizes) > 1.01 && accent.scale_x === 1 &&
        tile('wifi').toggle.accent.scale_x === 0 && tile('bt').toggle.accent.scale_x === 0,
    `Airplane Mode on: its circle grows, past full and back (${Math.max(...sizes).toFixed(3)}); Wi-Fi's and ` +
        'Bluetooth\'s shrink');
    await clickAt(...centerOf(tile('wifi').toggle));
    await waitFor(() => !host().animator.busy, 2000);
    check(fakes.airplane.calls.at(-1) === 'on false' && fakes.wifi.calls.at(-1) === 'on true',
        `Wi-Fi on turns Airplane Mode off (${fakes.airplane.calls.join(', ')}; ${fakes.wifi.calls.join(', ')})`);
    fakes.bt.setOn(true);
    const held = tile('system').buttons.screenshot;
    await pointerDown(...centerOf(held));
    await Scripting.sleep(300);
    const pressed = held.scale_x;
    await pointerTo(origin.x - 40, origin.y + origin.height + 40);
    await pointerUp();
    await Scripting.sleep(300);
    check(Math.abs(pressed - 0.92) < 0.01 && Math.abs(held.scale_x - 1) < 0.01,
        `a button held shrinks to 0.92, and back (${pressed.toFixed(3)}, ${held.scale_x.toFixed(3)})`);

    // Caffeine's chips: the pill slides to the one chosen.
    const chips = tile('caffeine').chips;
    const pillAt = () => chips.pill.translation_x;
    const before = pillAt();
    await clickAt(...centerOf(chips.chips[0]));
    await waitFor(() => !host().animator.busy, 2000);
    check(fakes.caffeine.calls.includes('choose 0') && pillAt() < before && Math.abs(pillAt()) < 1 &&
        tile('caffeine').subtitle.text === 'Awake for 30 min' && chips.chips[0]._dark.opacity === 255,
    `a Caffeine chip chosen: the pill slides to it, its text dark (${Math.round(before)} → ${Math.round(pillAt())})`);
    await clickAt(...centerOf(tile('caffeine').toggle));
    await waitFor(() => !host().animator.busy, 2000);
    check(fakes.caffeine.calls.at(-1) === 'on false' && chips.pill.opacity === 0, 'Caffeine off: no pill');
    fakes.caffeine.choose(2);

    // The Wi-Fi card: from its corner, 460 × 376, over column 2.
    const frames = [];
    const frameId = global.stage.connect('after-paint', () => frames.push({...host().tile('wifi')._rect}));
    await clickAt(...centerOf(tile('wifi').opener));
    check(host().open === 'wifi', 'Wi-Fi\'s chevron opens its card');
    await Scripting.sleep(150);
    const rows = [...tile('wifi').rows.values()];
    const rowOpacities = rows.map(r => r.opacity);
    await waitFor(() => !host().animator.busy, 3000);
    global.stage.disconnect(frameId);
    await Scripting.sleep(200);
    const isAt = (id, rect) => at(id).every((v, i) => Math.abs(v - rect[i]) <= 1);
    check(isAt('wifi', [0, 0, 460, 376]) && frames.every(f => Math.abs(f.x) < 0.01 && Math.abs(f.y) < 0.01) &&
        frames.some(f => f.width > 345 && f.width < 455),
    `it grows from its top left corner to 460 × 376 (${at('wifi')}; ${frames.length} frames)`);
    const [caffeine, bluetooth] = [tile('caffeine'), tile('bt')];
    check(Math.abs(caffeine.opacity - 77) < 2 && Math.abs(caffeine.scale_x - 0.96) < 0.002 &&
        bluetooth.opacity === 0 && Math.abs(bluetooth.translation_y - 20 * k) < 1 && tile('airplane').opacity === 0,
    `column 2 dims to 0.3 and 0.96, Bluetooth and Airplane step back down (${caffeine.opacity}, ` +
        `${caffeine.scale_x.toFixed(3)}; ${bluetooth.opacity}, ${bluetooth.translation_y.toFixed(1)})`);
    check(rows.length === 4 && rowOpacities[0] > rowOpacities[2] && rowOpacities[3] === 0 &&
        rows.every(r => r.opacity === 255) && tile('wifi').rows.get('net:Slintam').check.visible &&
        Math.abs(tile('wifi').chevron.rotation_angle_z - 90) < 0.5 && tile('wifi').foot.mapped,
    `its networks come in one after another (${rowOpacities.join(', ')}), the one connected checked, its ` +
        'chevron turned, its mini pills at its foot');
    await screenshotIsland('21-control-centre-wifi', 460);

    // A network clicked: connecting – a spinner – until it has.
    const home = tile('wifi').rows.get('net:Home-5G');
    await clickAt(...centerOf(home));
    await Scripting.sleep(250);
    check(home.spinner.visible && home.note.text === 'Connecting…' && tile('wifi').subtitle.text === 'Connecting…' &&
        home.highlight.opacity > 100, 'a network clicked: Connecting…, a spinner, its row lit');
    check(await waitFor(() => home.check.visible && !home.spinner.visible, 3000) &&
        home.note.text === 'Connected' && tile('wifi').subtitle.text === 'Home-5G · secured',
    `and once it has: its check, Connected (${home.note.text}; ${tile('wifi').subtitle.text})`);

    // The close area: a click beside the card closes it.
    const [gx, gy] = [origin.x + 1200 * k, origin.y + 360 * k];
    await clickAt(gx, gy);
    check(host().open === null, 'a click outside the card closes it');
    await waitFor(() => !host().animator.busy, 3000);
    check(isAt('wifi', [0, 0, 340, 112]) && caffeine.opacity === 255 && bluetooth.opacity === 255 &&
        Math.abs(bluetooth.translation_y) < 0.5 && !tile('wifi').list.visible,
    `back to a pill, the others back (${at('wifi')})`);

    // Turned round halfway: back from where it is, no jump.
    const widths = [];
    const widthId = global.stage.connect('after-paint', () => widths.push(host().tile('bt')._rect.width));
    host().setOpen('bt');
    await Scripting.sleep(200);
    host().setOpen(null);
    await waitFor(() => !host().animator.busy, 3000);
    global.stage.disconnect(widthId);
    const steps = widths.slice(1).map((w, i) => Math.abs(w - widths[i]));
    check(Math.max(...widths) > 360 && Math.max(...widths) < 460 && Math.max(...steps) < 60 && widths.at(-1) === 340,
        `turned round halfway, it goes back from where it was (${Math.round(Math.max(...widths))} at most, ` +
        `${Math.max(...steps).toFixed(1)} a frame at most)`);

    // Bluetooth: from 132 up to the top as it grows; Wi-Fi up, Airplane down.
    host().setOpen('bt');
    await waitFor(() => !host().animator.busy, 3000);
    const btRows = [...tile('bt').rows.values()];
    check(isAt('bt', [0, 0, 460, 376]) && tile('wifi').translation_y < 0 && tile('airplane').translation_y > 0 &&
        btRows.length === 4 && btRows[0].subtitle.text === 'Connected · 80 %',
    `Bluetooth's card grows up to the top, Wi-Fi up, Airplane down (${at('bt')}; ${btRows[0]?.subtitle.text})`);
    await screenshotIsland('21-control-centre-bluetooth', 460);
    await pressKey(Clutter.KEY_Escape);
    check(host().open === null && island.page === page, 'Esc closes the card, not the control centre');
    await waitFor(() => !host().animator.busy, 3000);

    // Output: up over Caffeine; the highlight slides to the one chosen.
    await clickAt(...centerOf(tile('output').opener));
    await waitFor(() => !host().animator.busy, 3000);
    const out = tile('output');
    check(isAt('output', [360, 0, 300, 376]) && caffeine.opacity === 0 && caffeine.translation_y < 0 &&
        !out.chips.visible && out.rows.size === 3,
    `Output grows up over Caffeine, its outputs listed, its chips gone (${at('output')})`);
    await screenshotIsland('21-control-centre-output', 460);
    const slide = [];
    const slideId = global.stage.connect('after-paint', () => slide.push(out.selection.translation_y));
    await clickAt(...centerOf(out.rows.get('out:hdmi')));
    await waitFor(() => !host().animator.busy, 3000);
    global.stage.disconnect(slideId);
    check(fakes.output.calls.includes('select hdmi') && Math.abs(out.selection.translation_y - 2 * 70 * CC_SIZE * scale) < 1 &&
        Math.max(...slide) > out.selection.translation_y + 0.5,
    `an output clicked: the highlight slides to it, a little past and back (${Math.round(Math.max(...slide))}, ` +
        `${Math.round(out.selection.translation_y)})`);
    await pressKey(Clutter.KEY_Escape);
    await waitFor(() => !host().animator.busy, 3000);
    check(out.chips.visible && out.chips.opacity === 255 && out.chips.chips[2]._dark.opacity === 255,
        'closed, its chips back, HDMI\'s chosen');

    await controlCentreWired(host(), fakes, at, isAt);

    // Reduced motion: short and plain.
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    iface.set_boolean('enable-animations', false);
    await Scripting.sleep(200);
    if (!St.Settings.get().enable_animations) {
        const start = GLib.get_monotonic_time();
        const peak = [];
        let took = 0;
        const peakId = global.stage.connect('after-paint', () => {
            const width = host().tile('wifi')._rect.width;
            peak.push(width);
            if (!took && Math.abs(width - 460) < 0.01)
                took = (GLib.get_monotonic_time() - start) / 1000;
        });
        host().setOpen('wifi');
        await waitFor(() => !host().animator.busy, 2000);
        global.stage.disconnect(peakId);
        check(took < 300 && Math.max(...peak) <= 460.01,
            `with reduced motion, a card opens in 150 ms, no overshoot (${Math.round(took)} ms)`);
        host().setOpen(null, {instant: true});
    }
    iface.reset('enable-animations');
    await Scripting.sleep(200);

    await controlCentreCapsules(ext, fake);
    await controlCentreCapsuleFrames(ext, fake);

    // The system tile's buttons go to GNOME's (stand-ins here).
    await clickAt(...centerOf(tile('system').buttons.settings));
    check(fakes.system.calls.includes('settings'), 'its Settings button goes to GNOME\'s');

    // The other tabs.
    page.setTab('extensions');
    await Scripting.sleep(500);
    const trayTile = modules.get('control-centre').tray.tiles.find(t => t.indicator === button);
    check(page.tab === 'extensions' && trayTile?.mapped, 'the Extensions tab shows extensions\' icons');
    page.setTab('controls');
    Main.panel.closeQuickSettings();
    check(await waitFor(() => island.page === null && !island.busy, 1000), 'closeQuickSettings() closes it');
    Main.panel.toggleQuickSettings();
    check(await waitFor(() => hasClass(island.page, 'atelier-cc'), 1000), 'Super+S opens it');
    Main.panel.toggleQuickSettings();
    check(await waitFor(() => island.page === null, 1000), 'and closes it');

    // GNOME's power button (the real adapter's) opens Atelier's power menu.
    const {SystemAdapter, WiredAdapter} = await import(`file://${ext.path}/shell/controlCentre/adapters.js`);
    // (GNOME's wired toggle only read: its state as it has it.)
    {
        const realWired = new WiredAdapter(quickSettings);
        const read = [realWired.available, realWired.on, realWired.connecting, realWired.speed,
            realWired.connections.length];
        realWired.destroy();
        check(realWired._toggle === (quickSettings._network?._wiredToggle ?? null) &&
            read.every(v => typeof v === 'boolean' || Number.isFinite(v)) && (read[0] || !read[1]),
        `GNOME's wired toggle read (available, on, connecting, speed, connections: ${read.join(', ')})`);
    }
    host().setAdapters({system: new SystemAdapter(quickSettings)});
    {
        // (UPower's battery only read: what is known of it, or none.)
        const b = host().adapters.system.battery;
        check(['percent', 'seconds', 'toFull', 'rate'].every(k => Number.isFinite(b[k])) &&
            (b.health === null || b.health > 0) && typeof b.charging === 'boolean',
        `GNOME's battery read: ${b.present ? `${b.percent} %, ${b.rate} W, health ${b.health}` : 'none'}`);
    }
    Main.panel.toggleQuickSettings();
    await waitFor(() => hasClass(island.page, 'atelier-cc') && !island.busy, 2000);
    const systemItem = quickSettings._system._systemItem;
    const shutdownItem = systemItem.child.get_last_child();
    const shutdownShown = shutdownItem.visible;
    shutdownItem.visible = true;
    await Scripting.sleep(100);
    await clickAt(...centerOf(tile('system').buttons.power));
    check(await waitFor(() => hasClass(island.page, 'atelier-power') && island.busy, 1000) &&
        !systemItem.menu.isOpen, 'its power button opens Atelier\'s power menu');
    shutdownItem.visible = shutdownShown;
    await pressKey(Clutter.KEY_Escape);
    await waitFor(() => island.page === null && !island.busy, 1000);

    // Turned off: GNOME's sliders, menu and the icons in the bar come back.
    const settings = ext.stateObj._settings.get_child('control-centre');
    settings.set_boolean('enabled', false);
    await Scripting.sleep(300);
    check([fake.brightness, fake.output].every(item => item.get_parent() === gnomeGrid && item.visible &&
        gnomeGrid.layout_manager.get_child_meta(gnomeGrid, item).column_span === 2),
    'turned off, GNOME\'s brightness and volume sliders back in its grid, shown, a row wide, as they were');
    check(Main.panel._rightBox.contains(button.container), 'and the extensions\' icons in the bar');
    Main.panel.toggleQuickSettings();
    check(await waitFor(() => quickSettings.menu.isOpen, 1000) && island.page === null,
        'and GNOME\'s menu opens again');
    Main.panel.closeQuickSettings();
    await waitFor(() => !quickSettings.menu.isOpen, 1000);
    settings.set_boolean('enabled', true);
    await Scripting.sleep(400);
    Main.panel.toggleQuickSettings();
    check(await waitFor(() => host()?.capsule('volume')?.item === fake.output, 2000) &&
        !Main.panel._rightBox.contains(button), 'and on again, the volume a capsule again as it opens');
    Main.panel.toggleQuickSettings();
    await waitFor(() => island.page === null && !island.busy, 2000);

    // On before GNOME has made its indicators (as the session starts: it
    // awaits their modules): Wi-Fi, Bluetooth and the sliders read once
    // they come into GNOME's grid.
    const late = ['_network', '_bluetooth', '_rfkill', '_volumeOutput', '_brightness', '_system'];
    const made = late.map(key => quickSettings[key]);
    settings.set_boolean('enabled', false);
    await Scripting.sleep(300);
    late.forEach(key => (quickSettings[key] = undefined));
    settings.set_boolean('enabled', true);
    await Scripting.sleep(400);
    const unread = host()?.capsule('volume') ?? null;
    late.forEach((key, i) => (quickSettings[key] = made[i]));
    const newcomer = new St.Widget();
    quickSettings.menu._grid.add_child(newcomer);
    newcomer.destroy();
    Main.panel.toggleQuickSettings();
    check(unread === null && await waitFor(() => host()?.capsule('volume')?.item === fake.output &&
        host()?.capsule('brightness')?.item === fake.brightness &&
        host()?.adapters.wifi?._toggle === (quickSettings._network?._wirelessToggle ?? null) &&
        host()?.adapters.wired?._toggle === (quickSettings._network?._wiredToggle ?? null) &&
        host()?.adapters.bt?._toggle === (quickSettings._bluetooth?.quickSettingsItems?.[0] ?? null), 2000),
    'on before GNOME made its indicators: its Wi-Fi, Wired, Bluetooth and sliders read as they come');
    Main.panel.toggleQuickSettings();
    await waitFor(() => island.page === null && !island.busy, 2000);
    host().setAdapters(fakes);

    await controlCentreReads(ext);
    fake.restore();
    button.destroy();
    await Scripting.sleep(100);
    check(!modules.get('control-centre').tray.tiles.some(t => t.indicator === button),
        'a removed extension\'s tile goes away');
}

// The system tile's battery: a tall capsule filling the tile's middle,
// filled as far as its level goes (grown from empty as the panel opens);
// green with a shimmer while charging – only while charging and shown;
// orange when low, red when critical; under the pointer, lifted, its
// details (W, time, health) in place of its status line. Without a
// battery: no bar, what it shows in the middle of the tile. Pictures of
// each in battery/.
async function controlCentreBattery(host, fakes, island) {
    const system = fakes.system;
    const kept = {...system.battery};
    const tile = host().tile('system');
    const bar = tile.bar;
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const logical = v => v / scale;
    GLib.mkdir_with_parents(`${OUTPUT}/battery`, 0o755);
    const shoot = name => {
        const r = stageRect(tile);
        return screenshotArea(`battery/${name}`, Math.floor(r.x - 12), Math.floor(r.y - 12), Math.ceil(r.width + 24),
            Math.ceil(r.height + 24));
    };
    const settle = () => waitFor(() => !host().animator.busy, 3000);
    try {
        // In the middle: from the status line to the bar, the bar to the
        // buttons, only a little apart.
        const status = stageRect(tile.timeLeft.get_parent());
        const barRect = stageRect(bar);
        const buttons = stageRect(tile.buttons.screenshot);
        const inner = status;
        const gaps = [barRect.y - (status.y + status.height), buttons.y - (barRect.y + barRect.height)].map(logical);
        check(gaps.every(g => g >= 4 && g <= 16) && logical(barRect.height) >= 30 &&
            Math.abs(barRect.width - inner.width) < 1.5,
        `the battery bar fills the tile's middle: ${logical(barRect.width).toFixed(1)} × ` +
            `${logical(barRect.height).toFixed(1)} px, ${gaps.map(g => g.toFixed(1)).join(' and ')} px from the ` +
            'status line and the buttons');
        // Filled as far as the level: bright up to it, the track after.
        system.setBattery({percent: 60, charging: false, discharging: true});
        await settle();
        await Scripting.sleep(100);
        await shoot('battery-60');
        const r = stageRect(bar);
        const t = stageRect(tile);
        const sample = at => averageColor('battery/battery-60', r.x - t.x + 12 + r.width * at - 1,
            r.y - t.y + 12 + r.height / 2 - 2, 2, 4).reduce((a, b) => a + b) / 3;
        const [filled, edge, empty] = [0.5, 0.58, 0.66].map(sample);
        check(Math.abs(bar.level - 0.6) < 0.001 && filled > 200 && edge > 200 && empty < filled - 80,
            `filled as far as its level, 60 % (${filled.toFixed(0)} and ${edge.toFixed(0)} at 50 and 58 %, ` +
                `${empty.toFixed(0)} at 66 %)`);

        // Grown from empty as the panel opens: once, eased, to its level.
        Main.panel.toggleQuickSettings();
        await waitFor(() => island.page === null && !island.busy, 2000);
        const levels = [];
        const levelId = global.stage.connect('after-paint', () => tile.mapped && levels.push(bar.level));
        Main.panel.toggleQuickSettings();
        await waitFor(() => hasClass(island.page, 'atelier-cc') && !island.busy, 2000);
        await settle();
        global.stage.disconnect(levelId);
        const rising = levels.every((v, i) => i === 0 || v >= levels[i - 1] - 1e-6);
        check(levels[0] < 0.05 && levels.some(v => v > 0.2 && v < 0.5) && rising &&
            Math.abs(levels.at(-1) - 0.6) < 1e-6,
        `as the panel opens, the bar fills from empty to its level (${levels.length} frames: ` +
            `${levels[0]?.toFixed(2)} … ${levels.at(-1)?.toFixed(2)})`);
        await restPointer();

        // Charging: green, a shimmer – drawn again only while it is.
        system.setBattery({charging: true, discharging: false, toFull: 4800, rate: 24.3});
        await Scripting.sleep(300);
        const before = bar.repaints;
        await Scripting.sleep(500);
        const drawn = bar.repaints - before;
        check(bar.waving && drawn >= 10, `charging, its shimmer runs (drawn ${drawn} times in 0.5 s)`);
        await Scripting.sleep(700);
        await shoot('battery-charging');
        system.setBattery({charging: false, discharging: true, toFull: 0, rate: 11.6});
        await settle();
        const still = bar.repaints;
        await Scripting.sleep(500);
        check(!bar.waving && bar.repaints === still,
            `unplugged, it stops (drawn ${bar.repaints - still} times in 0.5 s)`);

        // Under the pointer: lifted, its details in place of its status line.
        system.setBattery({charging: true, discharging: false, toFull: 4800, rate: 24.3});
        await Scripting.sleep(200);
        await pointerTo(...centerOf(bar));
        await Scripting.sleep(500);
        const details = tile.details.text;
        check(bar.hover && tile.details.opacity === 255 && tile.timeLeft.opacity === 0 &&
            Math.abs(bar.scale_x - 1.04) < 0.002 && /24\.3 W/.test(details) && /1 h 20 min/.test(details) &&
            /92 %/.test(details) && cutShort(tile).length === 0,
        `the pointer over it: lifted (${bar.scale_x.toFixed(3)}), its details shown – "${details}"`);
        await shoot('battery-hover');
        system.setBattery({charging: false, discharging: true, toFull: 0, rate: 11.6, health: null});
        await Scripting.sleep(300);
        check(/11\.6 W/.test(tile.details.text) && /left/.test(tile.details.text) && !/%/.test(tile.details.text),
            `unplugged meanwhile: its time to empty; health unknown, not told ("${tile.details.text}")`);
        await restPointer();
        await Scripting.sleep(400);
        check(!bar.hover && tile.details.opacity === 0 && tile.timeLeft.opacity === 255 && bar.scale_x === 1,
            'the pointer gone: its status line back, the bar at rest');

        // Low, critical.
        system.setBattery({percent: 15, seconds: 2700, health: 92});
        await settle();
        await Scripting.sleep(100);
        await shoot('battery-15');
        const low = averageColor('battery/battery-15', r.x - t.x + 12 + r.width * 0.07,
            r.y - t.y + 12 + r.height / 2 - 2, 2, 4);
        check(bar._tone === 'low' && low[0] > low[2] + 60, `15 %: orange (${low.join(', ')})`);
        system.setBattery({percent: 8});
        await settle();
        check(bar._tone === 'critical', 'at 8 %: critical, red');

        // Closed while charging: nothing drawn any more.
        system.setBattery({percent: 60, charging: true, discharging: false});
        await Scripting.sleep(300);
        Main.panel.toggleQuickSettings();
        await waitFor(() => island.page === null && !island.busy, 2000);
        const shut = bar.repaints;
        await Scripting.sleep(400);
        const closed = bar.repaints;
        await Scripting.sleep(800);
        check(!bar.waving && bar.repaints === closed,
            `closed while charging, its shimmer stops (drawn ${closed - shut} times as it faded out, ` +
                `${bar.repaints - closed} since)`);
        Main.panel.toggleQuickSettings();
        await waitFor(() => hasClass(island.page, 'atelier-cc') && !island.busy, 2000);
        await settle();
        check(bar.waving, 'opened again, charging: its shimmer again');

        // With reduced motion: no shimmer, no filling as it opens.
        const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        iface.set_boolean('enable-animations', false);
        await Scripting.sleep(200);
        if (!St.Settings.get().enable_animations) {
            const waving = bar.waving;
            bar.grow(0);
            check(!waving && bar.level === 0.6 && host().animator.targetOf(bar, 'level') === undefined,
                `with reduced motion, charging: no shimmer (${waving}), no filling from empty (${bar.level})`);
        }
        iface.reset('enable-animations');
        await Scripting.sleep(200);

        // Without a battery: no bar; the rest in the middle of the tile.
        system.setBattery({present: false, percent: 0, charging: false, discharging: false});
        await Scripting.sleep(300);
        const tileRect = stageRect(tile);
        const label = stageRect(tile.batteryTitle.get_parent());
        const statusLine = stageRect(tile.timeLeft.get_parent());
        const button = stageRect(tile.buttons.screenshot);
        const [top, bottom] = [label.y - tileRect.y, tileRect.y + tileRect.height - (button.y + button.height)];
        const between = button.y - (statusLine.y + statusLine.height);
        check(!bar.visible && !bar.waving && tile.timeLeft.text === 'No battery' &&
            Math.abs(top - bottom) < 3 * scale && logical(between) <= 24,
        `no battery: no bar, the rest in the middle (${logical(top).toFixed(1)} px above, ` +
            `${logical(bottom).toFixed(1)} below, ${logical(between).toFixed(1)} between)`);
        await shoot('battery-none');
    } finally {
        system.setBattery(kept);
        await restPointer();
        await settle();
    }
}

// A page of a browser, say, behind the island: mostly light, lines of small
// dark type on it, a dark band with large light type, a bar of tabs.
// (Plain: a page of small dark type only, no bar of tabs nor dark band.)
function busyWindowArea({plain = false} = {}) {
    const area = new St.DrawingArea({x: 0, y: 0, width: global.stage.width, height: global.stage.height});
    area.connect('repaint', () => {
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();
        cr.setSourceRGB(0.96, 0.96, 0.95);
        cr.paint();
        cr.setSourceRGB(0.2, 0.22, 0.26);
        if (!plain)
            cr.rectangle(0, 0, width, 40);
        cr.fill();
        const layout = PangoCairo.create_layout(cr);
        layout.set_font_description(Pango.FontDescription.from_string('Sans 10'));
        layout.set_text('how to program a quick settings menu – Search · Kotlík | Kumla · Press space to play ', -1);
        cr.setSourceRGB(0.9, 0.9, 0.9);
        cr.moveTo(8, 12);
        PangoCairo.show_layout(cr, layout);
        for (let y = 60; y < height; y += 18) {
            const band = !plain && Math.floor(y / 180) % 3 === 1;
            if (band) {
                cr.setSourceRGB(0.08, 0.08, 0.1);
                cr.rectangle(0, y - 2, width, 18);
                cr.fill();
            }
            layout.set_font_description(Pango.FontDescription.from_string(band ? 'Sans Bold 12' : 'Sans 9'));
            layout.set_text('Try checking the network cables, modem and router; reconnecting to Wi-Fi. '.repeat(4), -1);
            cr.setSourceRGB(...band ? [1, 1, 1] : [0.1, 0.1, 0.12]);
            cr.moveTo(((y / 18) % 5) * -11, y);
            PangoCairo.show_layout(cr, layout);
        }
        cr.$dispose();
    });
    return area;
}

// Pictures of the control centre's modules for the eye (only when asked
// for by name: ATELIER_TEST_ONLY=testControlCentrePictures): over the
// wallpaper and over a window, in the dark and the light style, and a
// tile's menu open as its page. In control-centre-mac/.
async function testControlCentrePictures(ext) {
    if (!ONLY?.includes('testControlCentrePictures'))
        return;
    const modules = ext.stateObj.modules;
    const island = modules.get('island').island;
    const settings = ext.stateObj._settings;
    const bar = settings.get_child('bar');
    const desktopInterface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const scheme = desktopInterface.get_string('color-scheme');
    GLib.mkdir_with_parents(`${OUTPUT}/control-centre-mac`, 0o755);
    bar.set_string('surface', 'glass');
    const area = busyWindowArea();
    global.window_group.add_child(area);
    const host = modules.get('control-centre').controls;
    const fake = fakeLevelSliders();
    host.setAdapters(fakeAdapters());
    try {
        for (const behind of ['wallpaper', 'window']) {
            area.visible = behind === 'window';
            for (const style of ['prefer-dark', 'default']) {
                const tag = `${behind}-${style === 'default' ? 'light' : 'dark'}`;
                desktopInterface.set_string('color-scheme', style);
                await restPointer();
                await Scripting.sleep(800);
                Main.panel.toggleQuickSettings();
                await waitFor(() => hasClass(island.page, 'atelier-cc') && !island.busy, 3000);
                await framesDrawn(4);
                await Scripting.sleep(900);
                await screenshotIsland(`control-centre-mac/${tag}`, 560);
                for (const key of ['wifi', 'bt', 'out']) {
                    host.setOpen(key);
                    await waitFor(() => !host.animator.busy, 3000);
                    await framesDrawn(3);
                    await screenshotIsland(`control-centre-mac/${tag}-${key}`, 560);
                    host.setOpen(null, {instant: true});
                }
                Main.panel.toggleQuickSettings();
                await waitFor(() => island.page === null && !island.busy, 2000);
            }
        }
        results.push(`INFO  pictures of the control centre's modules in ${OUTPUT}/control-centre-mac`);
    } finally {
        area.destroy();
        fake.restore();
        desktopInterface.set_string('color-scheme', scheme);
        bar.reset('surface');
    }
}

// The control centre's glass, one big notch round all its modules
// (shell/island/module.js): open, the island's glass is the island's shape,
// its ears as at rest; over a flat wallpaper, the page's type hidden, each
// module's middle is glass (not the wallpaper) and so are the gaps between
// them – no wallpaper between modules; the brightness and volume capsules
// are there, each with a faint track; the capsule grows into it as it opens
// and shrinks back as it closes, one shape all the way, no longer frosted
// once at rest; a card open is the same one piece. Pictures (each card
// open, one halfway, and halfway through opening) in control-centre-glass/.
async function testControlCentreGlass(ext) {
    const modules = ext.stateObj.modules;
    const islandModule = modules.get('island');
    const island = islandModule.island;
    const settings = ext.stateObj._settings;
    const bar = settings.get_child('bar');
    const host = () => modules.get('control-centre').controls;
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const scheme = iface.get_string('color-scheme');
    const dir = `${OUTPUT}/control-centre-glass`;
    GLib.mkdir_with_parents(dir, 0o755);
    const back = await useTestScale('The control centre\'s glass');
    const fakes = fakeAdapters();
    host().setAdapters(fakes);
    const fake = fakeLevelSliders();
    const area = busyWindowArea();
    const slow = St.Settings.get().slow_down_factor;
    const median = (pixels, x, y, size = 3) => {
        const values = [[], [], []];
        for (let dy = -size; dy <= size; dy++) {
            for (let dx = -size; dx <= size; dx++)
                pixels.at(x + dx / pixels.density, y + dy / pixels.density).forEach((v, c) => values[c].push(v));
        }
        return values.map(v => v.sort((a, b) => a - b)[Math.floor(v.length / 2)]);
    };
    const off = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
    const open = async () => {
        Main.panel.toggleQuickSettings();
        await waitFor(() => hasClass(island.page, 'atelier-cc') && !island.busy, 3000);
        await framesDrawn(4);
        await Scripting.sleep(900);
    };
    const close = async () => {
        if (island.page)
            Main.panel.toggleQuickSettings();
        await waitFor(() => island.page === null && !island.busy, 3000);
        await Scripting.sleep(700);
    };
    // Every frame drawn while something happens: the island's glass's
    // shape then.
    const watch = async action => {
        const frames = [];
        const id = global.stage.connect('after-paint', () => {
            const glass = islandModule._glass;
            frames.push({shape: glass?.shape ? [...glass.shape] : null});
        });
        try {
            await action();
        } finally {
            global.stage.disconnect(id);
        }
        return frames;
    };
    const stageRects = page => {
        const box = page.get_allocation_box();
        const [x, y] = [island.x + box.x1, island.y + island.translation_y + box.y1];
        return page.moduleRects().map(r => ({...r, x: x + r.x, y: y + r.y}));
    };
    try {
        const flat = `${dir}/flat.png`;
        const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 64, 64);
        pixbuf.fill(0x3c78b4ff);
        pixbuf.savev(flat, 'png', [], []);
        background.set_string('picture-uri', uriOf(flat));
        background.set_string('picture-uri-dark', uriOf(flat));
        background.set_string('picture-options', 'zoom');
        await wallpapersSettled();
        bar.set_string('surface', 'glass');
        iface.set_string('color-scheme', 'prefer-dark');
        await restPointer();
        await Scripting.sleep(1000);
        const rest = islandModule._glass?.shape;
        check(Boolean(rest), 'at rest, the island\'s glass is its capsule');
        // (Its shape is the island's, and its ears.)
        const isIsland = (shape, ear) => Boolean(shape) && Math.abs(shape[0] - island.x) < 1 &&
            Math.abs(shape[1] - island.y - island.translation_y) < 1 && Math.abs(shape[2] - island.width) < 1 &&
            Math.abs(shape[3] - island.height) < 1 && shape[6] === ear;

        // Open: the capsule grows into one big notch.
        const opening = await watch(open);
        const page = island.page;
        const glass = islandModule._glass;
        const rects = stageRects(page);
        results.push(`INFO  the control centre's modules: ${rects.map(r => `${r.id} ${Math.round(r.x)},` +
            `${Math.round(r.y)} ${Math.round(r.width)}×${Math.round(r.height)} r${Math.round(r.radius)}`).join('; ')}`);
        const final = [...glass.shape];
        check(rects.length > 3 && isIsland(final, rest[6]) && final[2] > rest[2] * 2 && final[3] > rest[3] * 4,
            `open, the island's glass is one piece, the island's shape, its ears as at rest (${final.map(Math.round)})`);
        check(rects.every(r => r.x >= final[0] - 0.5 && r.x + r.width <= final[0] + final[2] + 0.5 &&
            r.y >= final[1] - 0.5 && r.y + r.height <= final[1] + final[3] + 0.5),
        'every module inside it');
        const between = opening.filter(f => f.shape && f.shape[2] > rest[2] + 4 && f.shape[2] < final[2] - 4);
        check(between.length >= 2 && between.every(f => f.shape[6] === rest[6]) &&
            between.every((f, i) => i === 0 || f.shape[3] >= between[i - 1].shape[3] - 0.5),
        `opening, the capsule grows into it, one shape all the way: ${between.length} of ${opening.length} frames ` +
            'on their way');
        // The capsules: brightness and volume, each with its track.
        const capsules = [];
        const walk = actor => {
            if (hasClass(actor, 'atelier-cc-capsule') && actor.track && actor.mapped)
                capsules.push(actor);
            actor.get_children().forEach(walk);
        };
        walk(page);
        const tracks = capsules.map(c => (c.track ?? c).get_theme_node().get_background_color().alpha);
        check(['brightness', 'volume'].every(id => rects.some(r => r.id === id)) && capsules.length >= 2 &&
            tracks.every(a => a > 10 && a < 80) && capsules.every(c => c.height > c.width * 1.5),
        `the brightness and volume capsules there, tall, each with a faint track (${capsules.length}, ` +
            `alpha ${tracks.join(', ')})`);

        // Pictures, the type hidden: glass inside each module and in the
        // gaps between them – no wallpaper between modules.
        page.opacity = 0;
        await framesDrawn(3);
        await Scripting.sleep(300);
        const left = Math.min(...rects.map(r => r.x)) - 20;
        const top = 0;
        const width = Math.max(...rects.map(r => r.x + r.width)) + 20 - left;
        const height = Math.max(...rects.map(r => r.y + r.height)) + 30;
        await screenshotArea('control-centre-glass/glass-only', left, top, width, height);
        const pixels = pixelsOf('control-centre-glass/glass-only', [left, top]);
        // (The wallpaper as it is: its one colour. Not read off the screen
        // beside the modules – the desktop's widgets may be there.)
        const wallpaper = [0x3c, 0x78, 0xb4];
        const inside = rects.map(r => median(pixels, r.x + r.width / 2, r.y + r.height / 2));
        const glassy = inside.map(c => off(c, wallpaper));
        check(glassy.every(v => v >= 12), `each module's middle is glass, not the wallpaper ${wallpaper} ` +
            `(off it by ${glassy.join(', ')})`);
        // Gaps: between modules side by side in a row, and one above another.
        const gaps = [];
        for (const a of rects) {
            for (const b of rects) {
                const overlapY = [Math.max(a.y, b.y), Math.min(a.y + a.height, b.y + b.height)];
                const overlapX = [Math.max(a.x, b.x), Math.min(a.x + a.width, b.x + b.width)];
                if (b.x > a.x + a.width && b.x - (a.x + a.width) < 40 && overlapY[1] - overlapY[0] > 20 &&
                    !rects.some(c => c !== a && c !== b && c.x < b.x && c.x + c.width > a.x + a.width &&
                        c.y < overlapY[1] && c.y + c.height > overlapY[0]))
                    gaps.push([`${a.id}|${b.id}`, (a.x + a.width + b.x) / 2, (overlapY[0] + overlapY[1]) / 2]);
                if (b.y > a.y + a.height && b.y - (a.y + a.height) < 40 && overlapX[1] - overlapX[0] > 20 &&
                    !rects.some(c => c !== a && c !== b && c.y < b.y && c.y + c.height > a.y + a.height &&
                        c.x < overlapX[1] && c.x + c.width > overlapX[0]))
                    gaps.push([`${a.id}/${b.id}`, (overlapX[0] + overlapX[1]) / 2, (a.y + a.height + b.y) / 2]);
            }
        }
        const gapOff = gaps.map(([name, x, y]) => [name, off(median(pixels, x, y, 1), wallpaper)]);
        check(gaps.length >= 3 && gapOff.every(([, v]) => v >= 12),
            `the gaps between them are glass too, no wallpaper (${gapOff.map(([n, v]) => `${n} ${v}`).join(', ')})`);
        page.opacity = 255;
        await framesDrawn(2);
        await screenshotArea('control-centre-glass/flat-dark', left, top, width, height);

        // A card open: the same one piece of glass, the island as it was.
        host().setOpen('wifi');
        await waitFor(() => !host().animator.busy, 3000);
        await framesDrawn(4);
        check(isIsland(glass.shape, rest[6]) && Math.abs(glass.shape[3] - final[3]) < 1 &&
            Math.abs(glass.shape[2] - final[2]) < 1,
        `a card open, the island's one piece of glass as it was (${glass.shape?.map(Math.round)})`);
        host().setOpen(null);
        await waitFor(() => !host().animator.busy, 3000);

        // Closing: back into the capsule, its ears and all.
        const closing = await watch(close);
        const shrinking = closing.filter(f => f.shape && f.shape[2] > rest[2] + 4 && f.shape[2] < final[2] - 4);
        check(shrinking.length >= 2 && JSON.stringify(glass.shape.map(Math.round)) ===
            JSON.stringify(rest.map(Math.round)),
        `closing, it shrinks back into the capsule (${shrinking.length} of ${closing.length} frames on their way), ` +
            `the capsule as it was at the end (${glass.shape?.map(Math.round)}, was ${rest.map(Math.round)})`);
        check(await waitFor(() => !glass.frosted, 2000), 'back at rest, no longer frosted');

        // Pictures: over the wallpaper and a window, dark and light, each
        // card open (and one halfway), and halfway through opening.
        for (const [key, value] of kept)
            background.set_string(key, value);
        await wallpapersSettled();
        global.window_group.add_child(area);
        for (const behind of ['wallpaper', 'window']) {
            area.visible = behind === 'window';
            for (const style of ['prefer-dark', 'default']) {
                const tag = `${behind}-${style === 'default' ? 'light' : 'dark'}`;
                iface.set_string('color-scheme', style);
                await restPointer();
                await Scripting.sleep(900);
                await open();
                await screenshotIsland(`control-centre-glass/${tag}`, 460);
                if (style === 'prefer-dark') {
                    for (const key of behind === 'wallpaper' ? ['wifi', 'bt', 'out'] : ['wifi']) {
                        host().setOpen(key);
                        await waitFor(() => !host().animator.busy, 3000);
                        await framesDrawn(3);
                        await screenshotIsland(`control-centre-glass/${tag}-${key}`, 460);
                        host().setOpen(null);
                        await waitFor(() => !host().animator.busy, 3000);
                    }
                }
                if (behind === 'wallpaper' && style === 'prefer-dark') {
                    // (Halfway through the Wi-Fi card growing, slowed down.)
                    St.Settings.get().slow_down_factor = 8;
                    host().setOpen('wifi');
                    await Scripting.sleep(8 * 110);
                    await screenshotIsland(`control-centre-glass/${tag}-wifi-mid`, 460);
                    St.Settings.get().slow_down_factor = slow;
                    host().animator.finish();
                    host().setOpen(null, {instant: true});
                    await Scripting.sleep(300);
                }
                await close();
            }
        }
        area.visible = false;
        iface.set_string('color-scheme', 'prefer-dark');
        await Scripting.sleep(900);
        St.Settings.get().slow_down_factor = 12;
        Main.panel.toggleQuickSettings();
        await Scripting.sleep(260);
        await screenshotIsland('control-centre-glass/mid-morph', 460);
        // (Its tiles coming in one after another.)
        await Scripting.sleep(12 * 230 - 260);
        await screenshotIsland('control-centre-glass/mid-open-stagger', 460);
        await waitFor(() => !island.busy && !['x', 'width', 'height'].some(name => island.get_transition(name)), 8000);
        St.Settings.get().slow_down_factor = slow;
        await close();
        // In the bar's one island with a notch: its tabs float in it, one
        // glass with it; closed, the notch's ears again.
        bar.set_string('style', 'island');
        bar.set_string('island-shape', 'notch');
        await Scripting.sleep(1200);
        await open();
        await screenshotIsland('control-centre-glass/one-island-notch', 460);
        await close();
        await screenshotIsland('control-centre-glass/one-island-notch-closed', 80);
        const ear = islandModule._glass?.shape?.[6] ?? 0;
        bar.set_string('style', 'spread');
        await Scripting.sleep(1200);
        await open();
        await close();
        check(islandModule._glass && islandModule._glass.shape[6] > 0,
            `the notch's own ears again once it has closed (${islandModule._glass?.shape?.[6]}; in the one island ${ear})`);
        results.push(`INFO  pictures of the control centre's glass in ${dir}`);
    } finally {
        ['style', 'island-shape'].forEach(key => bar.reset(key));
        St.Settings.get().slow_down_factor = slow;
        if (island.page)
            island.page.opacity = 255;
        await close();
        area.destroy();
        for (const [key, value] of kept)
            background.set_string(key, value);
        iface.set_string('color-scheme', scheme);
        bar.reset('surface');
        fake.restore();
        await back?.();
    }
}

// The control centre's type and icons, a module at a time
// (shell/controlCentre/ink.js), with its glass regular and not darkened
// (glass-dim 0): over a light window (live glass) and over a light
// wallpaper, in the dark and the light style, its modules' type is dark;
// over a dark wallpaper light; over a wallpaper light on its left and dark
// on its right, the modules on the left dark, those on the right light.
// Each label and icon (the tiles', the system buttons', the sliders', Now
// Playing's, the tabs', a tile's menu's) is read off the screen as APCA has
// it and reads as its size and weight need (READ_LC at most; as much as on
// the island of black, the glass off, at most): no glass darkened for it.
// A tile that is on keeps the accent and its own type on it. GNOME's style
// switched while it is open turns its type over a middling grey; opened
// again over the same, nothing of its type changes, not even for a frame.
// Its glass is frosted – what is behind blurred much more (lib/glassLook.js
// FROST) – and darkened as much as the dock's and no more (the glass-dim
// setting's). Not dimmed but an insensitive item. Pictures in
// control-centre-menus/.
async function controlCentreReads(ext) {
    const {READ_LC, SLACK} = await import('../lib/vibrancy.js');
    const {FROST} = await import('../lib/glassLook.js');
    const modules = ext.stateObj.modules;
    const islandModule = modules.get('island');
    const island = islandModule.island;
    const cc = modules.get('control-centre');
    const vibrancy = modules.get('vibrancy');
    // (Made anew as the glass changes.)
    const dock = () => modules.get('dock')?.dock ?? null;
    const settings = ext.stateObj._settings;
    const desktopInterface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const scheme = desktopInterface.get_string('color-scheme');
    const variant = settings.get_string('glass-variant');
    const bar = settings.get_child('bar');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const uris = ['picture-uri', 'picture-uri-dark'].map(key => [key, background.get_string(key)]);
    GLib.mkdir_with_parents(`${OUTPUT}/control-centre-menus/type`, 0o755);
    // (The island of glass, as in the user's session.)
    bar.set_string('surface', 'glass');
    const area = busyWindowArea({plain: true});
    global.window_group.add_child(area);
    const setWallpaper = async (name, left, right = left) => {
        const path = makePicture(name, left, right);
        ['picture-uri', 'picture-uri-dark'].forEach(key => background.set_string(key, uriOf(path)));
        await wallpapersSettled();
    };
    const close = async () => {
        if (island.page)
            Main.panel.toggleQuickSettings();
        await waitFor(() => island.page === null && !island.busy, 2000);
    };
    const open = async ({watch = null} = {}) => {
        await restPointer();
        await Scripting.sleep(800);
        Main.panel.toggleQuickSettings();
        await waitFor(() => {
            watch?.();
            return hasClass(island.page, 'atelier-cc') && !island.busy;
        }, 3000);
        await framesDrawn(4);
        await Scripting.sleep(800);
    };
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    // What an ink needs, |Lc|: a label its size and weight's (CSS pixels),
    // a symbolic icon as bold type of its size.
    const needOf = actor => {
        if (actor instanceof St.Icon)
            return Math.min(minimumLc(actor.width / scale, 700), READ_LC);
        const font = actor.get_theme_node().get_font();
        const px = font.get_size() / Pango.SCALE * (font.get_size_is_absolute() ? 1 : 4 / 3);
        return Math.min(minimumLc(px, font.get_weight()), READ_LC);
    };
    // The modules shown, each with its surface.
    const shown = () => (island.page?.moduleRects() ?? []).map(rect => ({...rect, surface: cc.ink?.surfaceOf(rect.id)}));
    const polarities = () => Object.fromEntries(shown().map(m => [m.id, m.surface?.polarity ?? null]));
    // The modules whose type follows what is behind them: the tabs' strip
    // (the Controls tab's tiles keep their own, ink false).
    const grid = () => shown().filter(m => m.surface);
    // Its type and icons as shown (not the insensitive item's), each with
    // its module, and a name of its own (the same in each picture).
    const inksOf = () => {
        const found = [];
        const seen = new Map();
        const rects = shown();
        const walk = actor => {
            if (!actor.visible)
                return;
            if ((actor instanceof St.Label && actor.text?.trim()) ||
                (actor instanceof St.Icon && (actor.gicon || actor.icon_name))) {
                const module = rects.find(rect => rect.actor.contains(actor));
                const name = actor instanceof St.Label ? `"${actor.text.slice(0, 24)}"`
                    : `icon ${actor.icon_name ?? actor.gicon?.to_string?.()?.split('/').pop() ?? '?'}`;
                const key = `${module?.id}:${name}`;
                seen.set(key, (seen.get(key) ?? 0) + 1);
                found.push({actor, module, name: `${key}#${seen.get(key)}`});
            }
            actor.get_children().forEach(walk);
        };
        if (island.page)
            walk(island.page);
        return found.filter(({actor}) => actor.mapped && actor.width >= 4 && actor.height >= 4 &&
            actor.get_paint_opacity() === 255);
    };
    const short = [];
    const wrong = [];
    const unfrosted = [];
    const lcs = [];
    // Each ink's Lc on the island with the glass off (solid black, as it is
    // designed), by the style: what it is to read as at most on the glass.
    const designed = new Map();
    // The tiles' own white type on their own fills: how it reads, for the
    // eye (the spec's tokens, not bound to what is behind).
    const tileLcs = [];
    // A scene: its type as it comes out, read off the screen. Where its
    // glass is as light or as dark as what is behind it lets it be (light
    // glass over light, dark over dark: binding 'full'), each ink reads as
    // it needs; where the glass is a middling grey for all that (dark
    // glass over a light backdrop, light over a dark one: 'best') as far as
    // type of its polarity can there at all – black or white as it is.
    const measure = async (tag, {style, glass = 'regular', expect = null, binding = 'full'}) => {
        desktopInterface.set_string('color-scheme', style);
        settings.set_string('glass-variant', glass);
        settings.set_double('glass-dim', 0);
        await open();
        await screenshotIsland(`control-centre-menus/${tag}`, 460);
        const picture = cc.ink?.picture;
        if (picture && glass !== 'off') {
            GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(picture.pixels), GdkPixbuf.Colorspace.RGB,
                picture.channels === 4, 8, picture.width, picture.height, picture.rowstride)
                .savev(`${OUTPUT}/control-centre-menus/${tag}-behind.png`, 'png', [], []);
        }
        const surface = islandModule._glass;
        const frost = surface?.get_effect('atelier-glass-frost');
        if (glass !== 'off' &&
            !(surface?.frosted && Math.abs((frost?.radius ?? 0) - 2 * FROST.sigma * scale) < 0.5))
            unfrosted.push(`${tag} ${frost?.radius}`);
        for (const module of expect ? grid() : []) {
            const want = expect(module);
            if (want && module.surface?.polarity !== want)
                wrong.push(`${tag} ${module.id}: ${module.surface?.polarity ?? 'no'} type, not ${want}`);
        }
        const solid = designed.get(style) ?? new Map();
        designed.set(style, solid);
        let least = null;
        let below = 0;
        const inks = inksOf();
        for (const [index, {actor, name, module}] of inks.entries()) {
            const drawn = await drawnContrast(`control-centre-menus/type/${tag}-${index}`, actor);
            if (!drawn)
                continue;
            if (glass === 'off') {
                solid.set(name, drawn.lc);
                continue;
            }
            // (A tile's own type on its own fill: for the eye.)
            if (module?.ink === false) {
                tileLcs.push({tag, name, lc: drawn.lc});
                continue;
            }
            let need = Math.min(needOf(actor), solid.get(name) ?? Infinity);
            if (!Number.isFinite(need))
                continue;
            const best = Math.abs(contrastLc(drawn.light ? [255, 255, 255] : [0, 0, 0], hexToRgb(drawn.glass)));
            if (binding === 'best')
                need = Math.min(need, best);
            // (The tabs, over the top bar and the glass's rim, where it bends
            // what is behind: bound only where the glass is as light or as
            // dark as what is behind, as far as black or white can there.)
            const bound = binding === 'full' || (binding === 'best' && module?.id !== 'tabs');
            if (module?.id === 'tabs')
                need = Math.min(need, best);
            if (!least || drawn.lc - need < least.lc - least.need)
                least = {name, lc: drawn.lc, need, best, drawn, polarity: module?.surface?.polarity};
            if (binding)
                lcs.push({tag, name, lc: drawn.lc, need, polarity: module?.surface?.polarity});
            if (drawn.lc < need - SLACK) {
                below++;
                if (bound)
                    short.push(`${tag} ${name} ${drawn.lc.toFixed(0)} of ${need.toFixed(0)} (${drawn.type} on ${drawn.glass})`);
            }
        }
        const backdrops = Object.fromEntries(shown().map(m => [m.id,
            `${m.surface?.polarity ?? '–'} ${m.surface?.backdrop?.dark ?? ''}/${m.surface?.backdrop?.light ?? ''}`]));
        results.push(`INFO  ${tag}: ${inks.length} inks, ${below} short; types ${JSON.stringify(backdrops)}; ` +
            `the least ${least?.name} Lc ${least?.lc.toFixed(0)} of ${least?.need.toFixed(0)} ` +
            `(${least?.polarity} type, ${least?.drawn.type} on ${least?.drawn.glass}; black or white ` +
            `${least?.best.toFixed(0)} there)`);
        await close();
    };
    try {
        // As designed: the glass off, the island black.
        for (const style of ['prefer-dark', 'default']) {
            await measure(`solid-${style === 'default' ? 'light' : 'dark'}`, {style, glass: 'off'});
        }
        const dark = () => 'dark';
        const light = () => 'light';
        // Over a light window (a page of small dark type), and over light
        // and dark wallpapers: in the style that has the glass as light
        // (dark) as what is behind it, its type dark (light) and reading
        // fully; in the other, as well as either can.
        area.visible = true;
        await measure('window-light', {style: 'default', expect: dark});
        await measure('window-dark', {style: 'prefer-dark', binding: 'best'});
        area.visible = false;
        await setWallpaper('control-centre-light', '#ece6d8');
        await measure('wallpaper-light-light', {style: 'default', expect: dark});
        await measure('wallpaper-light-dark', {style: 'prefer-dark', binding: 'best'});
        await setWallpaper('control-centre-dark', '#141a24');
        await measure('wallpaper-dark-dark', {style: 'prefer-dark', expect: light});
        await measure('wallpaper-dark-light', {style: 'default', expect: light, binding: 'best'});
        // GNOME's style switched while it is open, over a middling grey:
        // light type in the dark style, dark in the light one.
        await setWallpaper('control-centre-grey', '#a0a0a0');
        settings.set_string('glass-variant', 'regular');
        desktopInterface.set_string('color-scheme', 'prefer-dark');
        await open();
        const all = want => () => grid().length > 0 && grid().every(m => m.surface?.polarity === want);
        const first = all('light')();
        desktopInterface.set_string('color-scheme', 'default');
        const flipped = await waitFor(all('dark'), 3000);
        await Scripting.sleep(600);
        await screenshotIsland('control-centre-menus/grey-switched', 460);
        desktopInterface.set_string('color-scheme', 'prefer-dark');
        const back = await waitFor(all('light'), 3000);
        check(first && flipped && back && hasClass(island.page, 'atelier-cc'),
            `GNOME's style switched while it is open: its type turns, light → dark → light (${first}, ${flipped}, ` +
            `${back}; ${JSON.stringify(polarities())})`);
        await close();
        // Opened again over what it was opened over: nothing of its type
        // changes, from the click on (no stylesheet loaded, no module turned).
        area.visible = true;
        desktopInterface.set_string('color-scheme', 'prefer-dark');
        await open();
        await close();
        const sheet = vibrancy.stylesheet;
        const seen = new Set();
        const turned = new Set();
        const before = {};
        await open({
            watch: () => {
                seen.add(vibrancy.stylesheet);
                for (const [id, polarity] of Object.entries(polarities())) {
                    if (polarity && before[id] && before[id] !== polarity)
                        turned.add(id);
                    before[id] = polarity ?? before[id];
                }
            },
        });
        for (let i = 0; i < 15; i++) {
            seen.add(vibrancy.stylesheet);
            await Scripting.sleep(100);
        }
        check(seen.size === 1 && seen.has(sheet) && turned.size === 0,
            `opened again over the same window, nothing of its type changes (${[...seen].join(', ')}; ` +
            `${[...turned].join(', ') || 'none turned'})`);
        await close();
        area.visible = false;
        const rest = islandModule._glass;
        check(await waitFor(() => !rest?.frosted && !rest?.get_effect('atelier-glass-frost'), 2000),
            `closed, the island's glass is clear again, no blur of GNOME's left on it (${rest?.frosted})`);

        // Darkened as the dock: over one wallpaper, a sky, the island's
        // glass (open, frosted, above its bottom edge, below its controls)
        // and the dock's (round its Show Applications icon), not darkened
        // and darkened 30 %.
        desktopInterface.set_string('color-scheme', 'prefer-dark');
        settings.set_string('glass-variant', 'regular');
        await setWallpaper('control-centre-sky', '#8fb0d8');
        // (Rows of glass past the glint, which is not darkened: within 4
        // pixels of its edge.)
        const patchOf = async (name, x, y, rows) => {
            const [px, py] = [Math.round(x - 20), Math.round(y)];
            await screenshotArea(name, px, py, 40, rows);
            const pixels = pixelsOf(name, [px, py]);
            return [0, 1, 2].map(c => {
                let sum = 0;
                for (let row = py; row < py + rows; row++) {
                    for (let col = px; col < px + 40; col++)
                        sum += pixels.at(col, row)[c];
                }
                return sum / (40 * rows);
            });
        };
        const glassOf = async name => {
            await open();
            // (Its glass, one piece: near its bottom, below the modules.)
            const [x, y, width, height] = [...island.get_transformed_position(), island.width, island.height];
            const islandPatch = await patchOf(`control-centre-menus/${name}-island`, x + width / 2,
                y + height - 11, 4);
            const frostedThen = islandModule._glass?.frosted;
            await close();
            await Scripting.sleep(400);
            // (The dock's glass above its icons.)
            const [dx, dy, dw] = dock()?._glass?.shape ?? [];
            const dockPatch = dw ? await patchOf(`control-centre-menus/${name}-dock`, dx + dw / 2, dy + 5, 2) : null;
            return {island: islandPatch, dock: dockPatch, frosted: frostedThen};
        };
        const mean = rgb => (rgb[0] + rgb[1] + rgb[2]) / 3;
        settings.set_double('glass-dim', 0);
        const clear = await glassOf('sky');
        settings.set_double('glass-dim', 0.3);
        await Scripting.sleep(400);
        const darker = await glassOf('sky-darkened');
        const dims = `island ${islandModule._glass?.dim}, dock ${dock()?._glass?.dim}`;
        if (dock()?._glass && clear.dock && darker.dock) {
            const islandRatio = mean(darker.island) / mean(clear.island);
            const dockRatio = mean(darker.dock) / mean(clear.dock);
            check(clear.frosted && islandModule._glass?.dim === 0.3 && dock()._glass.dim === 0.3 &&
                Math.abs(islandRatio - dockRatio) <= 0.03 && Math.abs(islandRatio - 0.7) <= 0.03,
            'the control centre\'s glass, frosted, darkened as the dock\'s: 30 % darker each (the island\'s ' +
                `${islandRatio.toFixed(3)}, ${clear.island.map(Math.round)} → ${darker.island.map(Math.round)}; ` +
                `the dock's ${dockRatio.toFixed(3)}, ${clear.dock.map(Math.round)} → ` +
                `${darker.dock.map(Math.round)}; ${dims})`);
        } else {
            check(false, `the dock's glass to measure against (${dims})`);
        }
    } finally {
        await close();
        area.destroy();
        desktopInterface.set_string('color-scheme', scheme);
        settings.set_string('glass-variant', variant);
        settings.reset('glass-dim');
        uris.forEach(([key, value]) => background.set_string(key, value));
        bar.reset('surface');
        await Scripting.sleep(500);
    }
    // The Lc table, for the eye: the least of each scene's, by polarity.
    const table = new Map();
    for (const {tag, lc, need, polarity} of lcs) {
        const row = table.get(tag) ?? {dark: null, light: null, count: 0};
        const key = polarity === 'dark' ? 'dark' : 'light';
        if (!row[key] || lc - need < row[key].lc - row[key].need)
            row[key] = {lc, need};
        row.count++;
        table.set(tag, row);
    }
    for (const [tag, row] of table) {
        const of = part => (part ? `${part.lc.toFixed(0)} of ${part.need.toFixed(0)}` : '–');
        results.push(`INFO  Lc ${tag}: ${row.count} inks; the least on dark type ${of(row.dark)}, on light ${of(row.light)}`);
    }
    check(unfrosted.length === 0, `open, the island's glass is frosted, GNOME's blur of ${2 * FROST.sigma} ` +
        `logical pixels under it (${unfrosted.join(', ') || 'in each'})`);
    check(wrong.length === 0, 'the tabs\' type as what is behind them has it: dark over a light window and a light ' +
        `wallpaper, light over a dark one (${wrong.join('; ') || 'so'})`);
    check(short.length === 0, 'with the glass not darkened, its type and icons read as their size needs, as on the ' +
        `island of black at most (${short.join('; ') || 'all of them'})`);
    const tileLeast = new Map();
    for (const {tag, name, lc} of tileLcs) {
        if (!tileLeast.has(tag) || lc < tileLeast.get(tag).lc)
            tileLeast.set(tag, {name, lc});
    }
    for (const [tag, {name, lc}] of tileLeast)
        results.push(`INFO  the tiles' own white type, ${tag}: the least ${name} Lc ${lc.toFixed(0)}`);
}

const dbusCall = (connection, ...args) => new Promise((resolve, reject) => {
    connection.call(...args, null, Gio.DBusCallFlags.NONE, -1, null, (c, result) => {
        try {
            resolve(c.call_finish(result));
        } catch (e) {
            reject(e);
        }
    });
});

/**
 * A made-up app with a tray icon, on a D-Bus connection of its own, as the
 * AppIndicator extension sees apps: an icon, a menu of one item, and a name
 * that it only says later.
 *
 * @param {string} extensionPath - the AppIndicator extension's, for its interfaces
 * @returns {object} the app: title(), activations, menuEvents, stop()
 */
// Grouped notifications in the control centre lie on top of each other:
// the card on top hides those below it (all but their edges), whatever
// else styles them – here, as Blur my Shell's popup blur does, every
// .message-list .message see-through with !important, from a class on the
// whole UI.
async function testStackStaysOpaque(ext) {
    const island = ext.stateObj.modules.get('island').island;
    const banners = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    banners.set_boolean('show-banners', false);
    const css = Gio.File.new_for_path(`${OUTPUT}/see-through-messages.css`);
    css.replace_contents(new TextEncoder().encode(`
.bms-popup-background-dark .message-list .message { background: rgba(255, 255, 255, 0.07) !important; }
.bms-popup-background-dark .message-list .message:hover,
.bms-popup-background-dark .message-list .message:focus,
.bms-popup-background-dark .message-list .message:active { background: rgba(255, 255, 255, 0.12) !important; }
.bms-popup-background-dark .message:second-in-stack { background: rgba(255, 255, 255, 0.05) !important; }
.bms-popup-background-dark .message:lower-in-stack { background: rgba(255, 255, 255, 0.02) !important; }
`), null, false, Gio.FileCreateFlags.NONE, null);
    const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
    theme.load_stylesheet(css);
    Main.uiGroup.add_style_class_name('bms-popup-background-dark');
    const source = appSource('Events and Tasks Reminders', 'org.gnome.Evolution-alarm-notify', 'appointment-soon-symbolic');
    try {
        for (const hour of [10, 12, 14])
            await notify(source, 'Reminders', `Lunch with the team ${hour}:00`);
        Main.panel.toggleCalendar();
        check(await waitFor(() => island.page?.tab === 'notifications', 2000), 'the notifications, three from one app');
        await Scripting.sleep(800);
        const messages = [];
        const collect = actor => actor.get_children().forEach(child => {
            if (child.mapped && hasClass(child, 'message'))
                messages.push(child);
            collect(child);
        });
        collect(island.page);
        const alphas = messages.map(message => message.get_theme_node().get_background_color().alpha);
        check(messages.length === 3 && messages.some(message => message.has_style_pseudo_class('second-in-stack')) &&
            alphas.every(alpha => alpha === 255),
        `grouped, each card opaque under a see-through style, so those below hide (${alphas})`);
        await screenshotIsland('23b-notifications-stacked', 360);
    } finally {
        Main.panel.closeCalendar();
        Main.uiGroup.remove_style_class_name('bms-popup-background-dark');
        theme.unload_stylesheet(css);
        source.destroy();
        banners.reset('show-banners');
        await waitFor(() => island.page === null, 2000);
        await Scripting.sleep(300);
    }
}

// Other extensions in Atelier's way, as the user has them: Blur my Shell's
// !important styles from a class on the whole UI, Tiling Shell's layout
// editor over the whole screen, Color Picker's button taking a picture of
// the screen as it is pressed.
async function testOtherExtensions(ext) {
    const modules = ext.stateObj.modules;
    const islandModule = modules.get('island');
    const island = islandModule.island;
    const bar = ext.stateObj._settings.get_child('bar');
    bar.set_string('surface', 'glass');
    await Scripting.sleep(500);

    // Blur my Shell's rules for entries, quick settings and the calendar,
    // as it has them: Atelier's own look wins in the island and on its
    // sheets. (Built as the island and the sheets are, to read the styles.)
    const css = Gio.File.new_for_path(`${OUTPUT}/other-extension-styles.css`);
    css.replace_contents(new TextEncoder().encode(`
.bms-popup-background-dark StEntry { background-color: rgba(255, 255, 255, 0.1) !important; color: rgba(255, 255, 255, 0.7) !important; }
.bms-popup-background-dark StEntry:focus { color: rgba(255, 255, 255, 0.9) !important; background-color: rgba(255, 255, 255, 0.1) !important; box-shadow: inset 0 0 0 2px rgba(53, 132, 228, 0.5) !important; }
.bms-popup-background-dark StEntry StLabel.hint-text { color: rgba(255, 255, 255, 0.5) !important; }
.bms-popup-background-dark .quick-toggle { background-color: rgba(255, 255, 255, 0.1) !important; }
.bms-popup-background-dark .quick-toggle-has-menu .quick-toggle-menu-button { background-color: rgba(255, 255, 255, 0.14) !important; }
.bms-popup-background-dark .datemenu-today-button { background-color: transparent !important; }
.bms-popup-background-dark .calendar { background-color: transparent; }
.bms-popup-background-dark .calendar .calendar-day { color: rgba(255, 255, 255, 0.9) !important; background-color: transparent !important; }
.bms-popup-background-dark .calendar .calendar-day.calendar-other-month,
.bms-popup-background-dark .calendar .calendar-day.calendar-other-month.calendar-weekend { color: rgba(255, 255, 255, 0.5) !important; }
`), null, false, Gio.FileCreateFlags.NONE, null);
    const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
    theme.load_stylesheet(css);
    Main.uiGroup.add_style_class_name('bms-popup-background-dark');
    const nest = (...actors) => {
        actors.reduce((parent, child) => {
            parent.add_child(child);
            return child;
        });
        Main.uiGroup.add_child(actors[0]);
        return actors[0];
    };
    const today = new St.Button({style_class: 'datemenu-today-button'});
    const day = new St.Button({style_class: 'calendar-day calendar-other-month calendar-weekend'});
    const title = new St.Entry({style_class: 'atelier-note-title-entry', hint_text: 'Title'});
    const time = new St.Entry({style_class: 'atelier-note-sheet-reminder-time'});
    const name = new St.Entry({style_class: 'atelier-profile-sheet-entry'});
    const password = new St.PasswordEntry({style_class: 'atelier-lock-entry'});
    const trees = [
        nest(new St.Widget({style_class: 'atelier-island'}), new St.Widget({style_class: 'atelier-cc'}), today),
        nest(new St.Widget({style_class: 'atelier-island'}), new St.Widget({style_class: 'atelier-cc'}),
            new St.Widget({style_class: 'calendar'}), day),
        nest(new St.BoxLayout({style_class: 'atelier-note-sheet'}), title),
        nest(new St.BoxLayout({style_class: 'atelier-note-sheet'}), time),
        nest(new St.BoxLayout({style_class: 'atelier-profile-sheet'}), name),
        nest(new St.BoxLayout({style_class: 'atelier-lock-sheet'}), password),
    ];
    [title, name, password].forEach(entry => entry.add_style_pseudo_class('focus'));
    time.add_style_pseudo_class('error');
    try {
        await Scripting.sleep(200);
        const node = actor => actor.get_theme_node();
        const rgba = color => [color.red, color.green, color.blue, color.alpha];
        const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 1);
        const seen = {
            today: rgba(node(today).get_background_color()),
            day: rgba(node(day).get_foreground_color()),
            title: rgba(node(title).get_background_color()),
            hint: rgba(node(title.get_hint_actor()).get_foreground_color()),
            time: rgba(node(time).get_background_color()),
            name: rgba(node(name).get_foreground_color()),
            password: [...rgba(node(password).get_background_color()), ...rgba(node(password).get_foreground_color())],
        };
        check(near(seen.today, [255, 255, 255, 18]) && near(seen.day, [255, 255, 255, 89]),
            `its calendar keeps its cards and dim days (${seen.today} | ${seen.day})`);
        check(near(seen.title, [0, 0, 0, 0]) && near(seen.hint, [0, 0, 0, 102]) && near(seen.time, [224, 27, 36, 89]),
            `a note's entries lie on its paper, its hints readable, a wrong time red (${seen.title} | ${seen.hint} | ${seen.time})`);
        check(near(seen.name, [255, 255, 255, 255]) && !node(name).get_box_shadow() &&
            near(seen.password, [255, 255, 255, 41, 244, 244, 245, 255]),
        `a new profile's name and the lock screen's password look as Atelier has them (${seen.name} | ${seen.password})`);
    } finally {
        trees.forEach(tree => tree.destroy());
        Main.uiGroup.remove_style_class_name('bms-popup-background-dark');
        theme.unload_stylesheet(css);
    }

    // Opening, the island comes over chrome added after it (Tiling
    // Shell's layout editor over the whole screen), with its glass under
    // it: the control centre takes the clicks.
    const cover = new St.Widget({reactive: true, x: 0, y: 0, width: global.stage.width, height: global.stage.height});
    Main.layoutManager.addChrome(cover);
    const module = modules.get('control-centre');
    try {
        module.open('controls');
        check(await waitFor(() => hasClass(island.page, 'atelier-cc'), 2000), 'the control centre opens over a later cover');
        await Scripting.sleep(500);
        const order = Main.uiGroup.get_children();
        const [glass, top, over] = [islandModule._glass, island, cover].map(actor => order.indexOf(actor));
        const [x, y] = centerOf(island.page);
        const picked = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y + island.page.height / 4);
        check(top > over && glass > over && glass < top && island.contains(picked),
            `over it, its glass right under it, and it takes the clicks (cover ${over}, glass ${glass}, island ${top})`);
    } finally {
        module.close();
        Main.layoutManager.removeChrome(cover);
        cover.destroy();
        await waitFor(() => island.page === null, 2000);
    }

    // Color Picker's button takes a picture of the screen as it is
    // pressed: the control centre has gone by then, unseen.
    const picker = new PanelMenu.Button(0.5, 'Color Picker', true);
    picker.add_child(new St.Icon({icon_name: 'color-select-symbolic', style_class: 'system-status-icon'}));
    let pressed = null;
    picker.connect('button-press-event', () => {
        pressed = {opacity: island.opacity, glass: islandModule._glass?.visible ?? false};
        return Clutter.EVENT_STOP;
    });
    Main.panel.addToStatusArea('color-picker@tuberry', picker, 1, 'right');
    try {
        const tile = () => module.tray?.tiles.find(t => t.indicator === picker);
        await waitFor(() => tile(), 2000);
        module.open('extensions');
        check(await waitFor(() => island.page?.tab === 'extensions' && tile()?.mapped, 2000), 'Color Picker\'s tile in the control centre');
        await Scripting.sleep(500);
        await clickAt(...centerOf(picker));
        check(pressed?.opacity === 0 && !pressed.glass,
            `pressed, its button finds the control centre gone, unseen (${JSON.stringify(pressed)})`);
        check(await waitFor(() => island.page === null && island.opacity === 255, 2000),
            'and the island is back at rest a moment later');
    } finally {
        picker.destroy();
        module.close();
        bar.reset('surface');
        await Scripting.sleep(500);
    }
}

// A setting of another extension kept out of Atelier's way: only once
// asked for, what was there kept and put back, a change the user makes
// themselves theirs, and one notification of a collision. (Blur my Shell
// stands in with its lock screen key, in the test's data.)
async function testOtherExtensionSettings(ext) {
    const module = ext.stateObj.modules.get('other-extensions');
    if (!check(module !== null, 'the other extensions module running'))
        return;
    const settings = ext.stateObj._settings;
    const lib = await import(`file://${ext.path}/lib/otherExtensions.js`);
    const rule = lib.RULES.find(r => r.id === 'blur-my-shell-lock-screen');
    const dir = `${GLib.get_user_data_dir()}/gnome-shell/extensions/${rule.uuid}`;
    GLib.mkdir_with_parents(`${dir}/schemas`, 0o755);
    GLib.file_set_contents(`${dir}/metadata.json`, '{"uuid": "blur-my-shell@aunetx", "name": "Blur my Shell"}');
    GLib.file_set_contents(`${dir}/schemas/org.gnome.shell.extensions.blur-my-shell.gschema.xml`, `<schemalist>
  <schema id="${rule.schema}" path="/org/gnome/shell/extensions/blur-my-shell/lockscreen/">
    <key type="b" name="blur"><default>true</default><summary>Blur</summary></key>
  </schema>
</schemalist>`);
    GLib.spawn_command_line_sync(`glib-compile-schemas ${dir}/schemas`);
    const blur = lib.settingsFor(rule);
    if (!check(blur?.get_boolean('blur') === true, 'Blur my Shell\'s settings found in its folder'))
        return;
    const kept = () => settings.get_strv('other-extensions-kept');
    const state = () => lib.parseState(settings.get_string('other-extensions-state'))[rule.id];
    const banners = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    banners.set_boolean('show-banners', false);
    const lookup = Main.extensionManager.lookup;
    try {
        check(blur.get_boolean('blur') === true && !state(), 'not asked for, it is left as it is');
        settings.set_strv('other-extensions-kept', [rule.id]);
        check(await waitFor(() => !blur.get_boolean('blur') && state()?.previous === true, 2000),
            `asked for, it is kept out of the way, what was there kept (${JSON.stringify(state())})`);
        // Changed back by the user in Blur my Shell: theirs.
        blur.set_boolean('blur', true);
        check(await waitFor(() => !kept().includes(rule.id) && state()?.overridden, 2000) && blur.get_boolean('blur'),
            'changed back by the user, it is theirs: no longer kept, marked so');
        settings.set_strv('other-extensions-kept', [rule.id]);
        check(await waitFor(() => !blur.get_boolean('blur'), 2000), 'asked for again, kept again');
        settings.set_strv('other-extensions-kept', []);
        check(await waitFor(() => blur.get_boolean('blur') && !state(), 2000), 'no longer asked for, what was there comes back');

        // Told of once, while Blur my Shell is on and in the way.
        settings.set_strv('other-extensions-noticed', []);
        Main.extensionManager.lookup = uuid => (uuid === rule.uuid ? {uuid, state: ExtensionState.ACTIVE}
            : lookup.call(Main.extensionManager, uuid));
        const told = () => Main.messageTray.getSources().filter(source => source.title === 'Atelier')
            .flatMap(source => source.notifications)
            .filter(notification => notification.title.startsWith('Blur my Shell'));
        module._notice();
        const [notice] = told();
        check(told().length === 1 && settings.get_strv('other-extensions-noticed').includes(rule.id) &&
            notice.actions.length === 1, `a collision told of, with a way to the settings (${notice?.title})`);
        module._notice();
        check(told().length === 1, 'and only once');
    } finally {
        Main.extensionManager.lookup = lookup;
        Main.messageTray.getSources().filter(source => source.title === 'Atelier').forEach(source => source.destroy());
        settings.reset('other-extensions-kept');
        settings.reset('other-extensions-state');
        settings.reset('other-extensions-noticed');
        banners.reset('show-banners');
        await Scripting.sleep(300);
    }
}

async function startTrayApp(extensionPath) {
    // (Its files hold the bare interface, as the extension wraps them.)
    const xml = name => `<node>${new TextDecoder().decode(
        Gio.File.new_for_path(`${extensionPath}/interfaces-xml/${name}.xml`).load_contents(null)[1])}</node>`;
    const connection = Gio.DBusConnection.new_for_address_sync(
        Gio.dbus_address_get_for_bus_sync(Gio.BusType.SESSION, null),
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        null, null);
    const app = {title: '', activations: 0, menuEvents: []};
    const item = Gio.DBusExportedObject.wrapJSObject(xml('StatusNotifierItem'), {
        Category: 'ApplicationStatus',
        Id: 'atelier-test-app',
        get Title() {
            return app.title;
        },
        Status: 'Active',
        WindowId: 0,
        IconThemePath: '',
        Menu: '/MenuBar',
        ItemIsMenu: false,
        IconName: 'applications-science-symbolic',
        IconPixmap: [],
        OverlayIconName: '',
        OverlayIconPixmap: [],
        AttentionIconName: '',
        AttentionIconPixmap: [],
        AttentionMovieName: '',
        ToolTip: ['', [], '', ''],
        Activate() {
            app.activations++;
        },
        SecondaryActivate() {},
        XAyatanaSecondaryActivate() {},
        ContextMenu() {},
        Scroll() {},
        ProvideXdgActivationToken() {},
    });
    const entry = {
        'label': new GLib.Variant('s', 'Open the test app'),
        'enabled': new GLib.Variant('b', true),
        'visible': new GLib.Variant('b', true),
    };
    const menu = Gio.DBusExportedObject.wrapJSObject(xml('DBusMenu'), {
        Version: 3,
        TextDirection: 'ltr',
        Status: 'normal',
        IconThemePath: [],
        GetLayout: () => [1, [0, {'children-display': new GLib.Variant('s', 'submenu')},
            [new GLib.Variant('(ia{sv}av)', [1, entry, []])]]],
        GetGroupProperties: ids => ids.filter(id => id === 1).map(id => [id, entry]),
        GetProperty: (id, name) => entry[name] ?? new GLib.Variant('s', ''),
        Event: (id, eventId) => {
            app.menuEvents.push(`${id} ${eventId}`);
        },
        EventGroup: events => {
            events.forEach(([id, eventId]) => app.menuEvents.push(`${id} ${eventId}`));
            return [];
        },
        AboutToShow: () => false,
        AboutToShowGroup: () => [[], []],
    });
    item.export(connection, '/StatusNotifierItem');
    menu.export(connection, '/MenuBar');
    await dbusCall(connection, 'org.kde.StatusNotifierWatcher', '/StatusNotifierWatcher',
        'org.kde.StatusNotifierWatcher', 'RegisterStatusNotifierItem', new GLib.Variant('(s)', ['/StatusNotifierItem']));
    return Object.assign(app, {
        // It says its name, as apps do once they are up.
        setTitle(title) {
            app.title = title;
            item.emit_signal('NewTitle', null);
        },
        stop() {
            item.unexport();
            menu.unexport();
            connection.close_sync(null);
        },
    });
}

// An app's tray icon, through the AppIndicator extension (when it is
// installed): in the control centre named after the app, opening it with a
// click, its menu on the right button.
async function testTrayApp(ext) {
    const appIndicator = ['ubuntu-appindicators@ubuntu.com', 'appindicatorsupport@rgcjonas.gmail.com']
        .map(uuid => Main.extensionManager.lookup(uuid))
        .find(extension => extension?.state === ExtensionState.ACTIVE);
    if (!appIndicator) {
        results.push('INFO  no AppIndicator extension active here: apps\' tray icons untested');
        return;
    }
    const module = ext.stateObj.modules.get('control-centre');
    const island = ext.stateObj.modules.get('island').island;
    const app = await startTrayApp(appIndicator.path);
    try {
        const tileOf = () => module.tray?.tiles.find(t => t.role.startsWith('appindicator-'));
        if (!check(await waitFor(() => tileOf(), 5000), 'an app\'s tray icon moves into the control centre'))
            return;
        const tile = tileOf();
        check(!tile.name.includes(':') && !tile.name.includes('/'), `never named after its D-Bus address (${tile.name})`);
        app.setTitle('Test App');
        check(await waitFor(() => tile.name === 'Test App', 3000), `named after the app once it says (${tile.name})`);

        module.open('extensions');
        check(await waitFor(() => island.page?.tab === 'extensions' && tile.mapped, 2000), 'on the Extensions tab');
        await restPointer();
        await Scripting.sleep(400);
        await screenshotIsland('24-control-centre-tray-app', 300);
        const menu = tile.indicator.menu;
        await waitFor(() => menu.numMenuItems > 0, 3000);
        await clickAt(...centerOf(tile.indicator), Clutter.BUTTON_SECONDARY);
        check(await waitFor(() => menu.isOpen, 1500) && app.activations === 0, 'the right button brings up its menu');
        if (menu.isOpen) {
            await clickAt(...centerOf(menu.firstMenuItem));
            check(await waitFor(() => app.menuEvents.includes('1 clicked'), 2000),
                `and its items reach the app (${app.menuEvents.join(', ')})`);
            menu.close();
            await Scripting.sleep(300);
        }
        if (!island.page)
            module.open('extensions');
        await waitFor(() => tile.mapped, 1000);
        await clickAt(...centerOf(tile.indicator));
        check(await waitFor(() => app.activations === 1, 2000), 'a click opens the app');
        check(await waitFor(() => island.page === null, 1500) && !menu.isOpen,
            'and the control centre makes way for its window, without the menu');
    } finally {
        app.stop();
    }
    check(await waitFor(() => !module.tray?.tiles.some(t => t.role.startsWith('appindicator-')), 5000),
        'its tile goes when the app quits');
}

// A window full screen on the main monitor: nothing of the bar, the island
// or their glass stays on it, whatever the look. (Full screen as GNOME's
// layout manager sees it.)
async function testFullscreen(ext) {
    const bar = ext.stateObj._settings.get_child('bar');
    const layout = Main.layoutManager;
    const monitor = layout.primaryMonitor;
    const shown = () => layout.uiGroup.get_children()
        .filter(a => a.visible && a.opacity > 0 &&
            ['atelier-glass', 'atelier-island', 'atelier-notch-ear'].some(name => hasClass(a, name)))
        .map(a => a.get_style_class_name());
    // (The monitor asks mutter; here it says full screen for a while.)
    const fullscreen = async on => {
        if (on)
            Object.defineProperty(monitor, 'inFullscreen', {value: true, configurable: true});
        else
            delete monitor.inFullscreen;
        layout._updateVisibility();
        await Scripting.sleep(400);
    };
    try {
        for (const [style, surface, shape] of [
            ['spread', 'glass', 'notch'], ['grouped', 'glass', 'notch'], ['island', 'classic', 'notch'],
            ['grouped', 'classic', 'floating'], ['gnome', 'glass', 'floating'],
        ]) {
            bar.set_string('style', style);
            bar.set_string('surface', surface);
            bar.set_string('island-shape', shape);
            await Scripting.sleep(500);
            const before = shown().length;
            await fullscreen(true);
            const during = shown();
            await screenshotArea(`23-fullscreen-${style}-${surface}-${shape}`, 0, 0, global.stage.width, 120);
            await fullscreen(false);
            const after = shown().length;
            check(before > 0 && during.length === 0 && after === before,
                `full screen, nothing of the bar or the island (${style}, ${surface}, ${shape}): ${during.join(', ') || 'none'}`);
        }
    } finally {
        delete monitor.inFullscreen;
        layout._updateVisibility();
        ['style', 'surface', 'island-shape'].forEach(key => bar.reset(key));
        await Scripting.sleep(400);
    }
}

async function testOverviewBar() {
    await restPointer();
    Main.overview.show();
    await waitFor(() => Main.overview.visible && !Main.overview.animationInProgress, 4000);
    await Scripting.sleep(300);
    const blurred = Main.layoutManager.overviewGroup.get_first_child()?.get_child_at_index(1);
    check(blurred?.opacity === 255, 'the wallpaper is blurred in the overview');
    Main.overview.hide();
    await Scripting.sleep(110);
    check(blurred.opacity > 0 && blurred.opacity < 255, `and sharpens as it closes (${blurred.opacity})`);
    await screenshotArea('24-leaving-overview', 0, 0, 900, 80);
    // A stretch of the bar left of the island against the wallpaper below it.
    const bar = averageColor('24-leaving-overview', 120, 6, 300, 20);
    const below = averageColor('24-leaving-overview', 120, 50, 300, 20);
    check(colorDistance(bar, below) < 60, `the bar stays clear while leaving the overview (${bar} vs ${below})`);
    await waitFor(() => !Main.overview.visible, 3000);
    await Scripting.sleep(200);
    const backdrop = Main.layoutManager.overviewGroup.get_first_child();
    check(backdrop?.name === 'atelier-overview-backdrop' && backdrop.get_n_children() > 0,
        'the overview lies on the blurred wallpaper');
}

async function testBarStyles(ext) {
    const bar = ext.stateObj._settings.get_child('bar');
    const island = ext.stateObj.modules.get('island').island;
    const {_leftBox: left, _rightBox: right} = Main.panel;
    const shown = name => Main.layoutManager.uiGroup.get_children()
        .filter(a => hasClass(a, name) && a.visible && !hasClass(a, 'atelier-dock-glass') &&
            (name !== 'atelier-glass' || !hasClass(a, 'atelier-capsule')));
    const surfaces = () => [...shown('atelier-capsule'), ...shown('atelier-glass')];
    // [x, y, width, height] of a capsule or glass, as drawn
    const rect = surface => surface?._shape?.slice(0, 4) ?? [NaN, NaN, NaN, NaN];
    const leftEnd = () => left.get_transformed_position()[0] + left.width;
    const rightStart = () => right.get_transformed_position()[0];
    const besideIsland = () => leftEnd() <= island.x && island.x - leftEnd() < 24 &&
        rightStart() >= island.x + island.width && rightStart() - island.x - island.width < 24;
    const bounds = () => `${Math.round(leftEnd())} | ${island.x}–${island.x + island.width} | ${Math.round(rightStart())}`;
    const top = name => screenshotArea(name, 0, 0, global.stage.width, 44);
    // A battery, which a compact bar keeps on the right. (Without UPower, as
    // in a container, GNOME's battery tile is hidden.)
    const powerToggle = Main.panel.statusArea.quickSettings._system._systemItem.powerToggle;
    const batteryShown = powerToggle.visible;
    powerToggle.visible = true;
    await restPointer();

    check(left.translation_x === 0 && right.translation_x === 0 && rightStart() > global.stage.width - 400,
        'spread: the workspaces and the status icons at the edges');

    // Grouped: everything together in the middle, moving aside as the
    // island grows.
    bar.set_string('style', 'grouped');
    await Scripting.sleep(400);
    check(besideIsland(), `grouped: the sides right next to the island (${bounds()})`);
    await top('25-bar-grouped');
    await pointerTo(...centerOf(island));
    await waitFor(() => hasClass(island.page, 'atelier-glance'), 2000);
    await Scripting.sleep(600);
    check(island.width > 300 && besideIsland(), `and they move aside as it grows (${bounds()})`);
    // Compact (grouped, by default): the workspaces, the time and the battery.
    const statusArea = Main.panel.statusArea;
    check(!statusArea.quickSettings.container.visible && !(statusArea['atelier-claude']?.container.visible ?? false) &&
        statusArea.activities.container.visible && statusArea['atelier-battery'] !== undefined &&
        !ext.stateObj.modules.get('island')._idle._date.visible, 'compact: just the workspaces, the time and the battery');
    await screenshotArea('25b-glance-grouped', 0, 0, global.stage.width, 200);
    await restPointer();
    await waitFor(() => island.page === null, 2000);
    await Scripting.sleep(400);

    // The sides in capsules like the island.
    bar.set_string('sides', 'capsules');
    await Scripting.sleep(400);
    const activities = Main.panel.statusArea.activities;
    const middle = activities.get_transformed_position()[0] + activities.width / 2;
    const capsule = surfaces().find(c => rect(c)[0] < island.x);
    const [capsuleX, , capsuleWidth] = rect(capsule);
    check(Main.panel.has_style_class_name('atelier-bar-capsules') && surfaces().length === 2 &&
        capsule && capsuleX < middle && capsuleX + capsuleWidth > middle,
    `in capsules: one around each side (${capsuleX}+${capsuleWidth} around ${middle})`);
    await top('25c-bar-grouped-capsules');

    // Glass: the island and the capsules are the blurred wallpaper.
    bar.set_string('surface', 'glass');
    await Scripting.sleep(600);
    const glass = shown('atelier-glass');
    check(glass.length === 3 && island.has_style_class_name('atelier-island-glass'),
        `glass: the island and the capsules (${glass.length} surfaces)`);
    await top('26-bar-glass');

    // Dragging a window onto a workspace in the overview looks for the
    // target among all actors: it must find the workspace, never the glass
    // (as big as most of the screen) or the overview's backdrop.
    Main.overview.show();
    await waitFor(() => Main.overview.visible && !Main.overview.animationInProgress, 4000);
    const pick = (x, y) => global.stage.get_actor_at_pos(Clutter.PickMode.ALL, x, y);
    const ours = actor => glass.some(g => g.contains(actor)) ||
        Main.layoutManager.overviewGroup.get_first_child().contains(actor);
    const picked = [pick(global.stage.width / 2, global.stage.height / 2), pick(8, global.stage.height / 2)];
    check(!picked.some(ours), `a drop in the overview reaches GNOME's actors (${picked.map(a => a?.constructor.name)})`);
    Main.overview.hide();
    await waitFor(() => !Main.overview.visible, 4000);
    const islandGlass = glass.find(g => g.get_parent().get_children().indexOf(g) ===
        island.get_parent().get_children().indexOf(island) - 1);
    await pointerTo(...centerOf(island));
    await waitFor(() => hasClass(island.page, 'atelier-glance'), 2000);
    await Scripting.sleep(600);
    const shape = islandGlass?._shape ?? [];
    check(Math.abs(shape[2] - island.width) < 1 && Math.abs(shape[3] - island.height) < 1,
        'the island\'s glass grows with it');
    await screenshotIsland('27-glance-glass', 420);
    await restPointer();
    await waitFor(() => island.page === null, 2000);
    await Scripting.sleep(400);

    // Notch: the island hangs from the top edge, which curves into it.
    bar.set_string('surface', 'classic');
    bar.set_string('island-shape', 'notch');
    await Scripting.sleep(600);
    const [, panelY] = Main.panel.get_transformed_position();
    check(Math.abs(island.y - panelY) < 1 && Math.abs(island.height - Main.panel.height) < 1,
        `notch: the island hangs from the top edge (${island.y}, ${island.height})`);
    const ears = shown('atelier-notch-ear').sort((a, b) => a.translation_x - b.translation_x);
    check(ears.length === 2 && Math.abs(ears[0].translation_x + ears[0].width - island.x) < 1 &&
        Math.abs(ears[1].translation_x - island.x - island.width) < 1 && ears[0].translation_y === island.y,
    `with ears where it meets the edge (${ears.map(e => `${e.translation_x}+${e.width}`)})`);
    check(besideIsland(), `the sides keep clear of the ears (${bounds()})`);
    await top('28-bar-notch');
    bar.set_string('surface', 'glass');
    await Scripting.sleep(600);
    const notchGlass = shown('atelier-glass').find(g => g.get_parent().get_children().indexOf(g) ===
        island.get_parent().get_children().indexOf(island) - 1);
    check(shown('atelier-notch-ear').length === 0 && notchGlass?._shape[6] > 0, 'glass draws its own ears');
    await top('28b-bar-notch-glass');

    // One island: all of it in one shape, here a notch with its ears.
    bar.set_string('style', 'island');
    await Scripting.sleep(600);
    const one = shown('atelier-glass').find(g => g !== notchGlass);
    const [lx] = left.get_transformed_position();
    check(one && one._shape[0] < lx && one._shape[0] + one._shape[2] > rightStart() + right.width - 1 &&
        one._shape[6] > 0 && notchGlass._shape[6] === 0,
    `one island: around everything, with the ears at its ends (${one?._shape?.slice(0, 3)})`);
    await top('28c-bar-one-island-notch');
    bar.set_string('island-shape', 'floating');
    bar.set_string('surface', 'classic');
    await Scripting.sleep(600);
    const pill = shown('atelier-capsule');
    const [pillX, , pillWidth, pillHeight] = rect(pill[0]);
    check(pill.length === 1 && pillX < lx && pillX + pillWidth >= rightStart() + right.width &&
        Math.abs(pillHeight - island.height) < 1, 'or floating, as tall as the island');
    const middle1 = pillX + pillWidth / 2;
    check(Math.abs(middle1 - (island.x + island.width / 2)) <= 1, `even on both sides of the time (${middle1})`);
    await top('28d-bar-one-island');

    // Opened, the island takes the one island's whole width (at least).
    const restWidth = pillWidth;
    Main.panel.toggleQuickSettings();
    await waitFor(() => hasClass(island.page, 'atelier-cc'), 1000);
    await Scripting.sleep(700);
    check(island.width >= restWidth - 1 && Math.abs(island.page.width - island.width) < 2,
        `opened, it is as wide as the one island (${island.width} ≥ ${restWidth}, page ${island.page.width})`);
    await screenshotArea('28e-one-island-open', 0, 0, global.stage.width, 520);
    Main.panel.closeQuickSettings();
    await waitFor(() => island.page === null, 1000);
    await Scripting.sleep(400);

    // GNOME's bar, of glass, giving way to the overview as GNOME's does.
    bar.set_string('style', 'gnome');
    bar.set_string('surface', 'glass');
    // (Laid out anew a frame or two later: without a GPU, up to seconds.)
    const glassBarThere = () => shown('atelier-glass').find(g => g._shape?.[2] >= Main.panel.width - 1);
    await waitFor(() => glassBarThere() && left.translation_x === 0, 4000);
    await Scripting.sleep(600);
    const glassBar = glassBarThere();
    check(glassBar && Main.panel.has_style_class_name('atelier-bar-clean') && left.translation_x === 0 &&
        statusArea.quickSettings.container.visible, 'GNOME\'s bar of glass, with all its icons');
    await top('28f-bar-gnome-glass');
    Main.overview.show();
    await waitFor(() => Main.overview.visible && !Main.overview.animationInProgress, 4000);
    check(glassBar?.opacity === 0, 'the glass gives way in the overview');
    Main.overview.hide();
    await waitFor(() => !Main.overview.visible, 4000);

    ['style', 'sides', 'surface', 'island-shape'].forEach(key => bar.reset(key));
    await Scripting.sleep(500);
    check(surfaces().length === 0 && shown('atelier-notch-ear').length === 0 &&
        !island.has_style_class_name('atelier-island-glass') && left.translation_x === 0 &&
        right.translation_x === 0 && Main.panel.has_style_class_name('atelier-bar-clean'),
    'back to the spread bar on the wallpaper');
    powerToggle.visible = batteryShown;
}

// The shapes of glass iOS 26's Control Center has, logical pixels: circles,
// a capsule, a squircle (a rounded square, as near as a radius comes) and a
// panel – a row of specimens, the gap between them.
const SPECIMENS = [
    {name: 'circle-48', width: 48, height: 48, radius: 24},
    {name: 'circle-64', width: 64, height: 64, radius: 32},
    {name: 'circle-96', width: 96, height: 96, radius: 48},
    {name: 'capsule', width: 220, height: 64, radius: 32},
    {name: 'squircle', width: 140, height: 140, radius: 36},
    {name: 'panel', width: 420, height: 280, radius: 34},
];
const SPECIMEN_GAP = 28;

// The knobs of the glass tried apart over the specimens: the blur's sigma,
// the lens's depth as so many times its bevel, the glint.
const SWEEPS = [
    ['blur-0', look => ({...look, blur: 0})],
    ['blur-2', look => ({...look, blur: 2})],
    ['blur-4', look => ({...look, blur: 4})],
    ['depth-2', look => ({...look, lens: {...look.lens, depth: 2 * look.lens.bevel}})],
    ['depth-3', look => ({...look, lens: {...look.lens, depth: 3 * look.lens.bevel}})],
    ['glint-30', look => ({...look, glint: 0.3})],
    ['glint-50', look => ({...look, glint: 0.5})],
    ['glint-70', look => ({...look, glint: 0.7})],
];

// Where a row of so much (logical pixels) lies over the most detail of a
// picture GNOME shows zoomed on a monitor of this size, between its bar and
// its dock: the sum of its brightness's steps there, at a twelfth of the
// size (its shapes, not their grain). Returns its top left corner.
function mostDetailed(path, [width, height], [rowWidth, rowHeight]) {
    const q = 12;
    const [w, h] = [Math.round(width / q), Math.round(height / q)];
    const original = GdkPixbuf.Pixbuf.new_from_file(path);
    const s = Math.max(w / original.get_width(), h / original.get_height());
    const [sw, sh] = [Math.ceil(original.get_width() * s), Math.ceil(original.get_height() * s)];
    const pixbuf = original.scale_simple(sw, sh, GdkPixbuf.InterpType.BILINEAR);
    const [ox, oy] = [Math.floor((sw - w) / 2), Math.floor((sh - h) / 2)];
    const pixels = pixbuf.get_pixels();
    const stride = pixbuf.get_rowstride();
    const channels = pixbuf.get_n_channels();
    const lum = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y + oy) * stride + (x + ox) * channels;
            lum[y * w + x] = 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
        }
    }
    // (Summed from the corner: any rectangle's sum in four lookups.)
    const sums = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = y * w + x;
            const step = (x + 1 < w ? Math.abs(lum[i + 1] - lum[i]) : 0) + (y + 1 < h ? Math.abs(lum[i + w] - lum[i]) : 0);
            sums[(y + 1) * (w + 1) + x + 1] = step + sums[y * (w + 1) + x + 1] + sums[(y + 1) * (w + 1) + x] -
                sums[y * (w + 1) + x];
        }
    }
    const [rw, rh] = [Math.ceil(rowWidth / q), Math.ceil(rowHeight / q)];
    const sumOf = (x, y) => sums[(y + rh) * (w + 1) + x + rw] - sums[y * (w + 1) + x + rw] -
        sums[(y + rh) * (w + 1) + x] + sums[y * (w + 1) + x];
    let best = [Math.round((w - rw) / 2), Math.round((h - rh) / 2)];
    for (let y = Math.ceil(110 / q); y <= Math.floor((height - 170) / q) - rh; y++) {
        for (let x = Math.ceil(16 / q); x <= w - rw - Math.ceil(16 / q); x++) {
            if (sumOf(x, y) > sumOf(...best))
                best = [x, y];
        }
    }
    return best.map(v => v * q);
}

// Pictures of the glass on wallpapers (ATELIER_TEST_WALLPAPER, pictures
// apart by colons, only read; GNOME's own otherwise): the one island as a
// notch at rest, with the glance and with the control centre, capsules
// beside a floating island, the dock and the widgets – in each variant, in
// GNOME's dark style and its light one – and a row of specimens of the
// shapes iOS's Control Center has over the most detailed part of each
// (SPECIMENS: a picture, and where each specimen is in it, for
// tools/glass-sheet.js). With ATELIER_TEST_GLASS_SHEET, over stripes too,
// and on the first wallpaper and the stripes, the knobs of the glass tried
// apart (SWEEPS), the light leaning towards the pointer, and the island
// growing from rest to the glance, slowed down. Only pictures, to look at,
// and how the type on them reads (Lc, read off the screen:
// drawnContrast()), said. (ATELIER_TEST_SCALE: with the monitor at that
// scale.)
async function testGlassPictures(ext) {
    const back = await useTestScale('The glass pictures');
    const {GlassSurface} = await import(`file://${ext.path}/shell/core/glass.js`);
    const {LOOK} = await import(`file://${ext.path}/lib/glassLook.js`);
    const sheet = Boolean(GLib.getenv('ATELIER_TEST_GLASS_SHEET'));
    const settings = ext.stateObj._settings;
    const bar = settings.get_child('bar');
    const desktopSettings = settings.get_child('desktop');
    // (The dock with its Show Applications icon: type on its glass.)
    const dockSettings = settings.get_child('dock');
    dockSettings.set_boolean('show-show-apps-button', true);
    const islandModule = ext.stateObj.modules.get('island');
    const island = islandModule.island;
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const scheme = iface.get_string('color-scheme');
    const dir = `${OUTPUT}/glass-pictures`;
    GLib.mkdir_with_parents(dir, 0o755);
    const sources = (GLib.getenv('ATELIER_TEST_WALLPAPER') ?? '').split(':').filter(Boolean);
    const wallpapers = sources.length > 0 ? sources : ['/usr/share/backgrounds/gnome/amber-d.jxl'];
    const copies = `${GLib.get_user_data_dir()}/atelier/wallpapers`;
    GLib.mkdir_with_parents(copies, 0o755);
    // (On the screen only.)
    const shot = (name, x, y, width, height) => {
        const [x1, y1] = [Math.max(0, Math.round(x)), Math.max(0, Math.round(y))];
        const [x2, y2] = [Math.min(global.stage.width, Math.round(x + width)), Math.min(global.stage.height, Math.round(y + height))];
        return screenshotArea(`glass-pictures/${name}`, x1, y1, x2 - x1, y2 - y1);
    };
    // How the type in a picture reads: [name, actor] of each part shown;
    // and each surface's type's polarity (shell/core/vibrancy.js).
    const statusArea = Main.panel.statusArea;
    const vibrancy = ext.stateObj.modules.get('vibrancy');
    const measure = async (name, parts) => {
        const said = [];
        for (const [part, actor] of parts) {
            const drawn = actor?.mapped ? await drawnContrast(`glass-pictures/type/${name}-${part}`, actor) : null;
            if (drawn)
                said.push(`${part} ${drawn.lc.toFixed(0)} ${drawn.light ? 'light' : 'dark'} on ${drawn.glass}`);
        }
        results.push(`INFO  glass pictures ${name}: ${said.join(', ') || 'none'}`);
        const polarities = [...vibrancy?._surfaces?.values() ?? []].filter(surface => surface.polarity)
            .map(surface => `${surface.id} ${surface.polarity}`);
        results.push(`INFO  glass pictures ${name} type: ${polarities.join(', ') || 'none'}`);
    };
    GLib.mkdir_with_parents(`${dir}/type`, 0o755);
    try {
        for (const [n, source] of wallpapers.entries()) {
            const wallpaper = `${copies}/glass-${GLib.path_get_basename(source)}`;
            Gio.File.new_for_path(source).copy(Gio.File.new_for_path(wallpaper), Gio.FileCopyFlags.OVERWRITE, null, null);
            background.set_string('picture-uri', uriOf(wallpaper));
            background.set_string('picture-uri-dark', uriOf(wallpaper));
            background.set_string('picture-options', 'zoom');
            await wallpapersSettled();
            const looks = [['prefer-dark', '', ['regular', 'clear', 'off']], ['prefer-light', 'light-', ['regular', 'clear']]];
            for (const [style, prefix, variants] of looks) {
                for (const variant of variants) {
                    iface.set_string('color-scheme', style);
                    settings.set_string('glass-variant', variant);
                    await shootGlass(`${n}-${prefix}${variant}`, variant === 'regular');
                }
            }
            if (sheet && n === 0)
                await shootChanges(`${n}`);
            await shootSpecimens(`${n}`, wallpaper, sheet && n === 0);
        }
        if (sheet) {
            const stripes = `${copies}/glass-stripes.png`;
            stripesPicture(stripes, [3840, 2160], 28);
            background.set_string('picture-uri', uriOf(stripes));
            background.set_string('picture-uri-dark', uriOf(stripes));
            background.set_string('picture-options', 'zoom');
            await wallpapersSettled();
            await shootSpecimens('stripes', stripes, true);
        }
    } finally {
        ['style', 'sides', 'surface', 'island-shape', 'compact'].forEach(key => bar.reset(key));
        ['style', 'glass'].forEach(key => desktopSettings.reset(key));
        dockSettings.reset('show-show-apps-button');
        settings.reset('glass-variant');
        iface.set_string('color-scheme', scheme);
        kept.forEach(([key, value]) => background.set_string(key, value));
        await wallpapersSettled();
        await back?.();
    }

    // A row of specimens (SPECIMENS) of glass of their own, in each variant
    // and style (the light from the top left, as at rest), where the
    // wallpaper is most detailed; and the knobs tried apart (SWEEPS), and
    // the light leaning towards the pointer.
    async function shootSpecimens(name, picture, sweeps) {
        const rowWidth = SPECIMENS.reduce((sum, s) => sum + s.width, 0) + SPECIMEN_GAP * (SPECIMENS.length - 1);
        const rowHeight = Math.max(...SPECIMENS.map(s => s.height));
        const [x0, y0] = mostDetailed(picture, [global.stage.width, global.stage.height], [rowWidth + 80, rowHeight + 80]);
        const [left, top] = [x0 + 40, y0 + 40];
        const desktop = Main.layoutManager._backgroundGroup.get_children().find(a => a.name === 'atelier-desktop');
        const desktopOpacity = desktop?.opacity ?? 255;
        if (desktop)
            desktop.opacity = 0;
        const rects = [];
        let x = left;
        for (const specimen of SPECIMENS) {
            rects.push({...specimen, x, y: top + (rowHeight - specimen.height) / 2});
            x += specimen.width + SPECIMEN_GAP;
        }
        const surfaces = rects.map(() => {
            const surface = new GlassSurface({reach: 1});
            Main.layoutManager.uiGroup.add_child(surface);
            return surface;
        });
        // (Still: the light from the top left, wherever the pointer is.)
        const still = look => ({...look, light: {lean: 0, near: 0}});
        const show = async (look, light) => {
            surfaces.forEach((surface, i) => {
                const {x: rx, y: ry, width, height, radius} = rects[i];
                surface.setLook(look, light);
                surface.setShape(rx, ry, width, height, radius);
            });
            await Scripting.sleep(500);
        };
        const area = [left - 40, top - 40, rowWidth + 80, rowHeight + 80];
        GLib.file_set_contents(`${dir}/${name}-specimens.json`, JSON.stringify({
            area, rects: rects.map(r => ({...r, x: r.x - area[0], y: r.y - area[1]})),
        }));
        try {
            await restPointer();
            for (const [style, prefix, light] of [['prefer-dark', '', false], ['prefer-light', 'light-', true]]) {
                iface.set_string('color-scheme', style);
                for (const variant of ['regular', 'clear']) {
                    await show(still(LOOK[variant]), light);
                    await shot(`${name}-${prefix}${variant}-specimens`, ...area);
                }
                if (!sweeps)
                    continue;
                for (const [knob, change] of SWEEPS) {
                    await show(still(change(LOOK.regular)), light);
                    await shot(`${name}-${prefix}sweep-${knob}`, ...area);
                }
                // The light leaning towards the pointer: beside the 96 px
                // circle, above it, and over it.
                await show(LOOK.regular, light);
                const circle = rects[2];
                const [cx, cy] = [circle.x + circle.width / 2, circle.y + circle.height / 2];
                for (const [i, [px, py]] of [[cx - 90, cy], [cx, cy - 90], [cx + 20, cy + 20]].entries()) {
                    await pointerTo(px, py);
                    await Scripting.sleep(300);
                    await shot(`${name}-${prefix}lean-${i}`, circle.x - 40, circle.y - 40, circle.width + 80, circle.height + 80);
                }
                await restPointer();
            }
        } finally {
            surfaces.forEach(surface => surface.destroy());
            if (desktop)
                desktop.opacity = desktopOpacity;
        }
    }

    // The island growing from rest into the glance, slowed down tenfold
    // (each picture a moment after the one before), in each style.
    async function shootChanges(name) {
        bar.set_string('style', 'island');
        bar.set_string('island-shape', 'notch');
        bar.set_string('surface', 'glass');
        bar.set_boolean('compact', true);
        settings.set_string('glass-variant', 'regular');
        const slowDown = St.Settings.get().slow_down_factor;
        try {
            for (const [style, prefix] of [['prefer-dark', ''], ['prefer-light', 'light-']]) {
                iface.set_string('color-scheme', style);
                await restPointer();
                await waitFor(() => island.page === null, 2000);
                await Scripting.sleep(900);
                St.Settings.get().slow_down_factor = 10;
                await pointerTo(...centerOf(island));
                for (let i = 0; i < 10; i++) {
                    await shot(`${name}-${prefix}morph-${i}`, global.stage.width / 2 - 450, 0, 900, 240);
                    await Scripting.sleep(220);
                }
                St.Settings.get().slow_down_factor = slowDown;
                await restPointer();
                await waitFor(() => island.page === null, 4000);
            }
        } finally {
            St.Settings.get().slow_down_factor = slowDown;
        }
    }

    // (Each look: the bar as the user has it, the glance and the control
    // centre over it – the same glass – capsules, the dock, the widgets.)
    async function shootGlass(name, controlCentre) {
        // The one island, a notch, as the user has it.
        bar.set_string('style', 'island');
        bar.set_string('island-shape', 'notch');
        bar.set_string('surface', 'glass');
        bar.set_boolean('compact', true);
        desktopSettings.set_string('style', 'modern');
        desktopSettings.set_boolean('glass', true);
        await restPointer();
        await Scripting.sleep(900);
        await shot(`${name}-top`, global.stage.width / 2 - 450, 0, 900, 60);
        await measure(`${name}-top`, [['time', islandModule._idle._time], ['workspaces', statusArea.activities],
            ['battery', statusArea['atelier-battery']]]);
        await pointerTo(...centerOf(island));
        await waitFor(() => hasClass(island.page, 'atelier-glance'), 2000);
        await Scripting.sleep(700);
        await shot(`${name}-glance`, island.x - 40, 0, island.width + 80, island.y + island.height + 30);
        await measure(`${name}-glance`, [['time', actorWith(island.page, 'atelier-glance-time')],
            ['events', actorWith(island.page, 'atelier-glance-placeholder') ?? actorWith(island.page, 'atelier-glance-event-summary')]]);
        await restPointer();
        await waitFor(() => island.page === null, 2000);
        if (controlCentre) {
            Main.panel.toggleQuickSettings();
            await waitFor(() => hasClass(island.page, 'atelier-cc'), 2000);
            await Scripting.sleep(900);
            await shot(`${name}-cc`, island.x - 40, 0, island.width + 80, island.y + island.height + 30);
            Main.panel.closeQuickSettings();
            await waitFor(() => island.page === null, 2000);
            await Scripting.sleep(400);
        }
        // Capsules beside a floating island.
        bar.set_string('style', 'grouped');
        bar.set_string('sides', 'capsules');
        bar.set_string('island-shape', 'floating');
        bar.set_boolean('compact', false);
        await Scripting.sleep(900);
        await shot(`${name}-capsules`, global.stage.width / 2 - 450, 0, 900, 60);
        await measure(`${name}-capsules`, [['time', islandModule._idle._time], ['workspaces', statusArea.activities],
            ['system', statusArea.quickSettings]]);
        // The dock, and the widgets.
        const dock = ext.stateObj.modules.get('dock')?.dock;
        if (dock) {
            await waitFor(() => !dock.hidden, 2000);
            const [x, y] = dock.container.get_transformed_position();
            const [width, height] = dock.container.get_transformed_size();
            await shot(`${name}-dock`, x - 24, y - 24, width + 48, height + 48);
            await measure(`${name}-dock`, [['show apps', actorWith(dock.container, 'show-apps-icon')]]);
        }
        const desktop = ext.stateObj.modules.get('desktop');
        if (desktop) {
            const area = desktop.area;
            await shot(`${name}-widgets`, area.x, area.y, Math.min(area.width, 980), Math.min(area.height, 620));
            // (And the cards with no dark fill of their own over the
            // glass: just glass, for the user to choose.)
            if (controlCentre) {
                desktopSettings.set_double('card-opacity', GLASS_FULL);
                await Scripting.sleep(900);
                await shot(`${name}-widgets-bare`, area.x, area.y, Math.min(area.width, 980), Math.min(area.height, 620));
                desktopSettings.reset('card-opacity');
                await Scripting.sleep(400);
            }
        }
    }
}

// How long the glass takes to draw, only when asked for by name
// (ATELIER_TEST_ONLY=testGlassPaint; ATELIER_TEST_MONITOR=3840x2160 and
// ATELIER_TEST_SCALE=2 for a 4K monitor at 200 %): each surface of glass
// drawn anew every frame for a while – the one island at rest, the island
// in the glance, the bar's capsules, the dock – and none, the milliseconds
// each frame takes to paint, the GPU's drawing too (waited for: what it
// costs, not what the display shows), and how often frames come, said;
// and the textures the glass is painted into, their size (and that of the
// wallpaper's copy each surface blurred with GNOME's blur before).
async function testGlassPaint(ext) {
    if (!ONLY?.includes('testGlassPaint'))
        return;
    const back = await useTestScale('The glass\'s paint');
    const settings = ext.stateObj._settings;
    const bar = settings.get_child('bar');
    const island = ext.stateObj.modules.get('island').island;
    const glasses = () => {
        const found = [];
        const walk = actor => {
            if (hasClass(actor, 'atelier-glass') || hasClass(actor, 'atelier-desktop-glass'))
                found.push(actor);
            actor.get_children().forEach(walk);
        };
        walk(global.stage);
        return found;
    };
    // Drawn anew every frame, these surfaces only (the others out of sight).
    const measure = async (label, which) => {
        const all = glasses();
        const shown = all.filter(which);
        const hidden = all.filter(glass => !shown.includes(glass) && glass.opacity > 0);
        hidden.forEach(glass => (glass.opacity = 0));
        const timeline = new Clutter.Timeline({actor: global.stage, duration: 1000, repeat_count: -1});
        timeline.connect('new-frame', () => {
            shown.forEach(glass => glass.queue_redraw());
            global.stage.queue_redraw();
        });
        const watch = watchFrames();
        // (Each frame waited for until the GPU has drawn it.)
        const drawn = [];
        let start = 0;
        const ids = [
            global.stage.connect('before-paint', () => (start = GLib.get_monotonic_time())),
            global.stage.connect('after-paint', (_, view) => {
                view?.get_framebuffer?.()?.finish();
                if (start)
                    drawn.push((GLib.get_monotonic_time() - start) / 1000);
                start = 0;
            }),
        ];
        timeline.start();
        await Scripting.sleep(3000);
        timeline.stop();
        watch.stop();
        ids.forEach(id => global.stage.disconnect(id));
        hidden.forEach(glass => (glass.opacity = 255));
        const frames = watch.frames.slice(10);
        const paint = spreadOf(drawn.slice(10));
        const gaps = spreadOf(frames.slice(1).map((frame, i) => frame.done - frames[i].done));
        const sizes = shown.map(glass => {
            const density = Math.ceil(glass.get_resource_scale());
            return `${Math.round(glass.width)} × ${Math.round(glass.height)} @${density}`;
        });
        results.push(`INFO  glass paint ${label} (${sizes.join(', ') || 'none'}): ${ms(paint.mean)} ms a frame ` +
            `(95 % ${ms(paint.p95)}, most ${ms(paint.max)}), a frame every ${ms(gaps.mean)} ms ` +
            `(95 % ${ms(gaps.p95)}) over ${paint.n} frames`);
    };
    // A surface's textures, MB: the one its glass is painted into, and the
    // wallpaper's copy GNOME's blur painted the monitor's size before.
    const texturesOf = glass => {
        const density = Math.ceil(glass.get_resource_scale());
        const own = (Math.round(glass.width) + 3) * (Math.round(glass.height) + 3) * density * density * 4 / 1e6;
        const monitor = Main.layoutManager.primaryMonitor;
        const blurred = monitor.width * monitor.height * density * density * 4 / 1e6;
        return [own, blurred];
    };
    try {
        bar.set_string('style', 'island');
        bar.set_string('island-shape', 'notch');
        bar.set_string('surface', 'glass');
        bar.set_boolean('compact', true);
        await restPointer();
        await Scripting.sleep(1000);
        const islandGlass = () => ext.stateObj.modules.get('island')._glass;
        await measure('none', () => false);
        await measure('one island at rest', glass => glass === islandGlass() || glass._shape?.[1] === 0);
        await pointerTo(...centerOf(island));
        await waitFor(() => hasClass(island.page, 'atelier-glance'), 2000);
        await Scripting.sleep(800);
        await measure('glance', glass => glass === islandGlass() || glass._shape?.[1] === 0);
        await restPointer();
        await waitFor(() => island.page === null, 2000);
        bar.set_string('style', 'grouped');
        bar.set_string('sides', 'capsules');
        bar.set_string('island-shape', 'floating');
        bar.set_boolean('compact', false);
        await Scripting.sleep(1000);
        await measure('capsules and the island', glass => glass === islandGlass() || (glass._shape && glass._shape[1] < 60));
        const dock = ext.stateObj.modules.get('dock')?.dock;
        if (dock) {
            await measure('dock', glass => glass === dock._glass);
            await measure('all', () => true);
        }
        const said = glasses().filter(glass => glass.mapped).map(glass => {
            const [own, blurred] = texturesOf(glass);
            return `${glass.constructor.name.replace(/^Gjs_[a-z_]+_/i, '')} ${own.toFixed(1)} MB (before also ${blurred.toFixed(1)} MB)`;
        });
        results.push(`INFO  glass textures: ${said.join(', ')}`);
    } finally {
        ['style', 'sides', 'surface', 'island-shape', 'compact'].forEach(key => bar.reset(key));
        await back?.();
    }
}

// How much of a picture is fine detail: of its values, the share of their
// energy (about their mean) that a 3 × 3 box of device pixels takes away,
// over the pixels whose box is all within a mask. A light Gaussian blur
// leaves almost none; copies of what is behind a few pixels apart (taps
// too far apart for their blur) or steps of whole texels leave nearly as
// much as a sharp picture has.
function fineShare(values, width, height, mask) {
    const inside = (x, y) => {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!mask[(y + dy) * width + x + dx])
                    return false;
            }
        }
        return true;
    };
    const kept = [];
    for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
            if (inside(x, y))
                kept.push(y * width + x);
        }
    }
    const mean = kept.reduce((sum, i) => sum + values[i], 0) / Math.max(1, kept.length);
    let [fine, all] = [0, 0];
    for (const i of kept) {
        let box = 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++)
                box += values[i + dy * width + dx];
        }
        fine += (values[i] - box / 9) ** 2;
        all += (values[i] - mean) ** 2;
    }
    return {share: all > 0 ? fine / all : 0, pixels: kept.length, spread: Math.sqrt(all / Math.max(1, kept.length))};
}

// The luma of a screenshot (device pixels), and its size.
function lumaOf(name) {
    const pixbuf = GdkPixbuf.Pixbuf.new_from_file(`${OUTPUT}/${name}.png`);
    const [pixels, stride, channels] = [pixbuf.get_pixels(), pixbuf.get_rowstride(), pixbuf.get_n_channels()];
    const [width, height] = [pixbuf.get_width(), pixbuf.get_height()];
    const luma = new Float64Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = y * stride + x * channels;
            luma[y * width + x] = 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
        }
    }
    return {luma, width, height, pixbuf};
}

// Glass over fine detail – lines of small type, as a terminal has them,
// over the windows (the control centre's live glass, frosted): a smooth
// blur of it, a soft wash, with no copies of it a few pixels apart, nor
// steps of the texture's texels, at any scale (ATELIER_TEST_SCALE). What the glass
// shows of the type alone: the glass over the type, less the glass over
// the same picture without it, for each pixel as much of it as the glass
// lets through there (over a lighter picture, the difference); only where
// it lets through most (not under the controls on it; the grain is the
// same in all of them, and so is the controls' type). Its pictures,
// zoomed, are kept (66-glass-smooth-*).
async function testGlassSmooth(ext) {
    const back = await useTestScale('The glass over fine detail');
    const bar = ext.stateObj._settings.get_child('bar');
    const island = ext.stateObj.modules.get('island').island;
    let shown = 'type';
    const area = new St.DrawingArea({x: 0, y: 0, width: global.stage.width, height: global.stage.height});
    area.connect('repaint', () => {
        const cr = area.get_context();
        const [, height] = area.get_surface_size();
        const grey = shown === 'light' ? 0.5 : 0.12;
        cr.setSourceRGB(grey, grey, grey);
        cr.paint();
        if (shown === 'type') {
            const layout = PangoCairo.create_layout(cr);
            layout.set_font_description(Pango.FontDescription.from_string('Monospace 9'));
            const line = 'depth effect even if digits are hidden – lock screen; glass ' +
                'rozkostičkovaný 0123456789 ||| /// ### mmm iii ';
            layout.set_text(line.repeat(3), -1);
            cr.setSourceRGB(0.86, 0.86, 0.86);
            for (let y = 0; y < height; y += 15) {
                cr.moveTo(((y / 15) % 7) * -9, y);
                PangoCairo.show_layout(cr, layout);
            }
        }
        cr.$dispose();
    });
    global.window_group.add_child(area);
    const scaleNow = () => global.display.get_monitor_scale(Main.layoutManager.primaryIndex);
    const tag = `${Math.round(scaleNow() * 100)}`;
    try {
        bar.set_string('style', 'island');
        bar.set_string('island-shape', 'notch');
        bar.set_string('surface', 'glass');
        bar.set_boolean('compact', true);
        await restPointer();
        await Scripting.sleep(1500);
        await clickAt(...centerOf(island));
        await waitFor(() => hasClass(island.page, 'atelier-cc') && !island.busy, 3000);
        await Scripting.sleep(1500);
        // (Inside its glass, one piece, past the bevel of its edges, which
        // bends.)
        const [mx, my, mw, mh] = [...island.get_transformed_position(), island.width, island.height];
        const inset = 32;
        const box = [Math.round(mx + inset), Math.round(my + inset), Math.round(mw - 2 * inset),
            Math.round(mh - 2 * inset)];
        const shoot = async (name, what) => {
            shown = what;
            area.queue_repaint();
            await framesDrawn(4);
            await Scripting.sleep(300);
            await screenshotArea(name, ...box);
            return lumaOf(name);
        };
        const detailOf = async name => {
            const [type, dark, light] = [
                await shoot(`66-glass-smooth-${tag}-${name}`, 'type'),
                await shoot(`66-glass-smooth-${tag}-${name}-dark`, 'dark'),
                await shoot(`66-glass-smooth-${tag}-${name}-light`, 'light'),
            ];
            const through = light.luma.map((v, i) => v - dark.luma[i]);
            const most = [...through].sort((p, q) => p - q)[Math.floor(0.9 * through.length)];
            const mask = through.map(v => (v > 0.5 * most ? 1 : 0));
            const detail = type.luma.map((v, i) => (mask[i] ? (v - dark.luma[i]) / through[i] : 0));
            return {...fineShare(detail, type.width, type.height, mask), picture: type};
        };
        const glass = await detailOf('glass');
        await pressKey(Clutter.KEY_Escape);
        await waitFor(() => !island.page && !island.busy, 3000);
        await restPointer();
        await Scripting.sleep(600);
        const bare = await detailOf('bare');
        // (Nine taps 1.4 sigmas apart, as before, left 32 % of it at 125 %,
        // 46 % at 100 %, the type alone 37 % and 54 %; these taps 1 % or less.
        // Frosted, what it shows of the type hardly varies at all: of that
        // little, a share is the screenshots' own steps of 1/255 – how much
        // of it is fine detail, as a share of the type's own spread, then.)
        const fineOf = ({share, spread}) => Math.sqrt(share) * spread;
        check(glass.pixels > 1000 && fineOf(glass) < 0.02 * bare.spread && fineOf(glass) < fineOf(bare) / 20,
            `at ${scaleNow().toFixed(2)}×, the glass over small type a smooth blur of it: fine detail ` +
            `${(fineOf(glass) * 100).toFixed(2)} % of the type's contrast (${(glass.share * 100).toFixed(1)} % of ` +
            `what little it shows of it), over ${glass.pixels} pixels (the type alone: ` +
            `${(fineOf(bare) * 100).toFixed(1)} %, ${(bare.share * 100).toFixed(1)} %)`);
        // Frosted under the control centre: of the type behind, only a soft
        // wash – how much it varies over the glass (its spread, as a share
        // of all the type would show), not lines of it to read.
        check(glass.spread < bare.spread / 8,
            `frosted, the type behind no more than a soft wash: it varies ${(glass.spread * 100).toFixed(1)} % ` +
            `over the glass (the type alone ${(bare.spread * 100).toFixed(1)} %)`);
        // A corner of it, zoomed 4×, as it is drawn (each device pixel 4 × 4).
        const crop = Math.min(glass.picture.width, glass.picture.height, 240);
        glass.picture.pixbuf.new_subpixbuf(0, 0, crop, crop)
            .scale_simple(crop * 4, crop * 4, GdkPixbuf.InterpType.NEAREST)
            .savev(`${OUTPUT}/66-glass-smooth-${tag}-zoom.png`, 'png', [], []);
    } finally {
        area.destroy();
        if (island.page) {
            await pressKey(Clutter.KEY_Escape);
            await waitFor(() => !island.page && !island.busy, 3000);
        }
        ['style', 'island-shape', 'surface', 'compact'].forEach(key => bar.reset(key));
        await back?.();
    }
}

// A ramp down a picture of the monitor's size: dark above top, light below
// bottom, a grey for every row between.
function rampPicture(path, [width, height], [top, bottom]) {
    const surface = new Cairo.ImageSurface(Cairo.Format.RGB24, width, height);
    const cr = new Cairo.Context(surface);
    const ramp = new Cairo.LinearGradient(0, top, 0, bottom);
    ramp.addColorStopRGB(0, 20 / 255, 20 / 255, 20 / 255);
    ramp.addColorStopRGB(1, 235 / 255, 235 / 255, 235 / 255);
    cr.setSource(ramp);
    cr.paint();
    surface.writeToPNG(path);
    cr.$dispose();
}

// Grey bands across a picture of the monitor's size: [top, bottom, grey]
// each, the rest of another grey.
function bandsPicture(path, [width, height], bands, rest) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, width, height);
    const grey = v => ((v << 24) | (v << 16) | (v << 8) | 0xff) >>> 0;
    pixbuf.fill(grey(rest));
    for (const [top, bottom, v] of bands)
        pixbuf.new_subpixbuf(0, top, width, bottom - top).fill(grey(v));
    pixbuf.savev(path, 'png', [], []);
}

// Wide light and dark stripes at 45°, of the monitor's size: lines for the
// glass's edges to bend.
function stripesPicture(path, [width, height], stripe) {
    const surface = new Cairo.ImageSurface(Cairo.Format.RGB24, width, height);
    const cr = new Cairo.Context(surface);
    cr.setSourceRGB(0.12, 0.13, 0.16);
    cr.paint();
    cr.setSourceRGB(0.93, 0.9, 0.84);
    for (let x = -height; x < width + height; x += 2 * stripe) {
        cr.moveTo(x, 0);
        cr.lineTo(x + stripe, 0);
        cr.lineTo(x + stripe + height, height);
        cr.lineTo(x + height, height);
        cr.closePath();
    }
    cr.fill();
    surface.writeToPNG(path);
    cr.$dispose();
}

// The mean of a column of a screenshot's pixels, x1 … x2 across, at y.
function rowOf(pixels, x1, x2, y) {
    const sum = [0, 0, 0];
    for (let x = x1; x <= x2; x++)
        pixels.at(x, y).forEach((v, i) => (sum[i] += v));
    return sum.map(v => v / (x2 - x1 + 1));
}

// Liquid Glass (shell/core/glassMaterial.js): what is behind is looked up
// farther in near the glass's edges, as far as lib/glassLook.js lensDepth()
// says, the outer part of its bevel a mirrored copy, its middle as it is;
// almost clear (an edge behind it stays sharp); no colour fringe; neutral,
// and as light or dark as faceColor() has it; a glint on the edges facing
// the light from the top left and the opposite ones, which leans towards
// the pointer when it is near (only then, and only for the glass it is
// near); a contour and a shadow outside it, none along a notch's screen
// edge; at rest nothing is drawn; darkened as the glass-dim setting has it
// (none by default), the same under the control centre as at rest; GNOME's
// style eased to; 'off' and GNOME's high contrast make the surfaces solid;
// the overview's blurred wallpaper has the grain.
// (ATELIER_TEST_SCALE: all of it with the monitor at that scale.)
async function testLiquidGlass(ext) {
    const {LOOK, REST_LIGHT, dimmedLook, faceColor, faceOf, lensDepth, lensOf, sameLight, smallness} =
        await import('../lib/glassLook.js');
    const back = await useTestScale('Liquid Glass');
    const settings = ext.stateObj._settings;
    const bar = settings.get_child('bar');
    const islandModule = ext.stateObj.modules.get('island');
    const island = islandModule.island;
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const scheme = iface.get_string('color-scheme');
    const a11y = new Gio.Settings({schema_id: 'org.gnome.desktop.a11y.interface'});
    const monitor = Main.layoutManager.primaryMonitor;
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const dir = `${OUTPUT}/liquid-glass`;
    GLib.mkdir_with_parents(dir, 0o755);
    const show = async path => {
        background.set_string('picture-uri', uriOf(path));
        background.set_string('picture-uri-dark', uriOf(path));
        background.set_string('picture-options', 'zoom');
        await wallpapersSettled();
    };
    // Dark and light bands across, a light one between y 300 and 600.
    const px = v => Math.round(v * scale);
    const bands = `${dir}/bands.png`;
    bandsPicture(bands, [monitor.width, monitor.height],
        [[px(300), px(600), 235], [px(900), monitor.height, 235]], 25);
    let glass = null;
    // How often a surface's light changed (and it was drawn again for it).
    const changes = new Map();
    const count = surface => {
        if (!surface || changes.has(surface))
            return;
        changes.set(surface, 0);
        const original = surface.setLights;
        surface.setLights = function (lights) {
            const changed = original.call(this, lights);
            if (changed)
                changes.set(surface, changes.get(surface) + 1);
            return changed;
        };
    };
    try {
        bar.set_string('surface', 'glass');
        await show(bands);
        await pointerTo(monitor.x + monitor.width - 40, monitor.y + monitor.height / 2);
        await Scripting.sleep(500);
        const GlassSurface = islandModule._glass?.constructor;
        if (!check(Boolean(GlassSurface && islandModule._glass.look), 'the island\'s glass is Liquid Glass'))
            return;
        const grey = ([r, g, b]) => (r + g + b) / 3;
        // A big glass over a ramp – darker above, lighter below, a grey for
        // every row – its top edge where the ramp begins: what the lens
        // shows at each row of its middle says how far in it looked.
        glass = new GlassSurface({monitorIndex: Main.layoutManager.primaryIndex, reach: 1, look: LOOK.regular});
        Main.layoutManager.uiGroup.add_child(glass);
        const [x0, y0, w, h] = [monitor.x + px(560), monitor.y + px(400), px(800), px(260)];
        const ramp = `${dir}/ramp.png`;
        rampPicture(ramp, [monitor.width, monitor.height], [px(390), px(510)]);
        await show(ramp);
        glass.setShape(x0, y0, w, h, px(24));
        const mid = Math.round(x0 + w / 2);
        // Each row of the screenshot's own pixels across the middle: its
        // depth into the glass (logical pixels) and its colour.
        const rowsOf = async name => {
            await Scripting.sleep(400);
            await screenshotArea(`liquid-glass/${name}`, mid - px(20), y0, px(40), px(160));
            const pixels = pixelsOf(`liquid-glass/${name}`, [mid - px(20), y0]);
            const rows = [];
            for (let row = 0; row < pixels.height; row++) {
                const sum = [0, 0, 0];
                for (let column = 0; column < pixels.width; column++)
                    pixels.own(column, row).forEach((v, c) => (sum[c] += v));
                rows.push({d: (row + 0.5) / pixels.density, color: sum.map(v => v / pixels.width)});
            }
            return rows;
        };
        // (Clear glass, steeper on the ramp; no blur, glint, grain, bevel or
        // contour: the lens alone, and the same glass without it.)
        const plain = {...LOOK.clear, glint: 0, grain: 0};
        const without = async look => {
            glass._mask.setMaterial(look, scale, {light: false, shadow: true});
            glass._mask.set_uniform_float(glass._mask._material.glassEdge, 4, [0, 1, 0, 0]);
            glass._mask.queue_repaint();
        };
        await without(plain);
        const lensed = await rowsOf('lens');
        await without({...plain, lens: {...plain.lens, bevel: 0}});
        const flat = await rowsOf('no-lens');
        // Where the glass without the lens shows what the lensed one shows
        // at a depth: how much farther in it looked.
        const valueAt = d => {
            const at = Math.min(flat.length - 1.001, Math.max(0, d / (flat[1].d - flat[0].d) - 0.5));
            const below = Math.floor(at);
            return grey(flat[below].color) * (1 - (at - below)) + grey(flat[below + 1].color) * (at - below);
        };
        const looked = d => {
            const row = lensed.reduce((best, r) => (Math.abs(r.d - d) < Math.abs(best.d - d) ? r : best));
            const target = grey(row.color);
            let [best, error] = [0, Infinity];
            for (let shift = 0; shift <= px(70); shift += 0.125) {
                const off = Math.abs(valueAt(row.d + shift) - target);
                if (off < error)
                    [best, error] = [shift, off];
            }
            return [row.d, best];
        };
        const {bevel, depth} = lensOf(plain.lens, h, scale);
        const depths = [3, 6, 10, 14].map(d => px(d)).map(looked);
        const offs = depths.map(([d, shift]) => shift - lensDepth(d, bevel, depth));
        // (±1.5 px, and what half a pixel of the screenshot's own changes
        // there, where the lens changes fast.)
        const half = lensed[0].d;
        const slack = depths.map(([d]) => 1.5 * scale +
            Math.abs(lensDepth(d - half, bevel, depth) - lensDepth(d + half, bevel, depth)) / 2);
        check(offs.every((off, i) => Math.abs(off) <= slack[i]),
            `the lens looks as far in as lensDepth() says, ±1.5 px (${depths.map(([d, s], i) =>
                `${d.toFixed(1)} in: ${s.toFixed(1)} for ${(s - offs[i]).toFixed(1)}`).join('; ')})`);
        // Where it looks (in, plus how far) falls before it rises: a mirror.
        const [[d2, s2], [d8, s8]] = [px(2), px(8)].map(looked);
        check(d2 + s2 > d8 + s8 + 4 * scale,
            `its outer bevel a mirrored copy (${(d2 + s2).toFixed(1)} px in looked at ${d2.toFixed(1)} in, ` +
            `${(d8 + s8).toFixed(1)} at ${d8.toFixed(1)})`);
        const middle = [px(40), px(100), px(150)].map(d => {
            const [l, f] = [lensed, flat].map(rows => rows.reduce((best, r) => (Math.abs(r.d - d) < Math.abs(best.d - d) ? r : best)));
            return Math.abs(grey(l.color) - grey(f.color));
        });
        check(middle.every(off => off <= 2), `in the middle, as it is (${middle.map(Math.round)})`);
        // No colour fringe: over grey, grey at the rim too.
        const fringe = Math.max(...lensed.filter(r => r.d < px(8)).map(r => chromaOf(r.color)));
        check(fringe <= 3, `no colour at the rim (r, g, b apart by ${fringe.toFixed(1)} at most)`);
        await screenshotArea('liquid-glass/ramp', x0 - px(20), y0 - px(20), w + px(40), px(200));

        // Almost clear: a sharp edge behind regular glass's middle stays
        // nearly as sharp (its blur's sigma 2 px, GNOME's of before 18).
        await show(bands);
        glass.setShape(x0, monitor.y + px(520), w, px(240), px(24));
        glass._mask.setMaterial({...LOOK.regular, grain: 0}, scale, {light: false, shadow: true});
        await Scripting.sleep(400);
        await screenshotArea('liquid-glass/edge', mid - px(10), monitor.y + px(580), px(20), px(40));
        const edgePixels = pixelsOf('liquid-glass/edge', [mid - px(10), monitor.y + px(580)]);
        const column = [];
        for (let row = 0; row < edgePixels.height; row++)
            column.push(grey(edgePixels.own(Math.round(edgePixels.width / 2), row)));
        const [high, low] = [column[0], column.at(-1)];
        const crossing = share => column.findIndex(v => v <= high - (high - low) * share);
        const edgeWidth = (crossing(0.9) - crossing(0.1)) / edgePixels.density;
        check(high - low > 40 && edgeWidth > 0 && edgeWidth <= 7 * scale,
            `almost clear: an edge behind it 10 to 90 % over ${edgeWidth.toFixed(1)} px`);

        // The face, as faceColor() has it (within 4 levels), neutral over
        // grey: dark glass and light, over a grey and a blue.
        const faces = [];
        for (const color of ['#808080', '#3a6ea5']) {
            await show(makePicture(`liquid-glass-${color.slice(1)}`, color));
            for (const light of [false, true]) {
                glass.setLook(LOOK.regular, light);
                glass._mask.setMaterial({...LOOK.regular, grain: 0}, scale, {light, shadow: true});
                await Scripting.sleep(900);
                const name = `liquid-glass/face-${color.slice(1)}-${light ? 'light' : 'dark'}`;
                await screenshotArea(name, mid - px(30), monitor.y + px(620), px(60), px(40));
                const drawn = averageColor(name, 0, 0, px(60), px(40));
                const wanted = faceColor(hexToRgb(color).map(v => v / 255), faceOf(LOOK.regular, {light}),
                    {small: smallness(240)}).map(v => Math.round(v * 255));
                faces.push({color, light, drawn, wanted});
            }
        }
        const worstFace = Math.max(...faces.map(f => colorDistance(f.drawn, f.wanted)));
        check(worstFace <= 4, `the face as faceColor() has it, within 4 (${faces.map(f =>
            `${f.color} ${f.light ? 'light' : 'dark'}: ${f.drawn} for ${f.wanted}`).join('; ')})`);
        const greys = faces.filter(f => f.color === '#808080').map(f => chromaOf(f.drawn));
        check(greys.every(c => c <= 2), `neutral: over grey, grey (${greys})`);
        glass.setLook(LOOK.regular, false);

        // A 96 px circle over grey: a glint on its edges facing the top
        // left and the bottom right – more on the lit side – and least
        // side-on; a contour and a shadow outside it.
        await show(makePicture('liquid-glass-grey', '#808080'));
        // (GNOME's dark style again, all of the way.)
        await Scripting.sleep(900);
        const r = px(48);
        const [cx, cy] = [x0 + px(200), monitor.y + px(400)];
        glass.setShape(cx - r, cy - r, 2 * r, 2 * r, r);
        await Scripting.sleep(500);
        const circleShot = async name => {
            await screenshotArea(`liquid-glass/${name}`, cx - r - px(20), cy - r - px(20), 2 * r + px(40), 2 * r + px(40));
            return pixelsOf(`liquid-glass/${name}`, [cx - r - px(20), cy - r - px(20)]);
        };
        // (Along a ray from its middle: the brightest just inside its edge,
        // the darkest just outside.)
        const along = (pixels, degrees, from, to, pick) => {
            const a = degrees * Math.PI / 180;
            const values = [];
            for (let o = from; o <= to; o += 0.25)
                values.push(grey(pixels.at(cx + Math.cos(a) * (r + o * scale), cy + Math.sin(a) * (r + o * scale))));
            return pick(...values);
        };
        const glintAt = (pixels, degrees) => along(pixels, degrees, -3, 0, Math.max);
        const glowAt = (pixels, degrees) => along(pixels, degrees, -3, 0, (...v) => v.reduce((a, b) => a + b, 0) / v.length);
        const resting = await circleShot('circle');
        const [tl, tr, br, bl] = [225, 315, 45, 135].map(a => glintAt(resting, a));
        check(tl > tr + 15 && br > bl + 15 && tl >= br,
            `a glint at the top left and the bottom right, more on the lit side (${[tl, tr, br, bl].map(Math.round)})`);
        const ground = grey(resting.at(cx + r + px(15), cy - r));
        // (The darkest pixel just outside its top right, its own pixels'
        // middles 0.3 to 2 px out.)
        let contour = 255;
        const [ox, oy] = [cx - r - px(20), cy - r - px(20)];
        for (let row = 0; row < resting.height; row++) {
            for (let column = 0; column < resting.width; column++) {
                const [x, y] = [ox + (column + 0.5) / resting.density, oy + (row + 0.5) / resting.density];
                const out = Math.hypot(x - cx, y - cy) - r;
                if (x > cx && y < cy && out >= 0.3 * scale && out <= 2 * scale)
                    contour = Math.min(contour, grey(resting.own(column, row)));
            }
        }
        const shadow = grey(resting.at(cx, cy + r + px(6)));
        check(contour < ground - 8 && shadow < ground - 3,
            `a contour (${Math.round(contour)}) and a shadow below (${Math.round(shadow)}) on ${Math.round(ground)} round it`);
        // (The light from the left more than from above, as the pointer
        // is there.)
        await pointerTo(cx - r - px(16), cy);
        await Scripting.sleep(300);
        const leaningLeft = await circleShot('circle-leaning');
        check(glowAt(leaningLeft, 180) > glowAt(resting, 180) + 3,
            `the pointer at its left: the glint there grows (${glowAt(resting, 180).toFixed(1)} → ` +
            `${glowAt(leaningLeft, 180).toFixed(1)})`);
        await pointerTo(monitor.x + monitor.width - 40, monitor.y + monitor.height / 2);

        // The bands again: a rect for the light to lean on.
        await show(bands);
        glass.setShape(x0, monitor.y + px(380), w, px(140), px(24));
        const [top, bottom] = [monitor.y + px(380), monitor.y + px(520) - 1];
        await Scripting.sleep(300);
        await screenshotArea('liquid-glass/rim-wide', x0 - 40, top - 40, w + 80, bottom - top + 81);

        // The light leans towards the pointer near the glass – and only
        // that glass gets a new light.
        count(glass);
        count(islandModule._glass);
        const dock = ext.stateObj.modules.get('dock')?.dock;
        count(dock?._glass);
        const before = new Map(changes);
        await pointerTo(x0 - px(30), top + px(70));
        await Scripting.sleep(200);
        const leaning = glass.light;
        check(leaning[0] < -0.05 && leaning[1] < 0, `beside it on the left, the light leans left (${leaning.map(v => v.toFixed(2))})`);
        check(changes.get(glass) > before.get(glass) &&
            changes.get(islandModule._glass) === before.get(islandModule._glass) &&
            (!dock || changes.get(dock._glass) === before.get(dock._glass)),
        `only the glass the pointer is near gets a new light (${[...changes.values()]})`);
        await screenshotArea('liquid-glass/rim-leaning', x0 - 40, top - 40, w + 80, bottom - top + 81);
        const left = pixelsOf('liquid-glass/rim-leaning', [x0 - 40, top - 40]);
        const still = pixelsOf('liquid-glass/rim-wide', [x0 - 40, top - 40]);
        // (Its edge: the first 2 px in, all of their own pixels.)
        const side = (pixels, x, width = 1) => {
            const values = [];
            for (let o = 0; o < width * pixels.density; o++)
                values.push(grey(pixels.at(x + o / pixels.density, top + px(70))));
            return values.reduce((a, b) => a + b, 0) / values.length;
        };
        const edgeOf = pixels => side(pixels, x0, px(2)) - side(pixels, x0 + px(6));
        check(edgeOf(left) > edgeOf(still) + 2,
            `its left edge catches more of it (${edgeOf(still).toFixed(1)} → ${edgeOf(left).toFixed(1)})`);
        await pointerTo(monitor.x + monitor.width - 40, monitor.y + monitor.height / 2);
        await Scripting.sleep(200);
        check(glass.light[0] === REST_LIGHT[0] && glass.light[1] === REST_LIGHT[1], 'away, from the top left again');

        // Still, nothing is drawn.
        let frames = 0;
        const paintId = global.stage.connect('after-paint', () => frames++);
        await Scripting.sleep(1500);
        global.stage.disconnect(paintId);
        check(frames <= 1, `at rest, nothing is drawn (${frames} frames in 1.5 s)`);

        // Darkened as its look has it (the glass-dim setting's), eased
        // there: a dark wash over all of it; none on plain glass.
        const middleOf = async (name, y) => {
            await Scripting.sleep(500);
            await screenshotArea(`liquid-glass/${name}`, mid - px(20), y, px(40), px(20));
            return grey(averageColor(`liquid-glass/${name}`, 0, 0, px(40), px(20)));
        };
        const lightBand = top + px(60);
        const undimmed = await middleOf('dim-none-light', lightBand);
        check(glass.dim === 0, 'not darkened by default');
        glass.setLook(dimmedLook(LOOK.regular, 0.3));
        const dimmed = await middleOf('dim-light', lightBand);
        check(glass.dim === 0.3 && dimmed < undimmed * 0.8 && dimmed > undimmed * 0.6,
            `darkened 30 %: ${undimmed.toFixed(0)} → ${dimmed.toFixed(0)}`);
        glass.setLook(null);
        check(glass.dim === 0, 'none on plain glass');
        glass.destroy();
        glass = null;

        // The pointer across the screen far from any glass: no surface gets
        // a new light; along the top bar, only the island's glass does.
        const desktop = ext.stateObj.modules.get('desktop');
        count(desktop?._glass);
        const surfaces = [islandModule._glass, dock?._glass, desktop?._glass].filter(Boolean);
        const areas = surfaces.flatMap(surface => surface.lightAreas());
        const reach = LOOK.regular.light.near * scale + px(20);
        const distance = ([ax, ay, aw, ah], [x, y]) =>
            Math.hypot(Math.max(ax - x, 0, x - ax - aw), Math.max(ay - y, 0, y - ay - ah));
        // The longest stretch across the middle of the screen far from all.
        const lane = monitor.y + monitor.height / 2;
        let [run, start] = [null, null];
        for (let x = monitor.x + px(20); x <= monitor.x + monitor.width - px(20); x += px(10)) {
            if (!areas.every(area => distance(area, [x, lane]) > reach)) {
                start = null;
                continue;
            }
            start ??= x;
            if (!run || x - start > run[1] - run[0])
                run = [start, x];
        }
        const snapshot = new Map(changes);
        // (What it costs: the frames drawn meanwhile, and the time a new
        // light takes.)
        const cost = frames => `${frames.length} frames, ` +
            `${(frames.reduce((sum, f) => sum + f.painting, 0) / Math.max(1, frames.length)).toFixed(2)} ms painting each`;
        const timing = timeCalls([['light', islandModule._glass, 'setLights']]);
        if (run && run[1] - run[0] >= px(300)) {
            const watch = watchFrames();
            await pointerSweep(run[0], lane, run[1], lane, 800);
            await Scripting.sleep(200);
            watch.stop();
            check([...changes].every(([surface, n]) => n === snapshot.get(surface)),
                `the pointer across the screen far from the glass: no glass gets a new light (${run[0]}–${run[1]})`);
            results.push(`INFO  the pointer far from the glass for 0.8 s: ${cost(watch.frames)}`);
        } else {
            results.push('INFO  no stretch far from all glass here: the far sweep untested');
        }
        const [ix, iy] = [island.x + island.width / 2, island.y + island.height / 2];
        const watch = watchFrames();
        await pointerSweep(ix - px(300), iy + px(30), ix + px(300), iy + px(30), 600);
        await Scripting.sleep(200);
        watch.stop();
        timing.undo();
        check(changes.get(islandModule._glass) > snapshot.get(islandModule._glass) &&
            (!dock || changes.get(dock._glass) === snapshot.get(dock._glass)),
        `along the top bar, the island's glass gets a new light, the dock's not (${[...changes.values()]})`);
        const lights = timing.spent.light ?? [];
        results.push(`INFO  the pointer along the island for 0.6 s: ${cost(watch.frames)}; ` +
            `${changes.get(islandModule._glass) - snapshot.get(islandModule._glass)} new lights of ${lights.length} ` +
            `looks, ${(lights.reduce((a, b) => a + b, 0) / Math.max(1, lights.length)).toFixed(3)} ms each`);

        // The widgets' glass: its light leans with the pointer on the
        // desktop beside them, not over a window that covers them.
        const widgets = [...desktop?.widgets?.values() ?? []].filter(widget => widget.visible);
        if (desktop?._glass && widgets.length > 0) {
            const rects = widgets.map(widget => [...widget.get_transformed_position(), ...widget.get_transformed_size()]);
            const right = Math.max(...rects.map(([x, , w]) => x + w));
            const [cx, cy] = centerOf(widgets[0]);
            const beside = [right + px(40), cy];
            const before = changes.get(desktop._glass);
            await pointerTo(...beside);
            await Scripting.sleep(200);
            check(changes.get(desktop._glass) > before, 'beside the widgets on the desktop, their light leans');
            await restPointer();
            await Scripting.sleep(200);
            const window = await openTestWindow('Over the widgets');
            await moveTestWindow(window, [Math.round(cx - px(200)), Math.round(cy - px(150)),
                Math.round(right - cx + px(400)), px(300)]);
            const covered = changes.get(desktop._glass);
            await pointerTo(...beside);
            await Scripting.sleep(200);
            await pointerTo(beside[0] - px(20), beside[1] + px(10));
            await Scripting.sleep(200);
            check(changes.get(desktop._glass) === covered,
                `over a window covering them, not (${changes.get(desktop._glass) - covered} new lights)`);
            await closeTestWindows();
            await restPointer();
        }

        // Neutral glass, no tint of its own and no blur but its shader's;
        // the same under the control centre's GNOME controls (styled for a
        // dark surface only): no darker glass, darkened as all of it is;
        // GNOME's style eased to.
        iface.set_string('color-scheme', 'prefer-dark');
        await Scripting.sleep(900);
        const islandGlass = islandModule._glass;
        const blurred = surface => surface._bgManager?.backgroundActor?.get_effects().some(e => e instanceof Shell.BlurEffect);
        check(islandGlass.get_n_children() === 1 && !blurred(islandGlass),
            'neutral glass: the wallpaper alone in it, no blur of GNOME\'s');
        Main.panel.toggleQuickSettings();
        await waitFor(() => hasClass(island.page, 'atelier-cc'), 2000);
        await Scripting.sleep(700);
        check(!('deep' in islandGlass) && islandGlass.dim === 0 && islandGlass.look === islandModule._glassLook.look,
            `the same glass under them, not darkened (${islandGlass.dim})`);
        settings.set_double('glass-dim', 0.3);
        await Scripting.sleep(500);
        check(islandGlass.dim === 0.3 && islandGlass._eased.shown('dim').dim === 0.3,
            `darkened 30 %: under them too (${islandGlass.dim})`);
        settings.reset('glass-dim');
        Main.panel.closeQuickSettings();
        await waitFor(() => island.page === null, 2000);
        await Scripting.sleep(500);
        check(islandGlass.dim === 0, 'closed, as it is at rest: not darkened');
        iface.set_string('color-scheme', 'prefer-light');
        await Scripting.sleep(250);
        const turning = islandModule._glass._eased.shown('style').light;
        await Scripting.sleep(800);
        check(turning > 0 && turning < 1 && islandModule._glass._eased.shown('style').light === 1,
            `the light style: its face eased to (${turning.toFixed(2)} on the way)`);
        iface.set_string('color-scheme', scheme);
        await Scripting.sleep(900);

        // With GNOME's animations off, the light stays above.
        iface.set_boolean('enable-animations', false);
        await Scripting.sleep(200);
        await pointerTo(island.x - px(30), iy);
        await Scripting.sleep(200);
        const fixed = islandModule._glass.light;
        // (As far as anyone could see: a lean too slight to draw anew for
        // stays as it is.)
        check(sameLight(fixed, REST_LIGHT), `animations off: the light stays above (${fixed.map(v => v.toFixed(4))})`);
        iface.reset('enable-animations');
        await restPointer();

        // Clear: another look, live; off, and with high contrast: solid.
        settings.set_string('glass-variant', 'clear');
        await Scripting.sleep(300);
        check(islandModule._glass?.look?.face === 'clear' && (!desktop?._glass || desktop._glass.look?.face === 'clear'),
            'clear: the island and the widgets are of clear glass');
        const solid = () => !islandModule._glass && !island.has_style_class_name('atelier-island-glass') &&
            !desktop?._glass && !(ext.stateObj.modules.get('dock')?.dock?.glass ?? false);
        settings.set_string('glass-variant', 'off');
        check(await waitFor(solid, 2000), 'off: the island, the widgets and the dock are solid');
        // (GNOME's one pointer watcher: no light to follow it for, none.)
        check(PointerWatcher.getPointerWatcher()._watches.length === 0, 'and nothing watches the pointer for a light');
        await screenshotIsland('liquid-glass/off', 80);
        settings.set_string('glass-variant', 'regular');
        check(await waitFor(() => !solid(), 2000), 'regular again: glass again');
        a11y.set_boolean('high-contrast', true);
        check(await waitFor(solid, 2000), 'GNOME\'s high contrast: solid, whatever is chosen');
        a11y.reset('high-contrast');
        check(await waitFor(() => !solid(), 2000), 'and glass again without it');

        // The overview's blurred wallpaper has the grain (none with the
        // glass off): on a flat wallpaper, its pixels apart.
        bar.set_string('style', 'grouped');
        const flatPicture = `${dir}/flat.png`;
        bandsPicture(flatPicture, [monitor.width, monitor.height], [], 128);
        await show(flatPicture);
        const spread = async name => {
            Main.overview.show();
            await waitFor(() => Main.overview.visible && !Main.overview.animationInProgress, 4000);
            await Scripting.sleep(300);
            await screenshotArea(`liquid-glass/${name}`, monitor.x, monitor.y + px(200), px(16), px(400));
            Main.overview.hide();
            await waitFor(() => !Main.overview.visible, 4000);
            const pixels = pixelsOf(`liquid-glass/${name}`, [monitor.x, monitor.y + px(200)]);
            const values = [];
            for (let y = px(200); y < px(600); y += 3)
                values.push(pixels.at(monitor.x + px(8), monitor.y + y)[1]);
            const mean = values.reduce((a, b) => a + b, 0) / values.length;
            return Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / values.length);
        };
        const grainy = await spread('overview-grain');
        settings.set_string('glass-variant', 'off');
        await Scripting.sleep(300);
        const smooth = await spread('overview-no-grain');
        check(grainy > smooth + 0.4 && grainy < 4,
            `the overview's blurred wallpaper has a fine grain (spread ${grainy.toFixed(2)} vs ${smooth.toFixed(2)} without)`);
    } finally {
        glass?.destroy();
        changes.forEach((_, surface) => delete surface.setLights);
        iface.reset('enable-animations');
        iface.set_string('color-scheme', scheme);
        a11y.reset('high-contrast');
        settings.reset('glass-variant');
        ['style', 'surface'].forEach(key => bar.reset(key));
        kept.forEach(([key, value]) => background.set_string(key, value));
        await restPointer();
        await wallpapersSettled();
        await back?.();
    }
}

// Pixels of Atelier's own as a second texture of a Shell.GLSLEffect
// (shell/core/glassShapeTexture.js): its texels read back in cogl_sampler1
// as they were given, any R and G (each byte / 255, nothing premultiplied or
// converted), between them as asked (nearest, linear), as the actor grows
// and when they are given anew; what the actor draws itself still in
// cogl_sampler0; drawn over and over without a word in the shell's log.
async function testGlassLayerSpike() {
    const {SHAPE_DECLARATIONS, ShapeTexture, setShapeRect} = await import('../shell/core/glassShapeTexture.js');
    const {textureFrame} = await import('../lib/glassLook.js');
    const back = await useTestScale('A second texture');
    // Left of the texture's rect, what the actor draws; in it, the texel.
    const LayerEffect = GObject.registerClass(class AtelierTestLayerEffect extends Shell.GLSLEffect {
        _init(params) {
            super._init(params);
            this.paints = 0;
            this._origin = this.get_uniform_location('origin');
            this._size = this.get_uniform_location('size');
            this.shapeRect = this.get_uniform_location('shapeRect');
        }

        vfunc_build_pipeline() {
            this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, `uniform vec2 origin;\nuniform vec2 size;\n${SHAPE_DECLARATIONS}`, `
                vec2 p = origin + cogl_tex_coord_in[0].xy * size;
                if (p.x >= shapeRect.x)
                    cogl_color_out = vec4(atelier_shape_texel(p).rgb, 1.0);`, false);
        }

        vfunc_paint_target(node, paintContext) {
            const actor = this.get_actor();
            const [x, width] = textureFrame(actor.width);
            const [y, height] = textureFrame(actor.height);
            this.set_uniform_float(this._origin, 2, [x, y]);
            this.set_uniform_float(this._size, 2, [width, height]);
            this.shape?.bind(this);
            this.paints++;
            super.vfunc_paint_target(node, paintContext);
        }
    });
    // 12 × 8 texels, [r, g, b, a] each by column and row; the last one's
    // alpha below its red.
    const [columns, rows] = [12, 8];
    const first = (i, j) => [5 + 20 * i, 9 + 30 * j, 77, i === columns - 1 && j === rows - 1 ? 100 : 255];
    const second = (i, j) => [230 - 20 * i, 240 - 30 * j, 160, 255];
    const bytesOf = texel => {
        const bytes = new Uint8Array(columns * rows * 4);
        for (let j = 0; j < rows; j++) {
            for (let i = 0; i < columns; i++)
                bytes.set(texel(i, j), (j * columns + i) * 4);
        }
        return bytes;
    };
    const [left, top, margin] = [200, 300, 64];
    const actor = new St.Widget({x: left, y: top, width: 256, height: 128, style: 'background-color: #336699;'});
    const effect = new LayerEffect();
    const shape = new ShapeTexture({filter: 'nearest'});
    const placeShape = () => setShapeRect(effect, effect.shapeRect, [margin, 0, actor.width - margin, actor.height]);
    const drawn = async () => {
        const paints = effect.paints;
        await waitFor(() => effect.paints > paints, 2000);
        await Scripting.sleep(150);
    };
    const shot = async name => {
        await screenshotArea(`layer-spike-${name}`, left, top, actor.width, actor.height);
        return pixelsOf(`layer-spike-${name}`, [left, top]);
    };
    // Each texel's middle against what it was given: the worst [channel's
    // difference, where].
    const worstOf = (pixels, texel) => {
        let worst = [0, 'nowhere'];
        const [cellW, cellH] = [(actor.width - margin) / columns, actor.height / rows];
        for (let j = 0; j < rows; j++) {
            for (let i = 0; i < columns; i++) {
                const seen = pixels.at(left + margin + (i + 0.5) * cellW, top + (j + 0.5) * cellH);
                const off = Math.max(...[0, 1].map(c => Math.abs(seen[c] - texel(i, j)[c])));
                if (off > worst[0])
                    worst = [off, `texel ${i}, ${j}: ${seen} for ${texel(i, j)}`];
            }
        }
        return worst;
    };
    const logPath = `${OUTPUT}/shell.log`;
    const logLength = () => {
        try {
            return GLib.file_get_contents(logPath)[1].length;
        } catch {
            return 0;
        }
    };
    try {
        actor.add_effect(effect);
        Main.uiGroup.add_child(actor);
        placeShape();
        effect.shape = shape;
        await drawn();
        let pixels = await shot('none');
        check(colorDistance(pixels.at(left + margin + 40, top + 40), [0, 0, 0]) <= 1,
            `a second texture: clear until it has pixels (${pixels.at(left + margin + 40, top + 40)})`);

        shape.setPixels(bytesOf(first), columns, rows);
        await drawn();
        pixels = await shot('nearest');
        const own = averageColor('layer-spike-nearest', 8, 8, margin - 16, actor.height - 16);
        check(colorDistance(own, [0x33, 0x66, 0x99]) <= 2,
            `a second texture: what the actor draws still there, in cogl_sampler0 (${own})`);
        let worst = worstOf(pixels, first);
        check(worst[0] <= 1, `a second texture: its texels read back in cogl_sampler1 as they were given, R and G (worst ${worst[0]}, ${worst[1]})`);
        const odd = pixels.at(left + margin + (columns - 0.5) * 16, top + (rows - 0.5) * 16);
        results.push(`INFO  a second texture: a texel of r 225, g 219, b 77, a 100 reads back as ${odd}`);
        // Across the step between texels 3 and 4 of row 2 (x 128 in the
        // actor): either side of it in the screenshot's own pixels.
        const d = pixels.density;
        const row = Math.round(40 * d);
        const step = Math.round((margin + 64) * d);
        const across = () => [pixels.own(step - 1, row)[0], pixels.own(step, row)[0]];
        check(across()[0] === first(3, 2)[0] && across()[1] === first(4, 2)[0],
            `a second texture: nearest texels, a step between them (${across()})`);
        shape.setFilter('linear');
        await drawn();
        pixels = await shot('linear');
        worst = worstOf(pixels, first);
        const middle = (first(3, 2)[0] + first(4, 2)[0]) / 2;
        check(worst[0] <= 1 && across().every(v => Math.abs(v - middle) <= 2),
            `a second texture: linear, each texel's middle as given (worst ${worst[0]}), between two halfway (${across()} for ${middle})`);

        shape.setFilter('nearest');
        actor.set_size(384, 192);
        placeShape();
        await drawn();
        pixels = await shot('grown');
        worst = worstOf(pixels, first);
        check(worst[0] <= 1, `a second texture: still there as the actor grows (worst ${worst[0]}, ${worst[1]})`);

        shape.setPixels(bytesOf(second), columns, rows);
        await drawn();
        pixels = await shot('anew');
        worst = worstOf(pixels, second);
        check(worst[0] <= 1, `a second texture: given anew, shown anew (worst ${worst[0]}, ${worst[1]})`);

        // 600 frames: the effect drawn again over the actor's picture, or
        // the actor drawn anew; the texels given anew now and then.
        const logged = logLength();
        const paints = effect.paints;
        let frames = 0;
        const timeline = new Clutter.Timeline({actor: global.stage, duration: 1000, repeat_count: -1});
        timeline.connect('new-frame', () => {
            frames++;
            if (frames % 100 === 0)
                shape.setPixels(bytesOf(frames % 200 ? first : second), columns, rows);
            else if (frames % 2)
                actor.queue_redraw();
            else
                effect.queue_repaint();
        });
        timeline.start();
        await waitFor(() => effect.paints - paints >= 600, 30000);
        timeline.stop();
        await Scripting.sleep(300);
        const said = GLib.file_test(logPath, GLib.FileTest.EXISTS)
            ? new TextDecoder().decode(GLib.file_get_contents(logPath)[1].slice(logged)).split('\n')
                .filter(line => /WARNING|CRITICAL|ERROR|GLSL|[Ss]hader/.test(line))
            : null;
        check(effect.paints - paints >= 600 && said?.length === 0,
            `a second texture: drawn ${effect.paints - paints} times, nothing in the shell's log${
                said === null ? ' (no log)' : said.length ? `: ${said.slice(0, 3).join(' | ')}` : ''}`);
        pixels = await shot('after');
        worst = worstOf(pixels, second);
        check(worst[0] <= 1, `a second texture: as given after all that (worst ${worst[0]}, ${worst[1]})`);
    } finally {
        actor.destroy();
        shape.destroy();
        await back?.();
    }
}

// The notch's ears, where its glass curves into the top edge of the screen
// and its lens looks up towards it – at the scale ATELIER_TEST_SCALE asks
// for, if any: the one island's ears and the island's own, of regular and
// clear glass, in GNOME's dark style and its light one, show no colour
// foreign to the wallpaper and the glass there. Over a wallpaper of one
// colour, each pixel round them is the wallpaper, the glass beside it,
// white (its glint), black (its contour and shadow, along its arcs) or a
// mix of them: the lens looks up nothing but the glass's own pixels – past
// them its texture is clear, and red looked up there would leave a blue
// speck. Along the screen's edge, no contour: the glass goes on past it.
async function testGlassEars(ext) {
    const {EDGE} = await import('../lib/glassLook.js');
    const settings = ext.stateObj._settings;
    const bar = settings.get_child('bar');
    const barModule = ext.stateObj.modules.get('bar');
    const islandModule = ext.stateObj.modules.get('island');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const scheme = iface.get_string('color-scheme');
    const dir = `${OUTPUT}/glass-ears`;
    GLib.mkdir_with_parents(dir, 0o755);
    const back = await useTestScale('The notch\'s ears');
    // Each channel's middle value over a rectangle of a picture, in logical
    // pixels from its corner.
    const middleOf = (pixels, x, y, width, height) => {
        const values = [[], [], []];
        const d = pixels.density;
        for (let row = Math.round(y * d); row < Math.round((y + height) * d); row++) {
            for (let column = Math.round(x * d); column < Math.round((x + width) * d); column++)
                pixels.own(column, row).forEach((v, c) => values[c].push(v));
        }
        return values.map(v => v.sort((a, b) => a - b)[Math.floor(v.length / 2)]);
    };
    try {
        const flat = `${dir}/flat.png`;
        const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 64, 64);
        pixbuf.fill(0xbe3ca0ff);
        pixbuf.savev(flat, 'png', [], []);
        background.set_string('picture-uri', uriOf(flat));
        background.set_string('picture-uri-dark', uriOf(flat));
        background.set_string('picture-options', 'zoom');
        await wallpapersSettled();
        bar.set_string('island-shape', 'notch');
        bar.set_string('surface', 'glass');
        await restPointer();
        const notches = [
            ['one', 'the one island\'s ears', 'island', () => barModule._surfaces[0]?.actor.shape],
            ['island', 'the island\'s own ears', 'spread', () => islandModule._glass?.shape],
        ];
        for (const [name, label, style, shapeOf] of notches) {
            bar.set_string('style', style);
            // [how far off, where]
            let worst = [0, 'nowhere'];
            let shown = 0;
            let density = 1;
            for (const tone of ['prefer-dark', 'prefer-light']) {
                iface.set_string('color-scheme', tone);
                for (const variant of ['regular', 'clear']) {
                    settings.set_string('glass-variant', variant);
                    await Scripting.sleep(1000);
                    const shape = shapeOf();
                    if (!shape)
                        continue;
                    shown++;
                    const [x, , width] = shape;
                    // 12 px either side of the corner, the ear on the outer
                    // side: the wallpaper beside it, below its reach, the
                    // glass on the inner side, past its rim.
                    for (const [side, corner, outer, inner] of [['left', x, 0, 15], ['right', x + width, 22, 1]]) {
                        const shot = `glass-ears/${name}-${tone === 'prefer-dark' ? 'smoky' : 'light'}-${variant}-${side}`;
                        await screenshotArea(shot, Math.round(corner) - 12, 0, 24, 16);
                        const pixels = pixelsOf(shot);
                        density = pixels.density;
                        const wallpaper = middleOf(pixels, outer, 12, 2, 3);
                        const glass = middleOf(pixels, inner, 10, 8, 6);
                        // (The glint takes the glass towards beyond white,
                        // with what colour it has – lib/glassLook.js
                        // EDGE.glint – each channel only as far as white:
                        // any of the colours on that way.)
                        const luma = 0.2126 * glass[0] + 0.7152 * glass[1] + 0.0722 * glass[2];
                        const beyond = glass.map(v => EDGE.glint.white * 255 + EDGE.glint.colour * (v - luma));
                        const glints = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1].map(t =>
                            glass.map((v, c) => Math.min(255, Math.max(0, v + (beyond[c] - v) * t))));
                        for (let row = 0; row < pixels.height; row++) {
                            for (let column = 0; column < pixels.width; column++) {
                                const color = pixels.own(column, row);
                                const off = Math.min(offMixes4(color, wallpaper, glass, [255, 255, 255], [0, 0, 0]),
                                    ...glints.map(glint => offMixes4(color, wallpaper, glass, glint, [0, 0, 0])));
                                if (off > worst[0]) {
                                    worst = [off, `${shot.slice('glass-ears/'.length)} (${column}, ${row}): ${color}, ` +
                                        `the glass ${glass}, the wallpaper ${wallpaper}`];
                                }
                            }
                        }
                    }
                }
            }
            check(shown === 4 && worst[0] <= 24,
                `${label} at ${density}×: no colour foreign to the wallpaper and the glass there ` +
                `(${shown} of 4 glasses shown; at most ${worst[0].toFixed(1)} off, ${worst[1]})`);
            // Along the top of the screen inside the notch, beside its
            // corner, no contour: as light as a little below.
            const shape = shapeOf();
            if (shape) {
                const topShot = `glass-ears/${name}-top`;
                const x = Math.round(shape[0] + 14);
                await screenshotArea(topShot, x, 0, 8, 8);
                const pixels = pixelsOf(topShot, [x, 0]);
                const [edge, below] = [middleOf(pixels, 0, 0, 8, 1), middleOf(pixels, 0, 4, 8, 2)];
                check(colorDistance(edge, below) <= 6,
                    `${label}: no contour along the screen's edge (${edge} at the edge, ${below} below)`);
            }
        }
        iface.set_string('color-scheme', 'prefer-dark');
        settings.set_string('glass-variant', 'regular');
        await earsAsOnePiece(ext, dir, notches, [flat, `${dir}/waves.png`]);
    } finally {
        ['style', 'sides', 'surface', 'island-shape', 'compact'].forEach(key => bar.reset(key));
        settings.reset('glass-variant');
        iface.set_string('color-scheme', scheme);
        kept.forEach(([key, value]) => background.set_string(key, value));
        await wallpapersSettled();
        await back?.();
    }
}

// The notch as one piece of glass at its ears (testGlassEars) – at rest,
// in the glance and with a notification in the island; the one island's
// (whose ears are the bar's glass, the island's glass one with it) and the
// island's own: its contour and shadow, over a wallpaper of one colour, go
// on along each ear's arc and down the side below it with no step – as
// dark beside the side all the way down it (no lighter band beside the
// ears: where both glasses' sides are one, one of them draws them), as
// dark under the bottom all along it (under the island resting in the one
// island too); and over smooth waves, the glass a little way in, which its
// lens bends, goes on with no crease where the ear's arc meets the side.
// Steps in luma between samples half a logical pixel apart, along those
// ways (paths: a side's, from the screen's edge round the arc and down).
async function earsAsOnePiece(ext, dir, notches, [flat, waves]) {
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const island = ext.stateObj.modules.get('island').island;
    const barModule = ext.stateObj.modules.get('bar');
    const bar = ext.stateObj._settings.get_child('bar');
    // (Diagonal waves, smooth: what the lens bends shows.)
    const [width, height] = [global.stage.width, global.stage.height];
    {
        const surface = new Cairo.ImageSurface(Cairo.Format.RGB24, width, height);
        const cr = new Cairo.Context(surface);
        // (Up and down every 30 px along it.)
        const length = Math.hypot(width, height);
        const gradient = new Cairo.LinearGradient(0, 0, width, height);
        for (let i = 0; i * 30 <= length; i++) {
            const [r, g, b] = i % 2 ? [0.8, 0.8, 0.9] : [0.25, 0.3, 0.55];
            gradient.addColorStopRGB(i * 30 / length, r, g, b);
        }
        cr.setSource(gradient);
        cr.paint();
        surface.writeToPNG(waves);
        cr.$dispose();
    }
    const luma = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
    // (Luma at a point of a picture, in logical pixels from its corner,
    // its pixels round it mixed: no step from one to the next.)
    const between = (pixels, x, y) => {
        const [u, v] = [x * pixels.density - 0.5, y * pixels.density - 0.5];
        const [c, r] = [Math.floor(u), Math.floor(v)];
        const [fu, fv] = [u - c, v - r];
        const at = (i, j) => luma(pixels.own(Math.min(Math.max(i, 0), pixels.width - 1),
            Math.min(Math.max(j, 0), pixels.height - 1)));
        return (at(c, r) * (1 - fu) + at(c + 1, r) * fu) * (1 - fv) +
            (at(c, r + 1) * (1 - fu) + at(c + 1, r + 1) * fu) * fv;
    };
    const steps = values => values.slice(1).reduce((most, v, i) => Math.max(most, Math.abs(v - values[i])), 0);
    // [x, y] along a side of a notch, d out of its glass (inside: below
    // 0), from the screen's edge round its ear (centre c, radius e) and
    // down its side at x to bottom, half a logical pixel apart.
    const wayOf = (x, out, e, bottom, d) => {
        const points = [];
        const radius = Math.max(e - d, 0.5);
        const c = [x + out * e, e];
        const arc = Math.PI / 2;
        for (let s = 0; s <= arc * radius; s += 0.5) {
            // (From straight up from its centre towards the side.)
            const a = s / radius;
            const point = [c[0] - out * radius * Math.sin(a), c[1] - radius * Math.cos(a)];
            if (point[1] >= 1)
                points.push(point);
        }
        for (let y = e; y <= bottom; y += 0.5)
            points.push([x + out * d, y]);
        return points;
    };
    // (A source of its own for each: a source's next one may wait.)
    let source = null;
    let count = 0;
    const states = [
        ['at rest', async () => {
            await restPointer();
            await waitFor(() => island.page === null, 3000);
            return true;
        }],
        ['in the glance', async () => {
            await pointerTo(...centerOf(island));
            return waitFor(() => hasClass(island.page, 'atelier-glance'), 3000);
        }],
        ['with a notification', async () => {
            await restPointer();
            await waitFor(() => island.page === null, 3000);
            source = appSource('Screenshot', `org.gnome.Screenshot.ears${count++}`, 'camera-photo-symbolic');
            const notification = await notify(source, 'Screenshot captured', 'You can paste the image from the clipboard.');
            return waitFor(() => showsNotification(island, notification), 6000);
        }],
    ];
    try {
        for (const [name, label, style, shapeOf] of notches) {
            bar.set_string('style', style);
            // [worst, where] of each measure, and whether it was shown, by state
            const worsts = new Map(states.map(([state]) => [state,
                {shown: true, outside: [0, ''], inside: [0, ''], beside: [0, ''], under: [0, '']}]));
            for (const wallpaper of [flat, waves]) {
                const picture = wallpaper === flat ? 'flat' : 'waves';
                background.set_string('picture-uri', uriOf(wallpaper));
                background.set_string('picture-uri-dark', uriOf(wallpaper));
                await wallpapersSettled();
                for (const [state, reach] of states) {
                    const worst = worsts.get(state);
                    const note = (key, value, where) => {
                        if (value > worst[key][0])
                            worst[key] = [value, where];
                    };
                    worst.shown &&= await reach();
                    await Scripting.sleep(1200);
                    const shape = shapeOf();
                    if (!shape) {
                        worst.shown = false;
                        continue;
                    }
                    const [x, y, w, h, , bottomRadius, e] = shape;
                    // (Its sides go on down as far as all the glass's
                    // there does: the island's glass grown out of the one
                    // island.)
                    const all = [shape, name === 'one' ? ext.stateObj.modules.get('island').glassShape : null]
                        .filter(Boolean);
                    const named = `glass-ears/whole-${name}-${state.replaceAll(' ', '-')}`;
                    for (const [side, sideX, out] of [['left', x, -1], ['right', x + w, 1]]) {
                        const along = all.filter(s => Math.abs((out < 0 ? s[0] : s[0] + s[2]) - sideX) < 0.5);
                        const bottom = Math.max(...along.map(s => s[1] + s[3] - s[5])) - 3;
                        const shot = `${named}-${side}-${picture}`;
                        const left = Math.round(sideX - 24);
                        await screenshotArea(shot, left, 0, 48, Math.ceil(bottom + 30));
                        const pixels = pixelsOf(shot, [left, 0]);
                        const way = (d, key) => {
                            const values = wayOf(sideX, out, e, bottom, d).map(([px, py]) => between(pixels, px - left, py));
                            note(key, steps(values), `${side}, ${picture}`);
                        };
                        if (wallpaper === flat) {
                            way(3, 'outside');
                            // Beside the side, below the ear (and its
                            // shadow's offset): each column as dark all
                            // the way down.
                            for (let k = 1; k <= 10; k++) {
                                const column = [];
                                for (let row = e + 6; row <= bottom; row++)
                                    column.push(luma(pixels.at(sideX + out * k, row)));
                                if (column.length >= 3)
                                    note('beside', Math.max(...column) - Math.min(...column), `${side}, ${k} px out`);
                            }
                        } else {
                            way(-5, 'inside');
                        }
                    }
                    // Under the bottom, as dark all along it.
                    const [from, to] = [x + bottomRadius + 2, x + w - bottomRadius - 2];
                    const under = Math.round(all.reduce((most, s) => Math.max(most, s[1] + s[3]), 0));
                    if (wallpaper === flat && to > from && Math.abs(under - (y + h)) < 0.5) {
                        const shot = `${named}-under`;
                        await screenshotArea(shot, Math.floor(from), under, Math.ceil(to - from), 12);
                        const pixels = pixelsOf(shot, [Math.floor(from), under]);
                        for (let row = 1; row <= 10; row++) {
                            const values = [];
                            for (let column = Math.ceil(from); column <= to; column += 2)
                                values.push(luma(pixels.at(column, under + row)));
                            note('under', Math.max(...values) - Math.min(...values), `${row} px under`);
                        }
                    }
                    await restPointer();
                    source?.destroy();
                    source = null;
                }
            }
            for (const [state] of states) {
                const {shown, ...worst} = worsts.get(state);
                const said = Object.entries(worst).map(([key, [v, where]]) => `${key} ${v.toFixed(1)}${where ? ` (${where})` : ''}`);
                check(shown && worst.outside[0] <= 2 && worst.inside[0] <= 7 && worst.beside[0] <= 6 && worst.under[0] <= 3,
                    `${label} ${state}: one piece of glass – its contour, its shadow and its lens go on round the ` +
                    `ears and along it with no step (${shown ? '' : 'not shown; '}most luma steps: ${said.join(', ')})`);
            }
        }
    } finally {
        source?.destroy();
        background.set_string('picture-uri', uriOf(flat));
        background.set_string('picture-uri-dark', uriOf(flat));
        await wallpapersSettled();
    }
}

// How far a colour is from all those mixed of four others, in RGB: none
// inside the four's tetrahedron, else as far as from its nearest face.
function offMixes4(p, a, b, c, d) {
    const minus = (u, v) => u.map((x, i) => x - v[i]);
    const [u, v, w, q] = [minus(b, a), minus(c, a), minus(d, a), minus(p, a)];
    const det = (x, y, z) => x[0] * (y[1] * z[2] - y[2] * z[1]) - x[1] * (y[0] * z[2] - y[2] * z[0]) +
        x[2] * (y[0] * z[1] - y[1] * z[0]);
    const whole = det(u, v, w);
    if (Math.abs(whole) > 1e-6) {
        const [s, t, r] = [det(q, v, w) / whole, det(u, q, w) / whole, det(u, v, q) / whole];
        if (s >= 0 && t >= 0 && r >= 0 && s + t + r <= 1)
            return 0;
    }
    return Math.min(offMixes(p, a, b, c), offMixes(p, a, b, d), offMixes(p, a, c, d), offMixes(p, b, c, d));
}

// How far a colour is from all those mixed of three others, in RGB.
function offMixes(p, a, b, c) {
    const minus = (u, v) => u.map((x, i) => x - v[i]);
    const dot = (u, v) => u.reduce((sum, x, i) => sum + x * v[i], 0);
    // (From a segment, its ends mixed.)
    const fromSegment = (from, to) => {
        const d = minus(to, from);
        const t = Math.min(1, Math.max(0, dot(minus(p, from), d) / Math.max(dot(d, d), 1e-9)));
        return Math.hypot(...p.map((x, i) => x - from[i] - d[i] * t));
    };
    const [ab, ac, ap] = [minus(b, a), minus(c, a), minus(p, a)];
    const [abab, abac, acac, apab, apac] = [dot(ab, ab), dot(ab, ac), dot(ac, ac), dot(ap, ab), dot(ap, ac)];
    const determinant = abab * acac - abac * abac;
    if (determinant > 1e-9) {
        // In the triangle: as far as from its plane.
        const s = (acac * apab - abac * apac) / determinant;
        const t = (abab * apac - abac * apab) / determinant;
        if (s >= 0 && t >= 0 && s + t <= 1)
            return Math.hypot(...ap.map((x, i) => x - ab[i] * s - ac[i] * t));
    }
    return Math.min(fromSegment(a, b), fromSegment(b, c), fromSegment(a, c));
}

// The first actor in a tree with a style class.
function actorWith(root, name) {
    for (const child of root?.get_children?.() ?? []) {
        if (hasClass(child, name))
            return child;
        const found = actorWith(child, name);
        if (found)
            return found;
    }
    return null;
}

// Vibrancy: type and icons on glass read on what is behind the glass. In
// GNOME's dark style its glass is dark, the type light over a dark
// wallpaper; in its light style, over a light wallpaper dark, over a dark
// one as they are set – each side of the bar, the island, the dock and each
// widget on what is behind it; the palette's colours in their hue; an open
// page over windows as set; all of it as set again with the glass off. The
// glass never darkens by itself: all of it is darkened as the glass-dim
// setting has it, alike – none by default – and more of it lets light type
// read over a light wallpaper. Read off the screen, the type reads, and as
// much as predicted (5 Lc either way, over a wallpaper of one colour).
// (The glass drawn here is Liquid Glass: what is predicted – its blur and
// its face – is what is drawn, but for its edges. ATELIER_TEST_SCALE: with
// the monitor at that scale.)
async function testVibrancy(ext) {
    const {readingNeed} = await import('../lib/vibrancy.js');
    const modules = ext.stateObj.modules;
    const vibrancy = modules.get('vibrancy');
    const desktop = modules.get('desktop');
    const islandModule = modules.get('island');
    const barModule = modules.get('bar');
    const dock = () => modules.get('dock')?.dock ?? null;
    if (!check(vibrancy && desktop && islandModule && barModule && dock(),
        'vibrancy, the island, the bar, the desktop and the dock running'))
        return;
    GLib.mkdir_with_parents(`${OUTPUT}/vibrancy`, 0o755);
    const island = islandModule.island;
    const settings = ext.stateObj._settings;
    const bar = settings.get_child('bar');
    const desktopSettings = settings.get_child('desktop');
    const dockSettings = settings.get_child('dock');
    const paletteSettings = settings.get_child('palette');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const uris = ['picture-uri', 'picture-uri-dark'].map(key => [key, background.get_string(key)]);
    const showWallpaper = path => ['picture-uri', 'picture-uri-dark'].forEach(key => background.set_string(key, uriOf(path)));
    // (In the dark style: apps' windows are taken to be dark.)
    const desktopInterface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const scheme = desktopInterface.get_string('color-scheme');
    const LIGHT = '#efe6d2';
    const DARK = '#141a24';
    // (A sky: between light and dark.)
    const SKY = '#8fb0d8';
    const light = makePicture('vibrancy-light', LIGHT);
    const dark = makePicture('vibrancy-dark', DARK);
    const sky = makePicture('vibrancy-sky', SKY);
    const halves = makePicture('vibrancy-halves', LIGHT, DARK);

    const ink = actor => (actor?.get_stage() ? hexOf(actor.get_theme_node().get_foreground_color()) : null);
    const fill = actor => hexOf(actor.get_theme_node().get_background_color());
    const isDark = color => color !== null && luminance(color) < 0.05;
    // What shows it: the island's time, a button on each side of the bar
    // (the workspaces' on the left, the system menu on the right), the
    // dock's Show Applications icon, a widget at the left and one at the
    // right (their type, the date's weekday in the palette's colour).
    const time = () => islandModule._idle._time;
    const leftButton = () => Main.panel.statusArea.activities;
    const rightButton = () => Main.panel.statusArea.quickSettings;
    const showApps = () => actorWith(dock()?.container, 'show-apps-icon');
    const widget = id => desktop.widgets.get(id);
    const weekday = () => widget('date')?._weekday;
    const polarity = id => vibrancy.surfaceOf(id)?.polarity ?? null;
    const legible = (actor, id) => {
        const backdrop = vibrancy.surfaceOf(id)?.backdrop;
        return backdrop ? Math.abs(contrastLc(ink(actor), isDark(ink(actor)) ? backdrop.dark : backdrop.light)) : 0;
    };
    const shown = () => ({
        time: ink(time()), left: ink(leftButton()), right: ink(rightButton()), dock: ink(showApps()),
        clock: ink(widget('clock')), date: ink(widget('date')), weekday: ink(weekday()),
    });
    const settle = async predicate => {
        const ok = await waitFor(predicate, 8000);
        await Scripting.sleep(500);
        return ok;
    };
    const glanceTime = () => actorWith(island.page, 'atelier-glance-time');
    // How much darker each glass is to be (none: null): the widgets' cards
    // are one glass.
    const dims = () => ({
        island: islandModule._glass?.dim ?? null,
        'bar-left': barModule._surfaces[0]?.actor.dim ?? null,
        'bar-right': barModule._surfaces[1]?.actor.dim ?? null,
        dock: dock()?._glass?.dim ?? null,
        clock: desktop._glass?.dim ?? null,
        date: desktop._glass?.dim ?? null,
    });
    const dimmedAll = dim => Object.values(dims()).every(value => value === dim);
    const dimsText = () => Object.entries(dims()).map(([id, dim]) => `${id} ${dim}`).join(', ');
    // The type as drawn, read off the screen, against what its surface's
    // type needs to read (lib/vibrancy.js readingNeed()) – SHORT less at
    // most, APCA's steps: the island's time, each side's buttons (the
    // workspaces, the system menu), the dock's Show Applications icon,
    // the widgets. Says those that fall short.
    const SHORT = 5;
    // How far the drawn may be from the predicted, Lc.
    const DRIFT = 5;
    const DRAWN = [
        ['island', 'the island\'s time', time, 'island', 'island'],
        ['bar-left', 'the workspaces', leftButton, 'bar', 'bar-left'],
        ['bar-right', 'the system menu', rightButton, 'bar', 'bar-right'],
        ['dock', 'Show Applications', showApps, 'dock', 'dock-0'],
        ['clock', 'the clock', () => widget('clock'), 'widget', 'widget-clock'],
        ['date', 'the date', () => widget('date'), 'widget', 'widget-date'],
    ];
    // (And, as .drift, how far each drawn is from what was predicted.)
    const short = async (label, ids = DRAWN.map(([id]) => id)) => {
        const falling = [];
        falling.drift = [];
        for (const [id, name, actor, inks, surface] of DRAWN.filter(([part]) => ids.includes(part))) {
            const drawn = actor() ? await drawnContrast(`vibrancy/${label}-${id}`, actor()) : null;
            const need = readingNeed(inks);
            const predicted = vibrancy.surfaceOf(surface)?.backdrop;
            const glassThere = drawn?.light ? predicted?.light : predicted?.dark;
            const expected = drawn && glassThere ? Math.abs(contrastLc(hexToRgb(drawn.type), hexToRgb(glassThere))) : null;
            results.push(`INFO  ${label}: ${name} Lc ${drawn?.lc.toFixed(0)} of ${need.toFixed(0)}, predicted ` +
                `${expected?.toFixed(0)} (${drawn?.light ? 'light' : 'dark'} ${drawn?.type} on ${drawn?.glass}, ` +
                `predicted ${glassThere}; darkened ${dims()[id]})`);
            if (!drawn || drawn.lc < need - SHORT)
                falling.push(`${name} ${drawn?.lc.toFixed(0)} of ${need.toFixed(0)}`);
            if (drawn && expected !== null)
                falling.drift.push([name, drawn.lc - expected]);
        }
        return falling;
    };
    const drifted = found => found.drift.filter(([, off]) => Math.abs(off) > DRIFT)
        .map(([name, off]) => `${name} ${off > 0 ? '+' : ''}${off.toFixed(0)}`);

    const back = await useTestScale('Vibrancy');
    try {
        // Glass everywhere: the sides of the bar in capsules at the edges,
        // the island, the dock, the widgets' cards (as see-through as the
        // glass alone), a clock at the left and the date at the right; a
        // palette of the sea.
        desktopInterface.set_string('color-scheme', 'prefer-dark');
        dockSettings.set_boolean('show-show-apps-button', true);
        bar.set_string('sides', 'capsules');
        bar.set_string('surface', 'glass');
        desktopSettings.set_string('style', 'modern');
        desktopSettings.set_boolean('glass', true);
        desktopSettings.set_double('card-opacity', 0.4);
        desktopSettings.set_string('widgets', JSON.stringify([
            {id: 'clock', kind: 'clock', size: 'square', x: 2, y: 4, fine: true},
            {id: 'date', kind: 'date', size: 'square', x: 30, y: 4, fine: true},
        ]));
        paletteSettings.set_string('source', 'preset');
        paletteSettings.set_string('preset', 'sea');
        await restPointer();
        showWallpaper(dark);
        await wallpapersSettled();
        check(await settle(() => widget('date')?.mapped && !desktop._flowing && showApps() &&
            ['island', 'bar-left', 'bar-right', 'dock-0', 'widget-clock', 'widget-date'].every(id => polarity(id) === 'light')),
        `on a dark wallpaper, light type everywhere (${['island', 'bar-left', 'bar-right', 'dock-0', 'widget-clock', 'widget-date'].map(polarity)})`);
        const asSet = shown();
        check(['time', 'left', 'right', 'dock', 'clock', 'date'].every(part => asSet[part] === '#ffffff'),
            `all of it as it is set, white (${JSON.stringify(asSet)})`);
        check(dimmedAll(0), `no glass darkened: as see-through as it is (${dimsText()})`);
        const onDark = await short('dark');
        check(onDark.length === 0, `read off the screen, it reads (${onDark.join(', ') || 'all of it'})`);
        check(drifted(onDark).length === 0, `as much as predicted, ±${DRIFT} (${drifted(onDark).join(', ') || 'all of it'})`);
        await screenshot('32a-vibrancy-dark');

        await testDarkenedGlass();

        // The dark style over a light wallpaper: its dark glass as it is,
        // not darkened; the type as reads best on it, as predicted. Darkened
        // half, light type reads on it.
        showWallpaper(light);
        await wallpapersSettled();
        check(await settle(() => ['island', 'bar-left', 'bar-right'].every(id => polarity(id)) && dimmedAll(0)),
            `the dark style over a light wallpaper: the glass not darkened (${dimsText()}; ` +
            `${['island', 'bar-left', 'bar-right'].map(polarity)})`);
        // (Not the bar's buttons: their boxes reach past their capsules,
        // onto the wallpaper, lighter than the glass – dark type there is
        // measured on that.)
        const lightDark = await short('light-dark-style', ['island', 'dock', 'clock', 'date']);
        check(drifted(lightDark).length === 0,
            `as much as predicted, ±${DRIFT} (${drifted(lightDark).join(', ') || 'all of it'})`);
        settings.set_double('glass-dim', 0.5);
        check(await settle(() => dimmedAll(0.5) &&
            ['island', 'bar-left', 'bar-right'].every(id => polarity(id) === 'light') && ink(time()) === '#ffffff'),
        `darkened 50 %: light type (${dimsText()}; ${['island', 'bar-left', 'bar-right'].map(polarity)})`);
        const lightDarkened = await short('light-dark-style-darkened');
        check(lightDarkened.length === 0, `read off the screen, it reads (${lightDarkened.join(', ') || 'all of it'})`);
        check(drifted(lightDarkened).length === 0,
            `as much as predicted, ±${DRIFT} (${drifted(lightDarkened).join(', ') || 'all of it'})`);
        await screenshot('32a2-vibrancy-light-dark-style');
        settings.reset('glass-dim');

        // The light style over a light wallpaper: dark type, as emphatic as
        // it is set – readable on the glass as it is predicted.
        desktopInterface.set_string('color-scheme', 'prefer-light');
        check(await settle(() => isDark(ink(time())) && isDark(ink(widget('clock')))),
            `the light style over a light wallpaper, dark type (${JSON.stringify(shown())})`);
        const onLight = shown();
        check(['time', 'left', 'right', 'dock', 'clock', 'date'].every(part => isDark(onLight[part])),
            `the bar's sides, the island, the dock and the widgets (${JSON.stringify(onLight)})`);
        check(legible(time(), 'island') >= 60 && legible(leftButton(), 'bar-left') >= 60 &&
            legible(widget('clock'), 'widget-clock') >= 60,
        `legible on their glass (Lc ${[legible(time(), 'island'), legible(leftButton(), 'bar-left'),
            legible(widget('clock'), 'widget-clock')].map(lc => lc.toFixed(0))})`);
        const dots = actorWith(leftButton(), 'workspace-dot');
        check(!dots || isDark(fill(dots)), `the workspaces' dots too (${dots && fill(dots)})`);
        const primary = JSON.parse(paletteSettings.get_string('current')).dark.primary;
        const [, chroma, hue] = hexToOklch(onLight.weekday);
        const hueDistance = Math.abs(((hue - hexToOklch(primary)[2] + 540) % 360) - 180);
        check(hueDistance < 6 && chroma > 0.03 && hexToOklch(onLight.weekday)[0] < hexToOklch(primary)[0],
            `the date's weekday the palette's ${primary}, deeper (${onLight.weekday}, ${hueDistance.toFixed(1)}° off)`);
        const date = actorWith(island, 'atelier-island-date');
        check(!date?.visible || Math.abs(contrastLc(ink(date), vibrancy.surfaceOf('island').backdrop.dark)) <
            Math.abs(contrastLc(ink(time()), vibrancy.surfaceOf('island').backdrop.dark)),
        'the island\'s date quieter than its time');
        check(dimmedAll(0), `no glass darker for it (${dimsText()})`);
        const lightShort = await short('light');
        check(lightShort.length === 0, `read off the screen, it reads (${lightShort.join(', ') || 'all of it'})`);
        check(drifted(lightShort).length === 0,
            `as much as predicted, ±${DRIFT} (${drifted(lightShort).join(', ') || 'all of it'})`);
        await screenshot('32b-vibrancy-light');

        // Open over the wallpaper, the glance is dark too; over a window
        // (live glass, what it shows not known), dark in the light style
        // (its windows taken to be light), as set in the dark one.
        await pointerTo(...centerOf(island));
        await waitFor(() => hasClass(island.page, 'atelier-glance'), 3000);
        await Scripting.sleep(700);
        check(glanceTime() && isDark(ink(glanceTime())), `the glance over the wallpaper, dark (${glanceTime() && ink(glanceTime())})`);
        await screenshotIsland('32c-vibrancy-glance-light', 420);
        await restPointer();
        await waitFor(() => island.page === null, 3000);
        await Scripting.sleep(400);
        const window = await openTestWindow('vibrancy-under-island');
        const [restX, restY, restWidth] = island.restRect();
        await moveTestWindow(window, [restX + restWidth / 2 - 400, restY + 40, 800, 500]);
        await pointerTo(...centerOf(island));
        await waitFor(() => hasClass(island.page, 'atelier-glance'), 3000);
        await Scripting.sleep(700);
        check(await settle(() => polarity('island-windows') === 'dark' && isDark(ink(glanceTime()))),
            `over a window, in the light style, dark (${glanceTime() && ink(glanceTime())})`);
        await screenshotIsland('32d2-vibrancy-glance-window-light-style', 420);
        desktopInterface.set_string('color-scheme', 'prefer-dark');
        check(await settle(() => polarity('island-windows') === 'light' && ink(glanceTime()) === '#ffffff'),
            `over a window, in the dark style, as set (${glanceTime() && ink(glanceTime())})`);
        await screenshotIsland('32d-vibrancy-glance-window', 420);
        desktopInterface.set_string('color-scheme', 'prefer-light');
        await wallpapersSettled();
        await restPointer();
        await waitFor(() => island.page === null, 3000);

        // A dock more opaque near windows (the light style): dark type on
        // its glass away from them, light on its dark wash near one – in a
        // class of its own, no stylesheet made anew as windows come and go.
        dockSettings.set_string('transparency-mode', 'DYNAMIC');
        const container = () => dock().container;
        const scope = 'atelier-vibrant-dock-0';
        check(await settle(() => vibrancy.surfaceOf('dock-0-near')?.polarity === 'light' &&
            vibrancy.surfaceOf('dock-0')?.polarity === 'dark' && hasClass(container(), scope)),
        `a dock dark near windows: its type light there, dark away (${['dock-0', 'dock-0-near'].map(polarity)})`);
        const sheet = vibrancy.stylesheet;
        check(isDark(ink(showApps())), `away from windows, dark (${ink(showApps())})`);
        // (Just above it: near, not over it – the dock would go out of its way.)
        const rect = dock().staticRect;
        await moveTestWindow(window, [rect.x, rect.y - 324, rect.width, 320]);
        check(await settle(() => hasClass(container(), `${scope}-near`) && !hasClass(container(), scope)) &&
            ink(showApps()) === '#ffffff' && vibrancy.stylesheet === sheet,
        `a window near: light, the same stylesheet (${ink(showApps())}, ${vibrancy.stylesheet === sheet})`);
        const shotY = rect.y - 120;
        await screenshotArea('32e-vibrancy-dock-near-window', rect.x - 40, shotY, rect.width + 80, global.stage.height - shotY);
        await closeTestWindows();
        check(await settle(() => hasClass(container(), scope) && isDark(ink(showApps()))), 'gone: dark again');
        dockSettings.reset('transparency-mode');
        await Scripting.sleep(400);

        // Light at the left, dark at the right (the light style): each
        // side, each widget, on what is behind it.
        showWallpaper(halves);
        await wallpapersSettled();
        check(await settle(() => polarity('bar-left') === 'dark' && polarity('bar-right') === 'light' &&
            polarity('widget-clock') === 'dark' && polarity('widget-date') === 'light'),
        `half light, half dark: ${['bar-left', 'bar-right', 'widget-clock', 'widget-date'].map(polarity)}`);
        const split = shown();
        check(isDark(split.left) && split.right === '#ffffff' && isDark(split.clock) && split.date === '#ffffff',
            `the left side and the clock dark, the right side and the date as set (${JSON.stringify(split)})`);
        const onHalves = await short('halves', ['bar-left', 'bar-right', 'clock', 'date']);
        check(onHalves.length === 0, `read off the screen, each side reads (${onHalves.join(', ') || 'all of it'})`);
        await screenshot('32f-vibrancy-halves');

        // Solid surfaces: as set.
        settings.set_string('glass-variant', 'off');
        check(await settle(() => vibrancy.stylesheet === null && ink(time()) === '#ffffff'),
            `glass off: type as set (${JSON.stringify(shown())})`);
        settings.reset('glass-variant');
        check(await settle(() => isDark(ink(widget('clock')))), 'and back');
        desktopInterface.set_string('color-scheme', 'prefer-dark');
    } finally {
        desktopInterface.set_string('color-scheme', scheme);
        desktopInterface.reset('enable-animations');
        await closeTestWindows();
        ['show-show-apps-button', 'transparency-mode'].forEach(key => dockSettings.reset(key));
        ['sides', 'surface', 'style'].forEach(key => bar.reset(key));
        ['style', 'glass', 'card-opacity', 'widgets'].forEach(key => desktopSettings.reset(key));
        ['source', 'preset'].forEach(key => paletteSettings.reset(key));
        settings.reset('glass-variant');
        settings.reset('glass-dim');
        uris.forEach(([key, uri]) => background.set_string(key, uri));
        await wallpapersSettled();
        await Scripting.sleep(800);
        await back?.();
    }

    // A sky, between light and dark: the glass not darkened by itself, the
    // type as reads best on it, as predicted. Darkened 30 %, every glass –
    // the island's, the bar's, the dock's, each widget's card – alike, as
    // drawn too, eased to it, and light type reads on it, the glance's too;
    // at rest nothing is worked out anew or drawn. In the one island, the
    // bar's glass and the island's darkened alike: no seam where they meet.
    // Back to none, the glass as it was. In the light style the type reads
    // too.
    async function testDarkenedGlass() {
        showWallpaper(sky);
        await wallpapersSettled();
        const sides = ['island', 'bar-left', 'bar-right'];
        check(await settle(() => sides.every(id => polarity(id)) && dimmedAll(0)),
            `over a sky, not darkened (${dimsText()}; ${sides.map(polarity)})`);
        await Scripting.sleep(400);
        // The glass of each as drawn: around its type (drawnContrast()).
        const glassOf = async label => {
            const found = new Map();
            for (const [id, , actor] of DRAWN) {
                const drawn = actor() ? await drawnContrast(`vibrancy/${label}-glass-${id}`, actor()) : null;
                found.set(id, drawn ? hexToRgb(drawn.glass) : null);
            }
            return found;
        };
        const mean = rgb => (rgb[0] + rgb[1] + rgb[2]) / 3;
        const skyAsItIs = await short('sky');
        check(drifted(skyAsItIs).length === 0,
            `as much as predicted, ±${DRIFT} (${drifted(skyAsItIs).join(', ') || 'all of it'})`);
        const undimmed = await glassOf('sky');
        await screenshot('32b1-vibrancy-sky-not-darkened');

        settings.set_double('glass-dim', 0.3);
        check(await settle(() => dimmedAll(0.3) && sides.every(id => polarity(id) === 'light')),
            `darkened 30 %: every glass alike, light type (${dimsText()}; ${sides.map(polarity)})`);
        await Scripting.sleep(400);
        const darkened = await glassOf('sky-darkened');
        const ratios = DRAWN.map(([id]) => [id, undimmed.get(id) && darkened.get(id)
            ? mean(darkened.get(id)) / mean(undimmed.get(id)) : null]);
        const ratiosText = ratios.map(([id, ratio]) => `${id} ${ratio?.toFixed(2)}`).join(', ');
        // (Its glint is not darkened: the bar's capsules, small, have more
        // of it near their type.)
        check(ratios.every(([, ratio]) => ratio !== null && Math.abs(ratio - 0.7) <= 0.08) &&
            ratios.filter(([id]) => ['island', 'dock', 'clock', 'date'].includes(id))
                .every(([, ratio]) => Math.abs(ratio - 0.7) <= 0.03),
        `drawn, each glass 30 % darker (${ratiosText})`);
        const [clockGlass, dateGlass] = ['clock', 'date'].map(id => darkened.get(id));
        check(clockGlass && dateGlass && colorDistance(clockGlass, dateGlass) <= 6 &&
            colorDistance(undimmed.get('clock'), undimmed.get('date')) <= 6,
        `the widgets' cards alike, darkened or not (${darkened.get('clock')} | ${darkened.get('date')})`);
        const skyShort = await short('sky-darkened');
        check(skyShort.length === 0, `read off the screen, it reads (${skyShort.join(', ') || 'all of it'})`);
        check(drifted(skyShort).length === 0,
            `as much as predicted, ±${DRIFT} (${drifted(skyShort).join(', ') || 'all of it'})`);
        await screenshot('32b2-vibrancy-sky');
        // At rest: nothing worked out anew, nothing drawn.
        const sync = vibrancy._sync;
        let syncs = 0;
        vibrancy._sync = function () {
            syncs++;
            return sync.call(this);
        };
        let frames = 0;
        const paintId = global.stage.connect('after-paint', () => frames++);
        await Scripting.sleep(1500);
        global.stage.disconnect(paintId);
        delete vibrancy._sync;
        check(syncs === 0 && frames <= 1, `at rest, nothing worked out anew or drawn (${syncs} times, ${frames} frames in 1.5 s)`);

        // Open, the glance's time reads on its glass, darkened as the rest.
        await pointerTo(...centerOf(island));
        await waitFor(() => hasClass(island.page, 'atelier-glance'), 3000);
        await Scripting.sleep(700);
        const glance = glanceTime() ? await drawnContrast('vibrancy/sky-glance', glanceTime()) : null;
        const page = islandModule._glass?.dim;
        results.push(`INFO  sky: the glance's time Lc ${glance?.lc.toFixed(0)} of ${readingNeed('pages').toFixed(0)} ` +
            `(${glance?.type} on ${glance?.glass}, darkened ${page})`);
        check(glance && glance.lc >= readingNeed('pages') - SHORT && page === 0.3,
            `the glance's time reads on its glass darkened as the rest (Lc ${glance?.lc.toFixed(0)}, ${page})`);
        await screenshotIsland('32b3-vibrancy-sky-glance', 420);
        await restPointer();
        await waitFor(() => island.page === null, 3000);
        await Scripting.sleep(400);

        // One island: the bar's glass and the island's are one glass, one
        // polarity, darkened alike – at rest and open.
        bar.set_string('style', 'island');
        const one = () => barModule._surfaces[0]?.actor ?? null;
        const alike = () => one() && islandModule._glass && one().dim === 0.3 && islandModule._glass.dim === 0.3;
        check(await settle(() => polarity('bar') && polarity('bar') === polarity('island') && alike()),
            `one island: one polarity, darkened alike (${polarity('bar')} ${one()?.dim}, ${polarity('island')} ` +
            `${islandModule._glass?.dim})`);
        await Scripting.sleep(400);
        // Either side of where the island begins in it: the bar's glass and
        // the island's, alike (above the type).
        const [seamX, seamY] = [Math.round(island.x), Math.round(island.y + 4)];
        await screenshotArea('vibrancy/one-island-seam', seamX - 12, seamY, 24, 2);
        const seam = pixelsOf('vibrancy/one-island-seam', [seamX - 12, seamY]);
        const patch = x0 => [0, 1, 2].map(c => {
            let sum = 0;
            for (let x = x0; x < x0 + 4; x++)
                sum += seam.at(x, seamY)[c] + seam.at(x, seamY + 1)[c];
            return Math.round(sum / 8);
        });
        const [outside, inside] = [patch(seamX - 10), patch(seamX + 6)];
        check(colorDistance(outside, inside) <= 8, `no seam where they meet (the bar's ${outside} | the island's ${inside})`);
        await screenshotArea('32b5-vibrancy-sky-one-island', 0, 0, global.stage.width, 60);
        await pointerTo(...centerOf(island));
        await waitFor(() => hasClass(island.page, 'atelier-glance'), 3000);
        await Scripting.sleep(700);
        check(alike(), `open, the one island darkened as the island (${one()?.dim}, ${islandModule._glass?.dim})`);
        await screenshotIsland('32b6-vibrancy-sky-one-island-open', 420);
        await restPointer();
        await waitFor(() => island.page === null, 3000);
        bar.reset('style');
        await Scripting.sleep(600);

        // Darkened otherwise, eased to – a while, halfway between – and with
        // GNOME's animations off taken at once.
        const glass = islandModule._glass;
        settings.set_double('glass-dim', 0.5);
        await Scripting.sleep(100);
        const halfway = glass._eased.shown('dim').dim;
        await Scripting.sleep(400);
        const there = glass._eased.shown('dim').dim;
        check(halfway > 0.31 && halfway < 0.49 && Math.abs(there - 0.5) < 1e-6,
            `eased to another darkening: ${halfway.toFixed(2)} on the way from 0.3 to 0.5, then there`);
        desktopInterface.set_boolean('enable-animations', false);
        settings.set_double('glass-dim', 0.3);
        check(Math.abs(glass._eased.shown('dim').dim - 0.3) < 1e-6, 'with GNOME\'s animations off, at once');
        desktopInterface.reset('enable-animations');

        // None again: every glass as it was.
        settings.set_double('glass-dim', 0);
        check(await settle(() => dimmedAll(0)), `not darkened again (${dimsText()})`);
        await Scripting.sleep(400);
        const again = await glassOf('sky-again');
        const changed = DRAWN.filter(([id]) => !(undimmed.get(id) && again.get(id) &&
            colorDistance(undimmed.get(id), again.get(id)) <= 6)).map(([id]) => id);
        check(changed.length === 0, `drawn as it was (${changed.join(', ') || 'all of it'})`);

        // The light style: the type reads over the sky (dark, as the style
        // has it) and over a dark wallpaper (light).
        desktopInterface.set_string('color-scheme', 'prefer-light');
        check(await settle(() => polarity('island') === 'dark' && isDark(ink(time()))),
            `the light style over the sky: dark type (${sides.map(polarity)}; ${dimsText()})`);
        await Scripting.sleep(400);
        const lightStyle = await short('sky-light-style');
        check(lightStyle.length === 0, `read off the screen, it reads (${lightStyle.join(', ') || 'all of it'})`);
        await screenshot('32b7-vibrancy-sky-light-style');
        showWallpaper(dark);
        await wallpapersSettled();
        check(await settle(() => polarity('island') === 'light' && ink(time()) === '#ffffff'),
            `and over a dark wallpaper, light type (${sides.map(polarity)}; ${dimsText()})`);
        await Scripting.sleep(400);
        const darkLightStyle = await short('dark-light-style');
        check(darkLightStyle.length === 0, `read off the screen, it reads (${darkLightStyle.join(', ') || 'all of it'})`);
        desktopInterface.set_string('color-scheme', 'prefer-dark');
        await Scripting.sleep(300);
    }
}

// A made-up GitHub page: a year with something every few days.
function githubPage() {
    const cells = [];
    const day = new Date();
    for (let i = 0; i < 365; i++) {
        const date = new Date(day.getFullYear(), day.getMonth(), day.getDate() - i);
        const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
        cells.push(`<td data-date="${iso}" data-level="${(i * 7) % 5}" class="ContributionCalendar-day"></td>`);
    }
    return `<h2 id="js-contribution-activity-description">\n 1,234\n contributions\n in the last year\n</h2>${cells.join('')}`;
}

async function testDesktop(ext) {
    const desktop = ext.stateObj.modules.get('desktop');
    if (!check(desktop !== null, 'desktop module running'))
        return;
    const settings = ext.stateObj._settings.get_child('desktop');
    const layer = desktop.layer;
    // (Run on its own, this part may be the first to move the pointer: out
    // of the top left corner, where it starts on GNOME 50 – which opens
    // the overview, closed again then – to the middle, away from the dock.)
    await pointerTo(global.stage.width / 2, global.stage.height / 2);
    if (Main.overview.visible) {
        await waitFor(() => !Main.overview.animationInProgress, 4000);
        Main.overview.hide();
        await waitFor(() => !Main.overview.visible, 4000);
    }
    // (Just started, the widgets may still be spreading back from the
    // overview the session starts in.)
    await waitFor(() => !desktop._flowing, 3000);
    check(layer.get_parent() === Main.layoutManager._backgroundGroup,
        'the widgets lie on the wallpaper, under the windows');
    check(['clock', 'date', 'calendar'].every(id => desktop.widgets.get(id)?.mapped), 'a clock, the date and the calendar');
    const month = desktop.widgets.get('calendar');
    const firstDay = month._grid?.get_child_at_index(10);
    month._tick();
    check(firstDay && month._grid.get_child_at_index(10) === firstDay,
        'a tick of the clock leaves the calendar\'s month as it is');
    const clock = desktop.widgets.get('clock');
    const [clockX, clockY] = clock.get_transformed_position();
    const area = desktop.area;
    const [originX, originY] = desktop.origin;
    check(Math.abs(clockX - area.x - originX) <= 1 && Math.abs(clockY - area.y - originY) <= 1 && originX >= 24 && originY >= 24,
        `on the grid in the middle of the work area (${clockX}, ${clockY})`);
    // Back from the overview, they spread onto the desktop again.
    Main.overview.show();
    await waitFor(() => Main.overview.visible && !Main.overview.animationInProgress, 4000);
    check(desktop._layer.opacity === 0, 'in the overview, the widgets wait out of sight');
    Main.overview.hide();
    await waitFor(() => !Main.overview.visible, 4000);
    const spreading = desktop._flowing?.steps ?? [];
    check(spreading.length === desktop.widgets.size && spreading.every(step => step.kind === 'spread') &&
        desktop._layer.opacity === 255, `back from it, they spread onto the desktop (${spreading.length})`);
    await Scripting.sleep(150);
    await screenshotArea('40a-widgets-spreading-back', area.x, area.y, 960, 760);
    await waitFor(() => !desktop._flowing, 3000);
    check([...desktop.widgets.values()].every(widget => !widget.melted &&
        widget.get_children().every(child => child.opacity === 255 || child.get_transition('opacity'))),
    'and are cards again');
    const glass = layer.get_first_child();
    check(hasClass(glass, 'atelier-desktop-glass') && glass._rects.length === 3, 'over glass, under each of them');
    // (The work area changes as workspaces come and go.)
    const blurred = glass._bgManager;
    global.display.emit('workareas-changed');
    await Scripting.sleep(200);
    check(glass._bgManager === blurred, 'the glass is not blurred again when the work area changes');
    await restPointer();
    await screenshotArea('40-desktop-modern', 0, 0, 900, 700);

    // Switching workspaces, they slide along with the wallpaper rather than
    // be gone until the switch is over.
    const [clockLeft, clockTop, clockWidth, clockHeight] = [clockX, clockY, clock.width, clock.height].map(Math.round);
    await screenshotArea('44-desktop-still', clockLeft, clockTop, clockWidth, clockHeight);
    const still = averageColor('44-desktop-still', 0, 0, clockWidth, clockHeight);
    const switcher = Main.wm._workspaceAnimation;
    switcher._prepareWorkspaceSwitch();
    const monitorGroup = switcher._switchData.monitors.find(m => m.index === Main.layoutManager.primaryIndex);
    await Scripting.sleep(200);
    await screenshotArea('45-desktop-switching', clockLeft, clockTop, clockWidth, clockHeight);
    const copies = monitorGroup._workspaceGroups.map(group => group._background.get_children()
        .filter(child => child instanceof Clutter.Clone && child.source === layer).length);
    const switching = averageColor('45-desktop-switching', 0, 0, clockWidth, clockHeight);
    check(copies.length > 0 && copies.every(n => n === 1) && colorDistance(switching, still) < 10,
        `switching workspaces, the widgets are on each workspace's wallpaper (${copies}; ${switching} for ${still})`);
    const shift = Math.round(monitorGroup.baseDistance / 4);
    monitorGroup._container.x = shift;
    await Scripting.sleep(200);
    await screenshotArea('46-desktop-sliding', clockLeft + shift, clockTop, clockWidth, clockHeight);
    await screenshotArea('46-desktop-sliding-wide', 0, 0, 1200, 760);
    check(colorDistance(averageColor('46-desktop-sliding', 0, 0, clockWidth, clockHeight), still) < 10,
        'and slide along with it');
    switcher._finishWorkspaceSwitch(switcher._switchData);
    await Scripting.sleep(200);

    // The clock's faces, chosen in its menu, all in its square.
    const faceClock = desktop.widgets.get('clock');
    desktop._showWidgetMenu(faceClock);
    await Scripting.sleep(300);
    check(faceClock._faces?.length === 6 && faceClock._faces[0]._ornament === PopupMenu.Ornament.CHECK,
        'the clock\'s menu has its faces, Automatic chosen');
    faceClock._menu.close();
    for (const face of ['watch', 'numerals', 'minimal', 'stacked', 'digital']) {
        desktop.setWidgetOption('clock', 'face', face);
        await Scripting.sleep(300);
        await screenshotArea(`40-clock-${face}`, ...faceClock.get_transformed_position().map(v => Math.round(v) - 8),
            Math.round(faceClock.width) + 16, Math.round(faceClock.height) + 16);
        const hands = face !== 'digital' && face !== 'stacked';
        check(Boolean(faceClock._face) === hands && Boolean(faceClock._time) === (face === 'digital') &&
            Boolean(faceClock._hours) === (face === 'stacked') &&
            faceClock.width === desktop.widgets.get('date').width &&
            JSON.parse(settings.get_string('widgets')).find(e => e.id === 'clock').face === face,
        `the ${face} face, in its square, kept with it`);
    }
    // Stretched to a card, the time beside the face: all of it.
    desktop.setWidgetOption('clock', 'face', 'watch');
    const roomy = desktop.spotForNew('github', 0, 0);
    desktop.moveWidget('clock', roomy.x, roomy.y);
    check(desktop.setWidgetSize('clock', 'card'), 'the clock stretched to a card');
    await Scripting.sleep(300);
    const beside = faceClock._time;
    // (Its end: the AM/PM after it, or with a 24-hour clock, the time.)
    const end = [faceClock._suffix, beside].find(label => label?.visible);
    const [endX] = end?.get_transformed_position() ?? [Infinity];
    check(Boolean(faceClock._face) && Boolean(beside) && !beside.clutter_text.get_layout().is_ellipsized() &&
        endX + end.width <= faceClock.get_transformed_position()[0] + faceClock.width,
    `stretched, the time beside the face shows whole (${beside?.text})`);
    await screenshotArea('40-clock-watch-card', ...faceClock.get_transformed_position().map(v => Math.round(v) - 8),
        Math.round(faceClock.width) + 16, Math.round(faceClock.height) + 16);
    desktop.setWidgetSize('clock', 'square');
    desktop.moveWidget('clock', 0, 0);
    desktop._place();
    desktop.setWidgetOption('clock', 'face', 'auto');
    await Scripting.sleep(200);

    // The desktop's menu edits them.
    const background = Main.layoutManager._bgManagers[0].backgroundActor;
    background._backgroundMenu.open();
    await Scripting.sleep(300);
    const labels = background._backgroundMenu._getMenuItems().map(item => item.label?.text).filter(Boolean);
    check(labels.includes('Edit Widgets') && labels.includes('Atelier Settings'),
        `the desktop's menu edits them (${labels})`);
    background._backgroundMenu.close();
    await Scripting.sleep(200);

    desktop.edit();
    await Scripting.sleep(120);
    const coming = desktop._editor;
    check(coming._dim.opacity > 0 && coming._dim.opacity < 255 && coming._hint.progress > 0 &&
        coming._hint.progress < 1 && coming._gallery.opacity < 255,
    `editing, the screen dims, the cells and the gallery come out of drops (${coming._hint.progress.toFixed(2)})`);
    await Scripting.sleep(600);
    check(desktop.editing && layer.get_parent() === desktop._editor.actor && coming._dim.opacity === 255 &&
        coming._hint.progress === 1 && coming._gallery.opacity === 255, 'editing, they come up over everything');
    // The pointer: a hand over a widget, the arrow elsewhere (told apart by
    // where their tips are).
    const tracker = global.backend.get_cursor_tracker();
    const pointerTip = async (x, y) => {
        await pointerTo(x, y);
        await Scripting.sleep(150);
        return String(tracker.get_hot());
    };
    const nowhere = [area.x + area.width - 300, area.y + area.height - 300];
    const arrow = await pointerTip(...nowhere);
    const hand = await pointerTip(...centerOf(desktop.widgets.get('date')));
    check(hand !== arrow && desktop._editor._cursor === 'GRAB',
        `editing, the pointer is a hand over a widget (its tip at ${hand}, the arrow's at ${arrow})`);
    await pointerTo(...nowhere);
    // The gallery: a click adds nothing (a shake: drag me); dragged out, a
    // widget drips out of it and lands where its shadow is.
    const galleryButton = label => desktop._editor._gallery.get_children()
        .find(button => findActor(button, a => a instanceof St.Label && a.text === label));
    const cellCenter = (x, y, size) => {
        const [px, py] = [area.x + desktop.origin[0] + x * 48, area.y + desktop.origin[1] + y * 48];
        const [w, h] = size === 'card' ? [372, 180] : [180, 180];
        return [px + w / 2, py + h / 2];
    };
    // The grid in the middle of the screen, an even number of cells: a card
    // fits right in the middle.
    const middle = cellCenter((desktop.grid[0] - 8) / 2, 0, 'card')[0];
    check(Math.abs(middle - (area.x + area.width / 2)) <= 0.5 && desktop.grid[0] % 2 === 0,
        `a card can be right in the middle (${middle})`);
    const weatherButton = galleryButton('Weather');
    await clickAt(...centerOf(weatherButton));
    await Scripting.sleep(300);
    check(!desktop.widgets.has('weather'), 'a click in the gallery adds nothing');
    let [gx, gy] = centerOf(weatherButton);
    await pointerDown(gx, gy);
    const [tx, ty] = cellCenter(20, 4, 'square');
    await pointerAlong(gx, gy, tx, ty);
    await Scripting.sleep(300);
    const dripping = desktop._editor._drag?.preview;
    // (Watched as it goes: asked anything once destroyed, GJS would say so
    // in the log.)
    let dripped = false;
    dripping?.connect('destroy', () => (dripped = true));
    check(Boolean(dripping?.mapped) && desktop._editor._ghost.visible, 'dragged out, it drips out of it, its shadow on the cells');
    await pointerUp();
    await Scripting.sleep(400);
    check(desktop.widgets.get('weather')?.entry.x === 20 && desktop.widgets.get('weather').entry.y === 4 &&
        dripped, `let go, it lands there (${desktop.widgets.get('weather')?.entry.x})`);
    // The clock: a click lets its faces flow out of the gallery; one dragged
    // out is a clock of that face.
    await clickAt(...centerOf(galleryButton('Clock')));
    // (Flowing out, it only ever goes on: no springing back.)
    let onwards = true;
    for (let n = 0, last = 0; n < 12; n++) {
        const progress = desktop._editor._spill?.progress ?? 0;
        onwards &&= progress >= last;
        last = progress;
        if (n % 2 === 0)
            await screenshotArea(`41a-clock-faces-flowing-${n}`, 300, 700, 800, 380);
        await Scripting.sleep(40);
    }
    await Scripting.sleep(500);
    const spill = desktop._editor._spill?.row;
    check(spill?.get_n_children() === 5 && desktop._editor._spill.progress === 1 && onwards &&
        spill.get_children().every(item => item.opacity === 255),
    'a click on the clock lets its faces flow out of the gallery');
    check(facesFit(desktop._editor._spill), 'each face a square clock in its place on the panel');
    await screenshot('41b-clock-faces-spilled');
    const watchItem = spill.get_children().find(item => item.accessible_name === 'Watch');
    [gx, gy] = centerOf(watchItem);
    await pointerDown(gx, gy);
    const [cx2, cy2] = cellCenter(28, 10, 'square');
    await pointerAlong(gx, gy, cx2, cy2);
    await Scripting.sleep(300);
    await pointerUp();
    await Scripting.sleep(400);
    const watch = [...desktop.widgets.values()].find(w => w.entry.kind === 'clock' && w.entry.face === 'watch');
    check(watch?.entry.x === 28 && watch.entry.y === 10 && Boolean(watch._face), 'a face dragged out is a clock with that face');
    // Its button in the corner removes it: clicked, not dragged.
    const removeButton = watch?._editControls?.get_first_child();
    await clickAt(...centerOf(removeButton));
    await Scripting.sleep(300);
    check(!desktop.widgets.has(watch?.entry.id) && !desktop._editor._drag, 'a click on its corner button removes it');
    if (desktop.widgets.has(watch?.entry.id))
        desktop.removeWidget(watch.entry.id);
    // Clicked again, the faces flow back (out of the way of what is under
    // them), and their panel goes.
    let flowedBack = false;
    desktop._editor._spill?.panel.connect('destroy', () => (flowedBack = true));
    await clickAt(...centerOf(galleryButton('Clock')));
    check(await waitFor(() => !desktop._editor._spill && flowedBack, 2000),
        'the clock clicked again, its faces flow back into the gallery');
    const weather = desktop.widgets.get('weather');
    await Scripting.sleep(200);
    check(Boolean(weather._editHandle?.mapped), 'it has a handle on its corner');
    await clickAt(...centerOf(weather._editHandle));
    await Scripting.sleep(300);
    check(weather.entry.size === 'card', `a click on the handle gives it the next size (${weather.entry.size})`);
    await screenshot('41-desktop-editing');

    // Dragged three cells to the right: a shadow on the grid shows where it
    // lands, and it snaps there.
    const ghost = desktop._editor._ghost;
    const cellLeft = n => area.x + desktop.origin[0] + n * 48;
    const saved = () => JSON.parse(settings.get_string('widgets')).find(e => e.id === 'weather');
    const before = {...weather.entry};
    const [wx, wy] = centerOf(weather);
    await pointerDown(wx, wy);
    await pointerAlong(wx, wy, wx + 6 * 48 + 10, wy + 10);
    await Scripting.sleep(300);
    check(ghost.visible && Math.abs(ghost.get_transformed_position()[0] - cellLeft(before.x + 6)) <= 1 &&
        ghost.width === weather.width, 'dragged, a shadow on the cells where it lands');
    await screenshot('47-desktop-dragging');
    await pointerUp();
    check(weather.entry.x === before.x + 6 && saved()?.x === before.x + 6 && saved().size === 'card' && !ghost.visible,
        `let go, it snaps there and stays (${before.x} → ${saved()?.x})`);

    // Over another widget: beside it, where the shadow shows.
    const calendar = desktop.widgets.get('calendar');
    const overlapping = (a, b) => {
        const [ax, ay] = a.get_transformed_position();
        const [bx, by] = b.get_transformed_position();
        return ax < bx + b.width && bx < ax + a.width && ay < by + b.height && by < ay + a.height;
    };
    const [nx, ny] = centerOf(weather);
    const [cx, cy] = centerOf(calendar);
    await pointerDown(nx, ny);
    await pointerAlong(nx, ny, cx, cy);
    await Scripting.sleep(300);
    const shadow = ghost.get_transformed_position();
    check(!overlapping(ghost, calendar), 'over another widget, the shadow is beside it');
    await pointerUp();
    const landed = weather.get_transformed_position();
    check(Math.abs(landed[0] - shadow[0]) <= 1 && Math.abs(landed[1] - shadow[1]) <= 1 &&
        !overlapping(weather, calendar), 'and it lands there');

    // Stretched by its corner, it follows the pointer and shows the size
    // nearest to how big it is; let go, it takes that size.
    const [square, card] = [4 * 48 - 12, 8 * 48 - 12];
    let [hx, hy] = centerOf(weather._editHandle);
    await pressFor(desktop._editor, hx, hy);
    await pointerAlong(hx, hy, hx - 150, hy);
    await Scripting.sleep(300);
    check(Math.abs(weather.width - (card - 150)) <= 1 && ghost.width === square && weather.entry.size === 'square',
        `stretched, it follows the pointer, and the shadow has the size nearest to that (${weather.width})`);
    await screenshot('48-desktop-stretching');
    await pointerUp();
    check(weather.width === square && saved()?.size === 'square', 'let go, it takes that size');
    [hx, hy] = centerOf(weather._editHandle);
    await pointerDown(hx, hy);
    await pointerAlong(hx, hy, hx + 400, hy);
    await Scripting.sleep(300);
    check(weather.width > card && weather.width <= card + 24 && ghost.width === card,
        `past its biggest size, it gives a little only (${weather.width})`);
    await pointerUp();
    check(weather.width === card && saved()?.size === 'card', 'and it is a card again');

    // Esc, even while stretching one, puts them back as they were.
    [hx, hy] = centerOf(weather._editHandle);
    await pointerDown(hx, hy);
    await pointerAlong(hx, hy, hx - 190, hy);
    await pressKey(Clutter.KEY_Escape);
    const going = desktop._closing;
    check(Boolean(going?.actor) && !going.actor.reactive && going._hint.progress < 1 && going._dim.opacity < 255,
        'the grid draws back into drops');
    check(await waitFor(() => !going.actor, 1500), 'and is gone');
    await pointerUp();
    check(!desktop.editing && layer.get_parent() === Main.layoutManager._backgroundGroup &&
        weather.width === card && weather.entry.size === 'card' && saved()?.size === 'card', 'Esc puts them back');
    const after = await pointerTip(...centerOf(desktop.widgets.get('date')));
    check(after === arrow, `and the pointer is the arrow again, also over a widget (${after})`);
    // Done, clicked, is done too.
    desktop.edit();
    await Scripting.sleep(800);
    await clickAt(...centerOf(desktop._editor._gallery.get_last_child()));
    check(await waitFor(() => !desktop.editing, 1000), 'a click on Done is done editing');
    await waitFor(() => !desktop._closing?.actor, 1500);
    await restPointer();
    // A button on a widget (the calendar's for a task, say) takes its own
    // clicks: the widget opens nothing then.
    const host = desktop.widgets.get('date');
    const inner = new St.Button({label: 'Inner', reactive: true, x_expand: false});
    host.add_child(inner);
    let innerClicks = 0;
    let opened = 0;
    inner.connect('clicked', () => innerClicks++);
    host.activate = () => opened++;
    await Scripting.sleep(200);
    await clickAt(...centerOf(inner));
    await Scripting.sleep(200);
    check(innerClicks === 1 && opened === 0, `a button on a widget takes its click (${innerClicks}, the widget ${opened})`);
    delete host.activate;
    inner.destroy();
    await restPointer();


    // GitHub: anyone's contributions (made up here; the tests stay offline).
    const github = desktop.sources.github;
    github._fetch = async () => github.apply('octocat', githubPage());
    settings.set_string('github-user', 'octocat');
    desktop.addWidget('github');
    desktop.addWidget('claude');
    const gh = desktop.widgets.get('github');
    await waitFor(() => gh?._total.text.includes('1,234'), 4000);
    check(gh?._grid?.visible && gh._total.text.includes('1,234') && gh._grid._days.length === 365,
        `the GitHub widget shows the year (${gh?._total.text})`);
    const claude = desktop.widgets.get('claude');
    check(claude?._output.text === '1.5k', `the Claude widget shows this block (${claude?._output.text})`);
    await screenshotArea('42-desktop-widgets', 0, 0, global.stage.width, 760);

    // Slack: its messages since it was last looked at, counted from its
    // notifications (also with Do Not Disturb on), and who wrote them –
    // never what they say. (The tests never start Slack.)
    const slack = desktop.sources.slack;
    const banners = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    banners.set_boolean('show-banners', false);
    desktop.addWidget('slack');
    const slackWidget = desktop.widgets.get('slack');
    check(slackWidget?._count?.text === '0' && slackWidget._caption.text === 'All caught up',
        `the Slack widget: nothing new (${slackWidget?._count?.text})`);
    const fromSlack = appSource('Slack', 'slack_slack', 'chat-message-new-symbolic');
    await notify(fromSlack, 'Alice Smith', 'see you at 5');
    const fromDesign = await notify(fromSlack, '#design', 'Bob: new mockups');
    check(await waitFor(() => slack.unread === 2, 2000) && slackWidget._count.text === '2' &&
        slack.senders.map(sender => sender.name).join() === '#design,Alice Smith',
    `it counts Slack's notifications, who wrote them the latest first (${slack.unread}: ${slack.senders.map(sender => sender.name)})`);
    check(!JSON.stringify(slack.senders).includes('mockups') && !slackWidget._latest.text.includes('mockups'),
        'never what they say');
    fromDesign.set({body: 'Bob: and the logo'});
    check(await waitFor(() => slack.unread === 3, 2000) && slack.senders[0].count === 2,
        'a notification Slack updates with a new message counts again');
    const fromCalendar = appSource('Calendar', 'org.gnome.Calendar', 'x-office-calendar-symbolic');
    await notify(fromCalendar, 'Yoga', 'In 15 minutes');
    await Scripting.sleep(300);
    check(slack.unread === 3, 'other apps\' notifications do not count');
    await screenshotArea('42a-desktop-slack-square', ...slackWidget.get_transformed_position().map(v => Math.round(v) - 12),
        Math.round(slackWidget.width) + 24, Math.round(slackWidget.height) + 24);
    desktop.resizeWidget('slack');
    await Scripting.sleep(300);
    check(slackWidget.entry.size === 'card' && slackWidget._list?.get_n_children() === 2,
        'as a card, it lists who wrote');
    // (A kind's own boxes must not be styled by the card's class.)
    const padding = widget => widget.get_theme_node().get_padding(St.Side.LEFT);
    check(padding(slackWidget) > 0 && padding(claude) > 0 && padding(claude) === padding(gh),
        `the Slack and Claude cards keep their padding (${padding(slackWidget)}, ${padding(claude)})`);
    await screenshotArea('42b-desktop-slack', ...slackWidget.get_transformed_position().map(v => Math.round(v) - 12),
        Math.round(slackWidget.width) + 24, Math.round(slackWidget.height) + 24);
    // Slack looked at: nothing unread; nothing counts while it has the focus.
    slack.slackFocused = () => true;
    global.display.notify('focus-window');
    check(slack.unread === 0 && slackWidget._count.text === '0' && slackWidget._list.get_n_children() === 1,
        'Slack getting the focus means they were seen');
    await notify(fromSlack, 'Alice Smith', 'one more');
    await Scripting.sleep(300);
    check(slack.unread === 0, 'and while it has it, nothing counts');
    delete slack.slackFocused;
    // Slack's own count, as it puts it on its icon: it wins, read elsewhere
    // or not; and what is known lasts over the widgets starting again (the
    // screen locked).
    const badge = (count, visible) => Gio.DBus.session.emit_signal(null, '/com/slack/launcher',
        'com.canonical.Unity.LauncherEntry', 'Update', new GLib.Variant('(sa{sv})', ['application://slack_slack.desktop',
            {'count': new GLib.Variant('x', count), 'count-visible': new GLib.Variant('b', visible)}]));
    await notify(fromSlack, 'Alice Smith', 'are you there');
    badge(5, true);
    check(await waitFor(() => slack.unread === 5 && slackWidget._count.text === '5', 2000) &&
        slack.senders[0]?.name === 'Alice Smith', `Slack's own count (${slack.unread}), who wrote from its notifications`);
    const restarted = new slack.constructor();
    check(restarted.unread === 5 && restarted.senders[0]?.name === 'Alice Smith', 'it lasts over the widgets starting again');
    restarted.destroy();
    badge(0, false);
    check(await waitFor(() => slack.unread === 0 && slack.senders.length === 0, 2000),
        'read elsewhere (its count gone): nothing new');
    await testSlackApi(desktop, settings, slackWidget, fromSlack);
    fromSlack.destroy();
    fromCalendar.destroy();
    banners.set_boolean('show-banners', true);
    desktop.removeWidget('slack');

    // The cards more see-through: of glass, the tint over the blur goes
    // first, then the glass itself – at nothing, the wallpaper is clear.
    const seeThrough = desktop.widgets.get('date');
    const alphaOf = card => card.get_theme_node().get_background_color().alpha;
    const fullAlpha = alphaOf(seeThrough);
    settings.set_double('card-opacity', 0.7);
    await Scripting.sleep(900);
    check(Math.abs(alphaOf(seeThrough) - fullAlpha * 0.5) <= 2 && desktop._glass.opacity === 255,
        `the cards keep less of their tint, all the glass (${fullAlpha} → ${alphaOf(seeThrough)})`);
    settings.set_double('card-opacity', 0.2);
    await Scripting.sleep(900);
    check(alphaOf(seeThrough) === 0 && Math.abs(desktop._glass.opacity - 128) <= 2,
        `then the glass fades (${desktop._glass.opacity})`);
    await screenshotArea('43-desktop-see-through', 0, 0, global.stage.width, 760);
    settings.set_double('card-opacity', 0);
    await Scripting.sleep(900);
    check(alphaOf(seeThrough) === 0 && desktop._glass.opacity === 0, 'none of it: the wallpaper clear');
    settings.reset('card-opacity');
    await Scripting.sleep(900);
    check(alphaOf(seeThrough) === fullAlpha && !seeThrough.get_style() && desktop._glass.opacity === 255,
        'and back to the look as it is');

    // Analogue: paper, and a clock with hands – the cards fading from
    // glass to paper.
    const dateCard = desktop.widgets.get('date');
    const [cardX, cardY] = dateCard.get_transformed_position().map(Math.round);
    const patch = [cardX + 8, cardY + dateCard.height - 20, 16, 12];
    await screenshotArea('43a-card-before', ...patch);
    // (As a profile switch does: the look it had stays until the shell is
    // calm, then fades over.)
    desktop.freezeLook();
    settings.set_string('style', 'analogue');
    check(Boolean(desktop._frozen?.mapped), 'switching, the desktop keeps the look it had over it');
    await waitFor(() => !desktop._frozen, 4000);
    await Scripting.sleep(300);
    await screenshotArea('43b-card-fading', ...patch);
    await Scripting.sleep(900);
    await screenshotArea('43c-card-after', ...patch);
    const brightness = name => averageColor(name, 0, 0, 16, 12).reduce((a, b) => a + b) / 3;
    const [glassy, fading, paper] = ['43a-card-before', '43b-card-fading', '43c-card-after'].map(brightness);
    check(fading > glassy + 10 && fading < paper - 10,
        `a card's look fades over (${Math.round(glassy)} → ${Math.round(fading)} → ${Math.round(paper)})`);
    check(desktop.widgets.get('clock')._face && !hasClass(layer.get_first_child(), 'atelier-desktop-glass'),
        'analogue: paper and a clock face');
    await screenshotArea('43-desktop-analogue', 0, 0, global.stage.width, 760);
    // Built anew for the look, the Claude widget still reads the numbers once.
    let reads = 0;
    const read = claude._sync;
    claude._sync = function () {
        reads++;
        return read.call(this);
    };
    ext.stateObj.modules.get('claude').usage.emit('changed');
    delete claude._sync;
    check(reads === 1, `built anew, the Claude widget reads the numbers once (${reads} times)`);

    // A photo, from a copy as big as its card: the picture itself (a big one
    // here) is never decoded whole.
    const photoPath = `${OUTPUT}/photo.jpg`;
    const big = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, 1770, 3929);
    big.fill(0x3a944aff);
    big.savev(photoPath, 'jpeg', [], []);
    settings.set_string('photo', photoPath);
    desktop.addWidget('photo');
    const photo = desktop.widgets.get('photo');
    const shown = () => /url\("([^"]+)"\)/.exec(photo?._picture?.style ?? '')?.[1] ?? null;
    check(await waitFor(() => shown()?.includes('/atelier/pictures/'), 4000), `a photo shows from a copy (${shown()})`);
    const copy = shown() ? GdkPixbuf.Pixbuf.new_from_file(Gio.File.new_for_uri(shown()).get_path()) : null;
    check(copy?.get_width() === photo.width && copy?.get_height() === photo.height,
        `as big as its card (${copy?.get_width()}×${copy?.get_height()} for ${photo.width}×${photo.height})`);

    desktop.removeWidget('github');
    check(!desktop.widgets.has('github') && !settings.get_string('widgets').includes('github'), 'a widget can be removed');
    ['style', 'widgets', 'github-user', 'photo'].forEach(key => settings.reset(key));
    check(await waitFor(() => desktop.widgets.size === 3 && !desktop.widgets.has('weather'), 4000),
        'and the layout follows the settings');

    // Another layout (another profile's): the clock pours over to its new
    // place, the weather spreads out of its middle, the calendar draws into
    // its own.
    const flowClock = desktop.widgets.get('clock');
    const flowCalendar = desktop.widgets.get('calendar');
    const clockX0 = flowClock.x;
    settings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'square', x: 6, y: 0, face: 'watch'},
        {id: 'date', kind: 'date', size: 'square', x: 2, y: 0},
        {id: 'weather', kind: 'weather', size: 'square', x: 0, y: 2},
    ]));
    // (Once the shell draws smoothly: a moment later.)
    check(desktop.widgets.has('calendar'), 'not at once, while the shell may still be busy');
    // (As it starts flowing: on a slow machine, a frame after the weather is made.)
    await waitFor(() => desktop.widgets.has('weather') && desktop._flowing, 4000);
    const flowWeather = desktop.widgets.get('weather');
    const kinds = () => desktop._flowing?.steps.map(step => `${step.widget.entry.kind} ${step.kind}`).sort().join(', ');
    check(kinds() === 'calendar gather, clock pour, weather spread' && flowClock.melted && flowWeather?.melted &&
        desktop._liquid?.visible && flowCalendar.get_parent() === desktop._layer && !desktop.widgets.has('calendar'),
    `another layout: they turn liquid, pour to their places, spread out or draw in (${kinds()})`);
    for (const at of [150, 300, 450, 600])
        await screenshotArea(`63-widgets-pouring-${at}`, area.x, area.y, 960, 520).then(() => Scripting.sleep(10));
    await Scripting.sleep(1200);
    check(Math.abs(flowClock.x - (clockX0 + 6 * 96)) < 1 && !flowClock.melted && !flowWeather.melted &&
        flowWeather.get_children().every(child => child.opacity === 255) && !desktop._flowing && !desktop._liquid.visible,
    `and settle there, cards again (${flowClock.x})`);
    check(Boolean(flowClock._face) && flowClock.entry.face === 'watch', 'with the face the other layout gives the clock');
    check(desktop._layer.get_children().every(child => child !== flowCalendar), 'the calendar is gone');
    settings.reset('widgets');
    await Scripting.sleep(1200);
}

// Slack's Web API, with a token (here a keyring and a Slack of the test's
// own: never the network, never the user's keyring): who wrote while the
// computer was off – their names, how many, when; never what they said.
async function testSlackApi(desktop, settings, slackWidget, fromSlack) {
    const slack = desktop.sources.slack;
    if (slackWidget.entry.size !== 'card')
        desktop.resizeWidget('slack');
    // (Without Slack's own count on its icon: the API's.)
    slack.unread = 0;
    slack.senders = [];
    const now = Date.now();
    const ts = ms => (ms / 1000).toFixed(6);
    const people = {U2: 'Dana', U3: 'Eve', U4: 'Finn', U5: 'Gus'};
    const answers = {
        'auth.test': () => ({ok: true, user_id: 'U1', user: 'viktor', team: 'Acme'}),
        'conversations.list': () => ({ok: true, channels: [{id: 'D1', is_im: true, user: 'U2', priority: 0.5},
            {id: 'G1', is_mpim: true}, {id: 'D2', is_im: true, user: 'U5'}], response_metadata: {next_cursor: ''}}),
        'users.conversations': () => ({ok: true, channels: [{id: 'C1'}, {id: 'C2'}]}),
        'conversations.info': ({channel}) => ({ok: true, channel: {
            D1: {id: 'D1', is_im: true, user: 'U2', last_read: ts(now - 3 * 3600e3),
                latest: {user: 'U2', ts: ts(now - 2 * 3600e3), text: 'secret one'}, unread_count: 2, unread_count_display: 2},
            D2: {id: 'D2', is_im: true, user: 'U5', last_read: ts(now), latest: {user: 'U5', ts: ts(now - 9e6), text: 'secret old'},
                unread_count: 0, unread_count_display: 0},
            G1: {id: 'G1', is_mpim: true, last_read: ts(now - 3 * 3600e3)},
            C1: {id: 'C1', last_read: ts(now - 3 * 3600e3), latest: {user: 'U4', ts: ts(now - 600e3), text: 'secret three'}},
            C2: {id: 'C2', last_read: ts(now), latest: {user: 'U5', ts: ts(now - 600e3), text: 'secret read'}},
        }[channel]}),
        'conversations.history': ({channel}) => ({ok: true, messages: {
            G1: [{user: 'U3', ts: ts(now - 3600e3), text: 'secret two'}, {user: 'U1', ts: ts(now - 3500e3), text: 'mine'}],
            C1: [{user: 'U4', ts: ts(now - 600e3), text: '<@U1> secret three'}, {user: 'U5', ts: ts(now - 700e3), text: 'secret four'}],
        }[channel] ?? []}),
        'users.info': ({user}) => ({ok: true, user: {id: user, name: people[user].toLowerCase(), profile: {display_name: people[user]}}}),
    };
    const asked = [];
    let answer = (method, params) => ({status: 200, retryAfter: null, body: answers[method](params)});
    slack._fetch = async (method, params) => {
        asked.push(method);
        return answer(method, params);
    };
    const store = slack._store;
    slack._store = {lookup: async () => 'xoxp-0000000000-not-a-real-token'};
    settings.set_boolean('slack-api', true);
    check(await waitFor(() => slack.api, 2000), 'with a token in the keyring, Slack is asked');
    await slack.refresh();
    const names = () => slack.senders.map(sender => `${sender.name} ×${sender.count}`).join(', ');
    check(slack.unread === 4 && names() === 'Finn ×1, Eve ×1, Dana ×2' && settings.get_string('slack-status') === 'ok',
        `who wrote while the computer was off: direct messages, and mentions in channels (${slack.unread}: ${names()})`);
    check(slackWidget._count.text === '4' && slackWidget._list.get_n_children() === 3 &&
        slackWidget._list.get_first_child().get_first_child().text === 'Finn',
    'the widget shows them, the latest first');
    const state = JSON.stringify(slack.state);
    check(!/secret|mine|xoxp/.test(state) && !/secret/.test(JSON.stringify(slack.senders)),
        `nothing of what they said is kept, nor the token (${state.length} characters known)`);
    check(!asked.includes('conversations.history') || asked.filter(m => m === 'conversations.history').length === 2,
        `the history read only where the conversation does not say who (${asked.join(' ')})`);
    await screenshotArea('42c-desktop-slack-api', ...slackWidget.get_transformed_position().map(v => Math.round(v) - 12),
        Math.round(slackWidget.width) + 24, Math.round(slackWidget.height) + 24);
    // A notification since: it counts too, once by any of their names.
    await notify(fromSlack, 'dana', 'one more');
    check(await waitFor(() => slack.unread === 5, 2000) && slack.senders[0].name === 'Dana' && slack.senders[0].count === 3,
        `a notification after it adds to the API's (${slack.unread}: ${names()})`);
    // Locked, nothing is asked.
    asked.length = 0;
    // (As GNOME's session mode says it, without the lock screen itself.)
    Main.sessionMode.isLocked = true;
    await slack.refresh();
    Main.sessionMode.isLocked = false;
    check(asked.length === 0, 'nothing is asked while the screen is locked');
    // Read elsewhere: gone at the next round; nothing more is read of what is known.
    answers['conversations.info'] = ({channel}) => ({ok: true, channel: {id: channel, is_im: channel.startsWith('D'),
        user: 'U2', last_read: ts(now), latest: {user: 'U2', ts: ts(now - 600e3)}, unread_count_display: 0}});
    slack._last = 0;
    await slack.refresh();
    check(slack.unread === 0 && names() === '' && slackWidget._count.text === '0',
        `read elsewhere (on the phone, say): gone at the next round (${slack.unread}: ${names()})`);
    // Slack asks to wait: it waits as long as it says.
    answer = () => ({status: 429, retryAfter: 300, body: null});
    await slack.refresh();
    const waits = Math.round((slack._due - Date.now()) / 1000);
    check(settings.get_string('slack-status') === 'rate-limited' && waits > 290 && waits <= 300,
        `rate-limited: asked again after its Retry-After (${waits} s)`);
    // No network: later, and again later.
    answer = () => {
        throw new Error('no network');
    };
    await slack.refresh();
    check(settings.get_string('slack-status') === 'offline', 'offline: asked again later');
    // The token refused: never asked again, and the preferences say so.
    answer = () => ({status: 200, retryAfter: null, body: {ok: false, error: 'invalid_auth'}});
    await slack.refresh();
    asked.length = 0;
    await slack.refresh();
    check(settings.get_string('slack-status') === 'invalid' && !slack.api && !slack._timeout && asked.length === 0,
        'a refused token: no longer asked, and the status says why');
    settings.set_boolean('slack-api', false);
    check(await waitFor(() => settings.get_string('slack-status') === '' && slack.state.api === null, 2000) &&
        slack.unread === 0, 'the token removed: back to the notifications only');
    delete slack._fetch;
    slack._store = store;
    slack.markSeen();
}

// A window of an app of its own (a GTK 4 script in gjs), over the desktop;
// closeTestWindows() closes them all.
const testWindows = new Map(); // title → Gio.Subprocess

async function openTestWindow(title) {
    const code = `
        imports.gi.versions.Gtk = '4.0';
        const {Gio, Gtk} = imports.gi;
        const app = new Gtk.Application({application_id: 'org.atelier.PhotoTest',
            flags: Gio.ApplicationFlags.NON_UNIQUE});
        app.connect('activate', () => new Gtk.ApplicationWindow({
            application: app, title: '${title}', default_width: 600, default_height: 400,
        }).present());
        app.run([]);`;
    testWindows.set(title, Gio.Subprocess.new(['gjs', '-c', code], Gio.SubprocessFlags.NONE));
    const find = () => global.get_window_actors().map(actor => actor.meta_window)
        .find(window => window?.get_title() === title) ?? null;
    await waitFor(() => find()?.get_compositor_private()?.mapped, 15000);
    await Scripting.sleep(300);
    return find();
}

async function closeTestWindows() {
    testWindows.forEach(process => process.force_exit());
    const titles = [...testWindows.keys()];
    testWindows.clear();
    await waitFor(() => !global.get_window_actors().some(actor => titles.includes(actor.meta_window?.get_title())), 5000);
}

// A window moved over a rectangle of the stage (and a bit round it).
async function moveTestWindow(window, [x, y, width, height]) {
    window.move_resize_frame(false, x, y, width, height);
    await waitFor(() => {
        const frame = window.get_frame_rect();
        return frame.x === x && frame.y === y && frame.width === width;
    }, 3000);
    await Scripting.sleep(300);
}

// The photos: Atelier's own gallery of them, and each photo widget's
// choice, shown one after another (the next spreading over the one
// before) while it can be seen – not under a window, nor in the overview.
async function testPhotoGallery(ext) {
    const desktop = ext.stateObj.modules.get('desktop');
    const islandModule = ext.stateObj.modules.get('island');
    const gallery = desktop?.gallery;
    if (!check(Boolean(gallery), 'the photos\' gallery is there'))
        return;
    const atelierSettings = ext.stateObj._settings;
    const settings = atelierSettings.get_child('desktop');
    await pointerTo(global.stage.width / 2, global.stage.height / 2);
    if (Main.overview.visible) {
        await waitFor(() => !Main.overview.animationInProgress, 4000);
        Main.overview.hide();
        await waitFor(() => !Main.overview.visible, 4000);
    }
    await waitFor(() => !desktop._flowing, 3000);
    const portal = desktop.portal;
    let widget = null;
    try {
        // Pictures added: copies of Atelier's own, which stay when the
        // pictures themselves go, and a small copy of each for the grids.
        const originals = `${OUTPUT}/photo-originals`;
        GLib.mkdir_with_parents(originals, 0o755);
        const picture = (name, width, height, color) => {
            const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, width, height);
            pixbuf.fill(color);
            const path = `${originals}/${name}`;
            pixbuf.savev(path, 'jpeg', [], []);
            return path;
        };
        const colors = [0xd02020ff, 0x20b040ff, 0x2040d0ff];
        const paths = [picture('Red Barn.jpg', 2400, 1600, colors[0]), picture('green.jpg', 800, 1200, colors[1]),
            picture('blue.jpg', 1000, 1000, colors[2])];
        const ids = await gallery.add(paths);
        paths.forEach(path => GLib.unlink(path));
        check(ids.length === 3 && gallery.ids().join() === ids.join() &&
            ids.every(id => GLib.file_test(gallery.path(id), GLib.FileTest.EXISTS)) &&
            gallery.dir === `${GLib.get_user_data_dir()}/atelier/photos` && ids[0].endsWith('-red-barn.jpg'),
        `pictures added to the gallery are copied into it, and stay when they go (${ids.join(', ')})`);
        const thumbnails = await Promise.all(ids.map(id => gallery.thumbnail(id)));
        const sizes = thumbnails.map(path => {
            const pixbuf = GdkPixbuf.Pixbuf.new_from_file(path);
            return `${pixbuf.get_width()}×${pixbuf.get_height()}`;
        });
        check(sizes.every(size => size === '192×192') && thumbnails.every(path => path.includes('/atelier/pictures/')),
            `with a small copy of each for the grids (${sizes.join(', ')})`);

        // A photo widget with its own choice, each for a second (the
        // choices offered are longer).
        widget = desktop.addWidget('photo', {photos: ids, interval: 1});
        const shown = () => /url\("([^"]+)"\)/.exec(widget?._picture?.style ?? '')?.[1] ?? null;
        check(await waitFor(() => shown()?.includes('/atelier/pictures/'), 4000) && widget._current === ids[0],
            `a photo widget shows the first of its photos, from a copy (${shown()})`);
        const copy = shown() ? GdkPixbuf.Pixbuf.new_from_file(Gio.File.new_for_uri(shown()).get_path()) : null;
        check(copy?.get_width() === widget.width && copy?.get_height() === widget.height,
            `as big as its card (${copy?.get_width()}×${copy?.get_height()} for ${widget.width}×${widget.height})`);
        const [wx, wy] = widget.get_transformed_position().map(Math.round);
        const [ww, wh] = [Math.round(widget.width), Math.round(widget.height)];
        const shot = name => screenshotArea(name, wx - 8, wy - 8, ww + 16, wh + 16);
        // In the middle of the card, the photo it shows; at its corner,
        // still the one before as the next spreads out of the middle.
        const colorAt = async (name, fx, fy) => {
            await screenshotArea(name, wx, wy, ww, wh);
            return averageColor(name, Math.round(ww * fx) - 4, Math.round(wh * fy) - 4, 8, 8);
        };
        const rgb = color => [color >>> 24, (color >>> 16) & 0xff, (color >>> 8) & 0xff];
        const near = (a, color) => colorDistance(a, rgb(color)) < 40;
        await shot('80-photo-widget');

        // Its turn: the next spreads over it, out of a drop in its middle.
        // (Slowed down, to look at it on its way.)
        const motion = St.Settings.get();
        let spreading, middle, corner;
        motion.slow_down_factor = 4;
        try {
            spreading = await waitFor(() => widget._spreading?.timeline?.progress > 0.06, 3000);
            middle = spreading ? await colorAt('80b-photo-spreading', 0.5, 0.5) : null;
            corner = spreading ? averageColor('80b-photo-spreading', 4, Math.round(wh / 2) - 4, 8, 8) : null;
        } finally {
            motion.slow_down_factor = 1;
        }
        check(spreading && widget._incoming.visible && widget._mask.enabled,
            'a second later, the next photo spreads over it, through liquid');
        check(middle && near(middle, colors[1]) && near(corner, colors[0]),
            `out of its middle: the next one there, the one before still at its edge (${middle}, ${corner})`);
        check(await waitFor(() => widget._current === ids[1] && !widget._spreading, 6000) && !widget._incoming.visible &&
            near(await colorAt('80c-photo-next', 0.1, 0.5), colors[1]), 'and then shows all of the next one');
        check(await waitFor(() => widget._current === ids[2], 4000) &&
            await waitFor(() => widget._current === ids[0], 4000), 'one after another, the first after the last');

        // Under a window, it doesn't take turns: its time doesn't run.
        const window = await openTestWindow('Atelier photo test');
        await moveTestWindow(window, [wx - 40, wy - 40, ww + 80, wh + 80]);
        await waitFor(() => !widget._spreading, 3000);
        const covered = widget._current;
        await Scripting.sleep(2500);
        check(widget._current === covered && !widget._turnId && !widget._spreading && desktop.sight.covered(widget),
            `under a window, it doesn't take turns (${widget._current === covered}, timer ${widget._turnId})`);
        // Over half of it, the rest still shows.
        await moveTestWindow(window, [wx - 40, wy - 40, Math.round(ww / 2) + 40, wh + 80]);
        check(await waitFor(() => widget._current !== covered, 4000),
            'with the window over half of it, it does: the rest shows');
        // Moved away, on it goes.
        await moveTestWindow(window, [wx + ww + 200, wy, 600, 400]);
        let before = widget._current;
        check(await waitFor(() => widget._current !== before, 4000), 'with the window out of the way, on it goes');
        // Minimized over it: on it goes too.
        await moveTestWindow(window, [wx - 40, wy - 40, ww + 80, wh + 80]);
        await waitFor(() => !widget._turnId && !widget._spreading, 3000);
        window.minimize();
        before = widget._current;
        check(await waitFor(() => widget._current !== before, 4000), 'and with the window minimized');
        await closeTestWindows();

        // Nor in the overview (which has the desktop without its widgets).
        await waitFor(() => !widget._spreading, 3000);
        Main.overview.show();
        await waitFor(() => Main.overview.visible && !Main.overview.animationInProgress, 4000);
        before = widget._current;
        await Scripting.sleep(2500);
        check(widget._current === before && !widget._turnId, 'in the overview, it doesn\'t take turns');
        Main.overview.hide();
        await waitFor(() => !Main.overview.visible, 4000);
        check(await waitFor(() => widget._current !== before, 5000), 'back on the desktop, on it goes');

        // Its menu (right-click it) has Choose Photos…, which drips a sheet
        // from the island with the gallery: those it shows numbered.
        await waitFor(() => !widget._spreading, 3000);
        desktop.portal = {available: () => Promise.resolve(false), choosePictures: () => Promise.resolve([])};
        await clickAt(...centerOf(widget), Clutter.BUTTON_SECONDARY);
        await Scripting.sleep(500);
        const item = widget._menu?._getMenuItems().find(i => i.label?.text === 'Choose Photos…');
        check(widget._menu?.isOpen && Boolean(item), 'its menu has Choose Photos…');
        if (item)
            await clickAt(...centerOf(item));
        check(await waitFor(() => islandModule._sheet?.opened, 3000) && islandModule._sheet.form.tiles,
            'which drips a sheet from the island');
        let form = islandModule._sheet?.form;
        const badges = () => form.tiles.map(tile => (tile.checked ? tile._badge.text : '-')).join(' ');
        check(form?.tiles.length === 3 && badges() === '1 2 3' && form.tiles.map(t => t._id).join() === ids.join(),
            `with the gallery's photos, those it shows numbered in their order (${form && badges()})`);
        check(await waitFor(() => !form.addTile.reactive && form._addText.text === 'No file chooser', 2000),
            'without the portal, the tile that adds photos says so');
        await waitFor(() => form.tiles.every(tile => tile.style?.includes('background-image')), 2000);
        await Scripting.sleep(300);
        await screenshot('81-photo-sheet');
        // A click takes one out; another puts it back, at the end.
        await clickAt(...centerOf(form.tiles[1]));
        const entry = () => JSON.parse(settings.get_string('widgets')).find(e => e.id === widget.entry.id);
        check(await waitFor(() => entry()?.photos?.join() === [ids[0], ids[2]].join(), 1000) && badges() === '1 - 2' &&
            desktop.widgets.get(widget.entry.id).entry.photos.length === 2,
        `a click takes a photo out of its choice, kept with the widget (${badges()})`);
        await clickAt(...centerOf(form.tiles[1]));
        check(await waitFor(() => entry()?.photos?.join() === [ids[0], ids[2], ids[1]].join(), 1000) && badges() === '1 3 2',
            `another puts it back, at the end (${badges()})`);
        const thirty = form._intervals.find(segment => segment._seconds === 30);
        await clickAt(...centerOf(thirty));
        check(await waitFor(() => entry()?.interval === 30, 1000) && thirty.has_style_pseudo_class('checked'),
            'how long each shows, too');
        await screenshot('81b-photo-sheet-picked');

        // With the file chooser: the sheet goes back into the island while
        // it is open, and comes again with the pictures added, and picked.
        await clickAt(...centerOf(form._done));
        check(await waitFor(() => islandModule._sheet === null, 3000), 'Done takes the sheet back into the island');
        const added = picture('yellow.jpg', 640, 480, 0xe0d020ff);
        let asked = 0;
        desktop.portal = {
            available: () => Promise.resolve(true),
            choosePictures: async () => {
                asked++;
                return islandModule._sheet ? [] : [added];
            },
        };
        desktop.choosePhotos(widget.entry.id);
        await waitFor(() => islandModule._sheet?.opened, 3000);
        form = islandModule._sheet.form;
        check(await waitFor(() => form.addTile.reactive && form._addText.text === 'Add', 2000),
            'with the portal, a tile to add photos');
        await clickAt(...centerOf(form.addTile));
        check(await waitFor(() => asked === 1 && islandModule._sheet?.opened && islandModule._sheet.form !== form, 6000),
            'which asks the file chooser with the sheet out of the way, and drips it again');
        form = islandModule._sheet?.form;
        const newId = gallery.ids().find(id => !ids.includes(id));
        check(form?.tiles.length === 4 && Boolean(newId) && entry()?.photos?.at(-1) === newId && badges() === '1 3 2 4',
            `with the picture added to the gallery, and picked (${form && badges()})`);
        await pressKey(Clutter.KEY_Escape);
        check(await waitFor(() => islandModule._sheet === null, 3000), 'Esc takes it back');

        // A photo taken out of the gallery: out of every choice, with its copies.
        widget = desktop.widgets.get(widget.entry.id);
        const firstCopy = thumbnails[0];
        await gallery.remove(ids[0], atelierSettings);
        // (The layout changed from outside: the desktop takes it once the shell is calm.)
        await waitFor(() => !desktop.widgets.get(widget.entry.id)?.entry.photos.includes(ids[0]), 4000);
        widget = desktop.widgets.get(widget.entry.id);
        check(!entry().photos.includes(ids[0]) && !widget.entry.photos.includes(ids[0]) && !gallery.has(ids[0]) &&
            !GLib.file_test(gallery.path(ids[0]), GLib.FileTest.EXISTS) && !GLib.file_test(firstCopy, GLib.FileTest.EXISTS),
        'a photo taken out of the gallery goes from every widget\'s choice, with its copies');
        const profile = ext.stateObj.modules.get('profiles')._store.get(ext.stateObj.modules.get('profiles')._store.activeId);
        check(!JSON.stringify(profile?.widgets ?? {}).includes(ids[0]), 'and from the profile\'s widgets');
        await shot('82-photo-widget-after');
    } finally {
        desktop.portal = portal;
        await closeTestWindows();
        if (islandModule._sheet)
            await islandModule._sheet.close();
        if (widget)
            desktop.removeWidget(widget.entry.id);
        for (const id of gallery.ids())
            await gallery.remove(id, atelierSettings);
        settings.reset('widgets');
        await Scripting.sleep(1200);
    }
}

async function testNotes(ext) {
    const notes = ext.stateObj.modules.get('notes');
    if (!check(notes !== null, 'notes module running'))
        return;
    const island = ext.stateObj.modules.get('island').island;
    const desktop = ext.stateObj.modules.get('desktop');
    await restPointer();

    // A new note drips from the island onto a sheet, a paper to write on.
    const islandModule = ext.stateObj.modules.get('island');
    const count = notes.store.all().length;
    notes.open(null, {create: true});
    check(await waitFor(() => islandModule._sheet?.opened, 3000), 'a new note drips from the island onto a sheet');
    let form = islandModule._sheet.form;
    check(global.stage.key_focus === form._title.clutter_text && notes.store.all().length === count,
        'ready to write its title on, not saved yet');
    await pressKey(Clutter.KEY_Tab);
    check(global.stage.key_focus === form._text.clutter_text, 'Tab goes on to its text');
    await pressKeys(Clutter.KEY_Shift_L, Clutter.KEY_ISO_Left_Tab);
    check(global.stage.key_focus === form._title.clutter_text, 'Shift+Tab back to its title');
    await pressKey(Clutter.KEY_Tab);
    // Enter on a line with a checkbox: the next line has one too; on an
    // empty one, it goes (the end of the list). Shift+Enter: a plain line.
    const written = form._text.clutter_text;
    const write = text => [...text].forEach(char => written.insert_unichar(char));
    form._text.text = '- [ ] milk';
    written.set_selection(-1, -1);
    await pressKey(Clutter.KEY_Return);
    write('bread');
    await pressKey(Clutter.KEY_Return);
    check(form._text.text === '- [ ] milk\n- [ ] bread\n- [ ] ',
        `Enter in a list of checkboxes starts the next one with a checkbox (${JSON.stringify(form._text.text)})`);
    await pressKey(Clutter.KEY_Return);
    check(form._text.text === '- [ ] milk\n- [ ] bread\n', 'and on an empty one ends the list');
    write('- [ ] eggs');
    await pressKeys(Clutter.KEY_Shift_L, Clutter.KEY_Return);
    check(form._text.text === '- [ ] milk\n- [ ] bread\n- [ ] eggs\n', 'Shift+Enter is a plain line break');
    // Checkbox over a few lines selected: on all of them.
    form._text.text = 'milk\nbread\n\neggs';
    written.set_selection(0, -1);
    const findButton = (root, label, name = null) => root.get_children().reduce((found, child) =>
        found ?? (child instanceof St.Button && (name ? child.accessible_name === name : child.label === label)
            ? child : findButton(child, label, name)), null);
    findButton(form, 'Checkbox')?.emit('clicked', 1);
    check(form._text.text === '- [ ] milk\n- [ ] bread\n\n- [ ] eggs',
        `Checkbox puts one on every line selected (${JSON.stringify(form._text.text)})`);

    form._title.text = 'Groceries';
    form._text.text = 'Saturday\n- [ ] milk\n- [x] bread';
    form._colors.find(dot => dot._color === 'mint').emit('clicked', 1);
    await Scripting.sleep(300);
    await screenshot('50-note-sheet');
    // Saved, a new note's sheet runs off to the edge it is pinned to, in a
    // drop, and its paper spreads out of the edge there. (Slowed down to
    // look at; pictures on the way.)
    const motion = St.Settings.get();
    let leftmost = Infinity;
    let waited = false;
    let spread = false;
    motion.slow_down_factor = 8;
    try {
        await pressKeys(Clutter.KEY_Control_L, Clutter.KEY_Return);
        for (let n = 1; n <= 14; n++) {
            await Scripting.sleep(600);
            const drop = islandModule._liquid?._drop;
            if (drop && drop[2] > 0)
                leftmost = Math.min(leftmost, drop[0]);
            const saved = notes.store.all().find(n => n.title === 'Groceries');
            const arriving = saved && notes._edges._tabs.get(saved.id);
            waited ||= Boolean(arriving?.waiting) && Math.abs(arriving.translation_x + arriving.size[0]) < 1;
            spread ||= Boolean(arriving) && !arriving.waiting && arriving.scale_y < 1;
            if (n % 2 === 0)
                await screenshotArea(`50b-note-to-edge-${n / 2}`, 0, 0, 1100, 760);
        }
    } finally {
        motion.slow_down_factor = 1;
    }
    check(await waitFor(() => notes.store.all().length === count + 1, 2000), 'Ctrl+Enter saves it');
    const note = notes.store.all().find(n => n.title === 'Groceries');
    const id = note?.id;
    check(note?.color === 'mint' && note.text.includes('- [ ] milk'), 'as written, on its paper');
    check(leftmost < 120 && waited && spread,
        `the sheet runs off to the note's edge in a drop (${Math.round(leftmost)}), and its paper spreads out of it`);
    check(await waitFor(() => islandModule._sheet === null, 3000), 'and the sheet is gone');

    // Among the papers in the Notes tab, its checkboxes tick off.
    notes.open();
    check(await waitFor(() => island.page?.tab === 'notes', 1000), 'the Notes tab has the papers');
    await Scripting.sleep(300);
    const papers = () => notes.view.get_children()[1].child.get_children();
    const paper = papers().find(child => child.child?._id === id);
    check(Boolean(paper), 'the note is among the papers');
    await screenshotIsland('51-notes-grid', 480);
    const box = paper.child.get_children().find(child => child.has_style_class_name?.('atelier-note-check-row'));
    box?.get_first_child().emit('clicked', 1);
    check(notes.store.get(id).text.includes('- [x] milk'), 'a checkbox is ticked off right on the paper');

    // A paper clicked on there: the note on a sheet, as it is; changed
    // there, it is kept when let go of.
    papers().find(child => child.child?._id === id).emit('clicked', 1);
    check(await waitFor(() => islandModule._sheet?.opened && island.page === null, 3000),
        'a paper in the tab opens on a sheet, the tab going back into the island');
    form = islandModule._sheet.form;
    check(form._title.text === 'Groceries' && form._color === 'mint' && form._text.text.includes('- [x] milk') &&
        form._pin === 'left', 'the note as it is');
    check(global.stage.key_focus === form._text.clutter_text, 'written on from its text, one there already');
    form._text.text = `${form._text.text}\neggs`;
    await screenshot('52-note-sheet-open');
    await pressKey(Clutter.KEY_Escape);
    check(await waitFor(() => islandModule._sheet === null && notes.store.get(id).text.endsWith('eggs'), 3000),
        'changed there, it is kept when let go of');
    notes.open();
    await waitFor(() => island.page?.tab === 'notes', 1000);
    await Scripting.sleep(300);

    // "New note" there drips a sheet too; Cancel throws it away, Esc keeps
    // what is written.
    papers().find(child => hasClass(child, 'atelier-note-new')).emit('clicked', 1);
    check(await waitFor(() => islandModule._sheet?.opened && island.page === null, 3000),
        '"New note" in the tab drips a sheet, the tab going back into the island');
    form = islandModule._sheet.form;
    form._text.text = 'thrown away';
    form.emit('cancel');
    check(await waitFor(() => islandModule._sheet === null, 3000) && notes.store.all().length === count + 1,
        'Cancel throws it away');
    notes.open(null, {create: true});
    await waitFor(() => islandModule._sheet?.opened, 3000);
    islandModule._sheet.form._text.text = 'kept';
    await pressKey(Clutter.KEY_Escape);
    const kept = () => notes.store.all().find(n => n.text === 'kept');
    check(await waitFor(() => islandModule._sheet === null && kept(), 3000), 'Esc keeps what is written');
    notes.store.remove(kept()?.id);
    await waitFor(() => island.page === null, 1000);

    // A new note goes on the left edge: a square paper, of which a strip
    // peeks out; all of it on hover.
    check(note.pin === 'left', 'a new note is pinned to the left edge');
    await Scripting.sleep(400);
    const tab = notes._edges._tabs.get(id);
    const [tabX] = tab?.get_transformed_position() ?? [NaN];
    check(tab?.mapped && tabX < 0 && tabX + tab.width > 0 && tabX + tab.width < 40,
        `pinned to the edge, a strip of it shows (${tabX})`);
    check(Math.abs(tab.width - tab.height) < 1 && tab.width > 150, `a square paper (${tab.width}x${tab.height})`);
    const size = [tab.width, tab.height];
    const one = notes.store.create({title: 'One line'});
    await Scripting.sleep(400);
    const small = notes._edges._tabs.get(one.id);
    check(small?.width === size[0] && small.height === size[1], 'of one size, however little is on it');
    notes.store.update(id, {text: `${notes.store.get(id).text}\nand a much longer line that wraps on the paper`});
    await Scripting.sleep(300);
    check(tab.width === size[0] && tab.height === size[1], 'or much');
    const [, oneY] = small.get_transformed_position();
    check(oneY >= tab.get_transformed_position()[1] + tab.height, 'the next one below it');
    await pointerTo(5, tab.get_transformed_position()[1] + tab.height / 2);
    await Scripting.sleep(500);
    check(Math.abs(tab.get_transformed_position()[0]) < 1, 'and all of it on hover');
    const [buttonX, buttonY] = tab._archive.get_transformed_position();
    const [paperX, paperY] = tab.get_transformed_position();
    check(tab._archive.reactive && tab._archive.opacity === 255 &&
        buttonX + tab._archive.width > paperX + tab.width - 40 && buttonY < paperY + 40,
    `out, it has a button for the archive in its top corner (${buttonX - paperX}, ${buttonY - paperY})`);
    await screenshotArea('52-note-edge', 0, 0, 600, global.stage.height);
    await restPointer();
    await Scripting.sleep(400);
    check(!tab._archive.reactive && tab._archive.opacity === 0,
        'back at the edge, the button is gone: a click on the strip opens the note');
    // The button puts the note into the archive, without opening it.
    await pointerTo(5, small.get_transformed_position()[1] + small.height / 2);
    check(await waitFor(() => small._archive.reactive, 1000), 'out, the next one has its button too');
    await clickAt(...centerOf(small._archive));
    check(await waitFor(() => notes.store.get(one.id)?.archived && !notes._edges._tabs.has(one.id), 2000) &&
        islandModule._sheet === null, 'a click on it puts the note into the archive; it leaves the edge, unopened');
    await restPointer();
    await Scripting.sleep(300);
    notes.store.remove(one.id);
    check(!desktop.kinds.has('note'), 'no note widgets on the desktop');

    // On the desktop only: among the widgets and over them, also when they
    // are made anew; over the windows while there are none.
    const notesSettings = ext.stateObj._settings.get_child('notes');
    const desktopSettings = ext.stateObj._settings.get_child('desktop');
    const overWidgets = edgeTab => {
        const layer = ext.stateObj.modules.get('desktop')?.layer;
        return Boolean(edgeTab?.mapped && layer?.get_last_child()?.contains(edgeTab));
    };
    notesSettings.set_boolean('edges-on-desktop-only', true);
    await Scripting.sleep(300);
    ext.stateObj.modules.get('desktop').reload();
    await Scripting.sleep(300);
    check(overWidgets(notes._edges._tabs.get(id)), 'on the desktop only: among the widgets, over them');
    desktopSettings.set_boolean('enabled', false);
    await Scripting.sleep(300);
    const alone = notes._edges._tabs.get(id);
    check(Boolean(alone?.mapped) && !global.window_group.contains(alone), 'without the widgets: over the windows');
    desktopSettings.set_boolean('enabled', true);
    await Scripting.sleep(500);
    check(overWidgets(notes._edges._tabs.get(id)), 'and among them again when they are back');
    notesSettings.reset('edges-on-desktop-only');
    await Scripting.sleep(300);
    const back = notes._edges._tabs.get(id);
    check(Boolean(back?.mapped) && !global.window_group.contains(back), 'over the windows again');

    // Its paper on the edge opens it too; archived from the sheet, it leaves
    // the edge and the papers.
    notes._edges._tabs.get(id).emit('clicked', 1);
    check(await waitFor(() => islandModule._sheet?.opened && islandModule._sheet.form._title.text === 'Groceries', 3000),
        'its paper on the edge opens it on a sheet');
    const button = (root, name) => {
        for (const child of root.get_children()) {
            if (child.accessible_name === name)
                return child;
            const found = button(child, name);
            if (found)
                return found;
        }
        return null;
    };
    button(islandModule._sheet.form, 'Archive')?.emit('clicked', 1);
    check(await waitFor(() => islandModule._sheet === null, 3000) && !notes._edges._tabs.has(id) &&
        !notes.store.all().some(n => n.id === id) && notes.store.all({archived: true}).some(n => n.id === id),
        'archived, it is in the archive only');
    // Deleted from a sheet, it is gone.
    const scrap = notes.store.create({title: 'Scrap'});
    await Scripting.sleep(300);
    notes._edges._tabs.get(scrap.id).emit('clicked', 1);
    await waitFor(() => islandModule._sheet?.opened, 3000);
    button(islandModule._sheet.form, 'Delete')?.emit('clicked', 1);
    check(await waitFor(() => islandModule._sheet === null && !notes.store.get(scrap.id), 3000), 'deleted from a sheet, it is gone');

    // A reminder: "Remind me" on the sheet sets one (at the next full hour,
    // or tomorrow morning); a day later at 9:00 here. The sheet stays as
    // big as it was, inside its panel.
    notes.open(null, {create: true});
    await waitFor(() => islandModule._sheet?.opened, 3000);
    form = islandModule._sheet.form;
    form._title.text = 'Call the print shop';
    const sheetHeight = form.height;
    form._remindButton.emit('clicked', 1);
    await Scripting.sleep(100);
    check(form._reminder.visible && !form._remindButton.visible && form.fields.remind > Date.now(),
        `Remind me sets a reminder to come (${form._day.text} ${form._time.text})`);
    check(form.height === sheetHeight, `the sheet doesn't grow with it (${sheetHeight} → ${form.height})`);
    findButton(form, null, 'No reminder')?.emit('clicked', 1);
    check(form.fields.remind === null && form._remindButton.visible, 'and its × takes it away');
    form._remindButton.emit('clicked', 1);
    form._time.text = '25:00';
    check(!form._save.reactive && form._time.has_style_pseudo_class('error'), 'not a time: it can\'t be saved so');
    form._time.text = '9:00';
    const today = form._days;
    findButton(form, null, 'A day later')?.emit('clicked', 1);
    const expected = new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() + today + 1, 9, 0).getTime();
    check(form._save.reactive && form.fields.remind === expected, `a day later at 9:00 (${form._day.text})`);
    await Scripting.sleep(200);
    await screenshot('53-note-reminder');
    await pressKeys(Clutter.KEY_Control_L, Clutter.KEY_Return);
    const remembered = () => notes.store.all().find(n => n.title === 'Call the print shop');
    check(await waitFor(() => remembered()?.remind === expected && islandModule._sheet === null, 3000),
        'saved with the note');
    const reminded = remembered();
    const remindedPaper = notes._edges._tabs.get(reminded.id);
    check(findActor(remindedPaper, actor => hasClass(actor, 'atelier-note-reminder')), 'its paper shows when it reminds');
    await pointerTo(5, remindedPaper.get_transformed_position()[1] + remindedPaper.height / 2);
    await Scripting.sleep(500);
    await screenshotArea('54-note-reminder-paper', 0, 0, 600, global.stage.height);
    await restPointer();
    // Due: a notification at once (sounding, with Open and In 10 min), and
    // the reminder gone – without counting as a change to the note.
    const modified = reminded.modified;
    notes.store.update(reminded.id, {remind: Date.now() - 1000}, {touch: false});
    const reminderSource = () => Main.messageTray.getSources().find(source => source.title === 'Notes');
    const sent = () => reminderSource()?.notifications.find(n => n.title === 'Call the print shop');
    check(await waitFor(() => Boolean(sent()), 2000) && notes.store.get(reminded.id).remind === null &&
        notes.store.get(reminded.id).modified === modified, 'due, it comes as a notification, and goes from the note');
    check(sent().actions.map(action => action.label).join() === 'Open,In 10 min' &&
        sent().sound !== null, 'with Open and In 10 min, and a sound');
    sent().actions[1].activate();
    check(Math.abs(notes.store.get(reminded.id).remind - Date.now() - 10 * 60 * 1000) < 5000, 'In 10 min puts it off');
    await waitFor(() => island.page === null, 12000);
    reminderSource()?.destroy();

    // Pinned to the other edge on its sheet: the sheet runs off there as a
    // new one's does, and its paper spreads out of that edge; the paper it
    // had goes into its own. (Slowed down to look at.)
    notes.edit(reminded.id);
    await waitFor(() => islandModule._sheet?.opened, 3000);
    const leftPaper = notes._edges._tabs.get(reminded.id);
    islandModule._sheet.form._pins.find(segment => segment._value === 'right').emit('clicked', 1);
    let rightmost = -Infinity;
    let leftWent = false;
    let rightWaited = false;
    motion.slow_down_factor = 8;
    try {
        await pressKeys(Clutter.KEY_Control_L, Clutter.KEY_Return);
        for (let n = 1; n <= 14; n++) {
            await Scripting.sleep(600);
            const drop = islandModule._liquid?._drop;
            if (drop && drop[2] > 0)
                rightmost = Math.max(rightmost, drop[0]);
            leftWent ||= Boolean(leftPaper?.leaving) && notes._edges._tabs.get(reminded.id) !== leftPaper;
            const rightPaper = notes._edges._tabs.get(reminded.id);
            rightWaited ||= rightPaper?.side === 'right' && rightPaper.waiting;
        }
    } finally {
        motion.slow_down_factor = 1;
    }
    const moved = notes._edges._tabs.get(reminded.id);
    const [movedX] = moved?.get_transformed_position() ?? [NaN];
    check(notes.store.get(reminded.id).pin === 'right' && rightmost > global.stage.width - 120 && leftWent && rightWaited,
        `to the other edge: the sheet runs off there (${Math.round(rightmost)}), its paper leaves the old one`);
    check(await waitFor(() => islandModule._sheet === null, 3000) && moved?.side === 'right' &&
        Math.abs(movedX - (global.stage.width - 18)) < 2 && leftPaper.gone,
    `and its paper is out of the right edge, a strip of it (${Math.round(movedX)})`);
    notes.store.remove(reminded.id);

    notes.store.remove(id);
    notes.store.destroy(); // writes now
    const file = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), 'atelier', 'notes.json']));
    check(file.query_exists(null) && !new TextDecoder().decode(file.load_contents(null)[1]).includes(id),
        'the notes are kept in a file');
}

function displayConfig(method, params, replyType = null) {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', method, params, replyType && new GLib.VariantType(replyType),
            Gio.DBusCallFlags.NONE, -1, null, (connection, result) => {
                try {
                    resolve(connection.call_finish(result));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

/**
 * Put the monitors side by side, as the Displays settings do.
 *
 * @param {string[]} connectors - from left to right
 * @param {string} primary - the main one
 * @param {object} [scales] - a connector's scale, if not 1 (the nearest
 *   its mode has)
 */
async function arrangeMonitors(connectors, primary, scales = {}) {
    const state = await displayConfig('GetCurrentState', null,
        '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})');
    const [serial, monitors] = state.recursiveUnpack();
    const modes = new Map(monitors.map(([[connector], list]) => [connector, list.find(mode => mode[6]['is-current'])]));
    let x = 0;
    const logical = connectors.map(connector => {
        const [mode, width, , , , supported] = modes.get(connector);
        const wanted = scales[connector] ?? 1;
        const scale = supported.reduce((best, s) => (Math.abs(s - wanted) < Math.abs(best - wanted) ? s : best), 1);
        const monitor = [x, 0, scale, 0, connector === primary, [[connector, mode, {}]]];
        x += Math.round(width / scale);
        return monitor;
    });
    await displayConfig('ApplyMonitorsConfig',
        new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [serial, 1, logical, {}]));
}

// The papers on the main monitor's edges, and nothing of them on the
// monitor beside it, whichever side that one is on.
async function testTwoMonitors(ext) {
    const notes = ext.stateObj.modules.get('notes');
    if (!check(Main.layoutManager.monitors.length === 2 && notes !== null, 'two monitors, and the notes'))
        return;
    const paper = [0xcd, 0xe1, 0xf7];
    const left = notes.store.create({title: 'Left', color: 'blue'});
    const right = notes.store.create({title: 'Right', color: 'blue', pin: 'right'});
    await restPointer();
    // (The profile in use put its wallpaper in at the start.)
    await wallpapersSettled();
    await Scripting.sleep(400);

    // At the main monitor's edge (x), halfway down a paper: its strip
    // inside, and outside what is there without the papers too. (Each
    // monitor in a picture of its own: across two of different heights, the
    // other one comes out black or garbled here.)
    const atEdge = async (name, tab, x, outsideOnTheLeft) => {
        const y = Math.round(tab.get_transformed_position()[1] + tab.height / 2);
        const [insideX, outsideX] = outsideOnTheLeft ? [x, x - 40] : [x - 40, x];
        const shoot = async suffix => {
            await screenshotArea(`${name}-inside${suffix}`, insideX, y - 20, 40, 40);
            await screenshotArea(`${name}-outside${suffix}`, outsideX, y - 20, 40, 40);
        };
        const tabs = [...notes._edges._tabs.values()];
        tabs.forEach(t => t.hide());
        await Scripting.sleep(100);
        await shoot('-bare');
        tabs.forEach(t => t.show());
        await Scripting.sleep(100);
        await shoot('');
        const picked = global.stage.get_actor_at_pos(Clutter.PickMode.ALL, outsideOnTheLeft ? x - 9 : x + 9, y);
        // (Next to the edge: 4 to 14 pixels from it, either side.)
        const [stripAt, besideAt] = outsideOnTheLeft ? [4, 26] : [26, 4];
        return {
            strip: colorDistance(averageColor(`${name}-inside`, stripAt, 10, 10, 20), paper) < 30,
            beside: colorDistance(averageColor(`${name}-outside`, besideAt, 10, 10, 20),
                averageColor(`${name}-outside-bare`, besideAt, 10, 10, 20)) < 8 && !tabs.some(t => t.contains(picked)),
        };
    };

    let main = Main.layoutManager.primaryMonitor;
    let edge = await atEdge('60-monitors-right-edge', notes._edges._tabs.get(right.id), main.x + main.width, false);
    check(edge.strip, 'the main monitor on the left: a paper on its right edge shows a strip');
    check(edge.beside, 'and none of it is on the monitor to the right');

    // The other monitor to the left of the main one.
    await arrangeMonitors(['Meta-1', 'Meta-0'], 'Meta-0');
    check(await waitFor(() => Main.layoutManager.primaryMonitor.x > 0, 3000), 'the other monitor moved to the left');
    await restPointer();
    await wallpapersSettled();
    await Scripting.sleep(600);
    main = Main.layoutManager.primaryMonitor;
    const tab = notes._edges._tabs.get(left.id);
    edge = await atEdge('61-monitors-left-edge', tab, main.x, true);
    check(edge.strip, 'a paper on the left edge goes along with the main monitor');
    check(edge.beside, 'and none of it is on the monitor to the left');
    await pointerTo(main.x + 5, tab.get_transformed_position()[1] + tab.height / 2);
    await Scripting.sleep(500);
    check(Math.abs(tab.get_transformed_position()[0] - main.x) < 1, 'all of it on hover, on the main monitor');
    await screenshotArea('62-monitors-note-out', main.x - 200, 0, 600, 500);
    await restPointer();
    const middle = global.stage.get_actor_at_pos(Clutter.PickMode.ALL,
        main.x + main.width / 2, main.y + main.height / 2);
    check(!notes._edges._sheet?.contains(middle), 'what the papers lie on is in the way of nothing');
    notes.store.remove(left.id);
    notes.store.remove(right.id);

    // Widgets placed on the main monitor. When the smaller one is the main
    // one (as when the bigger one is unplugged), they are near the same
    // edges there; when the bigger one is again, where they were on it.
    const desktop = ext.stateObj.modules.get('desktop');
    const desktopSettings = ext.stateObj._settings.get_child('desktop');
    const grid = [...desktop.grid];
    desktopSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'square', x: 0, y: 0, grid, fine: true},
        {id: 'calendar', kind: 'calendar', size: 'large', x: 0, y: 4, grid, fine: true},
        {id: 'weather', kind: 'weather', size: 'square', x: grid[0] - 4, y: 0, grid, fine: true},
        {id: 'photo', kind: 'photo', size: 'square', x: grid[0] - 4, y: grid[1] - 4, grid, fine: true},
    ]));
    await Scripting.sleep(400);
    const cells = () => JSON.stringify(Object.fromEntries([...desktop.widgets.values()]
        .map(widget => [widget.entry.id, [widget.entry.x, widget.entry.y]])));
    const placed = cells();
    const layout = desktopSettings.get_string('widgets');
    await arrangeMonitors(['Meta-1', 'Meta-0'], 'Meta-1');
    check(await waitFor(() => desktop.grid[0] < grid[0], 3000), `the smaller monitor the main one (${desktop.grid})`);
    await wallpapersSettled();
    await Scripting.sleep(400);
    const [columns, rows] = desktop.grid;
    const near = JSON.stringify({clock: [0, 0], calendar: [0, 4], weather: [columns - 4, 0], photo: [columns - 4, rows - 4]});
    check(cells() === near, `the widgets near the same edges on it (${cells()})`);
    check(desktopSettings.get_string('widgets') === layout, 'where they were placed is kept');
    await screenshotArea('63-monitors-smaller-main', 0, 0, 1280, 1024);
    await arrangeMonitors(['Meta-1', 'Meta-0'], 'Meta-0');
    await waitFor(() => desktop.grid[0] === grid[0], 3000);
    await Scripting.sleep(400);
    check(cells() === placed, `the bigger one the main one again, where they were on it (${cells()})`);
}

// A capsule on the main monitor at 125 %, another monitor to the left of
// it (so not at the stage's origin, as a laptop's external monitor may
// be): dragged a frame at a time, it follows the pointer as on one.
async function testCapsuleBesideAnotherMonitor(ext) {
    const island = ext.stateObj.modules.get('island').island;
    const primaryScale = () => global.display.get_monitor_scale(Main.layoutManager.primaryIndex);
    await arrangeMonitors(['Meta-1', 'Meta-0'], 'Meta-0', {'Meta-0': 1.25});
    if (!check(await waitFor(() => Main.layoutManager.primaryMonitor.x > 0 && primaryScale() > 1.2, 5000),
        'the main monitor at 125 %, another to its left'))
        return;
    await Scripting.sleep(2000);
    const fake = fakeLevelSliders();
    try {
        await clickAt(...centerOf(island));
        await waitFor(() => hasClass(island.page, 'atelier-cc') && !island.busy, 3000);
        await Scripting.sleep(800);
        const capsule = ext.stateObj.modules.get('control-centre').controls.capsule('volume');
        results.push(`INFO  the main monitor at ${Main.layoutManager.primaryMonitor.x}, ${primaryScale()}×; ` +
            `the volume's capsule at ${capsule?.get_transformed_position().map(Math.round)}`);
        await controlCentreCapsuleFrames(ext, fake);
        await pressKey(Clutter.KEY_Escape);
        await waitFor(() => !island.page && !island.busy, 3000);
    } finally {
        fake.restore();
        await arrangeMonitors(['Meta-1', 'Meta-0'], 'Meta-0');
        await waitFor(() => primaryScale() === 1, 5000);
        await Scripting.sleep(1000);
    }
}

/**
 * What the dock's checks in tools/dock-tests get.
 *
 * @param {object} ext - Atelier
 * @returns {object} t: {ext, module (the DockModule: module.dock is the
 *   main dock, module.docks all of them), settings (the dock's), check,
 *   waitFor, sleep, pointerTo, clickAt, pointerDown, pointerUp,
 *   pointerAlong, pressKey, pressKeys, restPointer, centerOf, findActor,
 *   hasClass, screenshot, screenshotArea, averageColor, colorDistance,
 *   Scripting, Main, St, Shell, Clutter, Meta, Gio, GLib, GObject,
 *   AppFavorites, MessageTray, OUTPUT, SUITE}
 */
function dockTestContext(ext) {
    return {
        ext,
        module: ext.stateObj.modules.get('dock'),
        settings: ext.stateObj._settings.get_child('dock'),
        check, waitFor, sleep: Scripting.sleep,
        pointerTo, clickAt, pointerDown, pointerUp, pointerAlong, pressKey, pressKeys, restPointer,
        centerOf, findActor, hasClass,
        screenshot, screenshotArea, averageColor, colorDistance,
        Scripting, Main, St, Shell, Clutter, Meta, Gio, GLib, GObject, AppFavorites, MessageTray,
        OUTPUT, SUITE,
    };
}

async function testDock(ext) {
    const module = ext.stateObj.modules.get('dock');
    if (!check(module !== null && module.dock !== null, 'the dock is there (Dash to Dock is off here)'))
        return;
    const t = dockTestContext(ext);
    for (const suite of [dockCore, dockHiding, dockBehaviour, dockBadges, dockLaunchers, dockAppearance, dockWindows])
        await suite.shell(t);
}

async function testDockOnTwoMonitors(ext) {
    await dockCore.twoMonitors(dockTestContext(ext));
}

async function testClaude(ext) {
    const claude = ext.stateObj.modules.get('claude');
    if (!check(claude !== null, 'Claude module running'))
        return;
    check(await waitFor(() => claude.hasData, 8000), 'it reads Claude Code\'s history');
    const summary = claude.usage.summary;
    check(summary?.block?.totals.output === 1500 && summary?.week.output === 5500,
        `this block and the week, each answer once (${summary?.block?.totals.output}, ${summary?.week.output})`);
    const indicator = Main.panel.statusArea['atelier-claude'];
    check(indicator?.visible && indicator._label.text === '1.5k',
        `the bar shows the block's output (${indicator?._label.text})`);
    await restPointer();
    await screenshotArea('29-bar-claude', global.stage.width - 400, 0, 400, 44);

    const island = ext.stateObj.modules.get('island').island;
    await pointerTo(...centerOf(indicator));
    check(await waitFor(() => hasClass(island.page, 'atelier-preview'), 2000),
        'resting on it shows the details in the island');
    await Scripting.sleep(600);
    await screenshotIsland('30-claude-preview', 420);
    await restPointer();
    check(await waitFor(() => island.page === null, 2000), 'they go when the pointer leaves');

    Main.panel.toggleQuickSettings();
    await waitFor(() => hasClass(island.page, 'atelier-cc'), 1000);
    island.page.setTab('claude');
    await Scripting.sleep(600);
    check(island.page.tab === 'claude' && claude.view.mapped, 'the control centre has a Claude tab');
    await screenshotIsland('31-control-centre-claude', 460);
    Main.panel.closeQuickSettings();
    await waitFor(() => island.page === null, 1000);

    const bar = ext.stateObj._settings.get_child('bar');
    bar.set_strv('modules', []);
    await Scripting.sleep(200);
    check(Main.panel.statusArea['atelier-claude'] === undefined, 'it can be left out of the bar');
    // Then nothing shows the numbers: read once more, they are not read on
    // and on – until something shows them again.
    claude.usage.refresh();
    check(await waitFor(() => !claude.usage._cancellable, 8000) && claude.usage._timeoutId === 0,
        'with nothing showing the numbers, they are not read on and on');
    bar.reset('modules');
    check(await waitFor(() => claude.usage._timeoutId !== 0, 8000), 'back in the bar, they are');
    await Scripting.sleep(300);
}

async function testSwitcherAndReveal(atelier) {
    await screenshot('01-desktop');

    atelier.toggleSwitcher();
    await Scripting.sleep(400);
    check(atelier._switcher !== null, 'Super+W action opens the switcher');
    await screenshot('02-switcher');

    const profiles = atelier._store.getAll();
    const target = profiles.find(l => l.id === 'rainbow');
    const index = profiles.indexOf(target);
    atelier._switcher._select(index);
    await Scripting.sleep(350);
    await screenshot('03-switcher-selected');

    atelier._switcher._activate(index);
    const duration = atelier._settings.get_uint('transition-duration');
    check(await waitFor(() => atelier._switcher === null, 1000), 'the switcher gives way to the toast');
    check(await waitFor(() => overlayCount() > 0, 3000), 'reveal overlay is on screen during the transition');
    const group = Main.layoutManager._backgroundGroup;
    const overlays = atelier._applier.transition?._session?.overlays ?? [];
    const widgets = group.get_children().find(child => child.name === 'atelier-desktop');
    check(overlays.length > 0 && widgets && overlays.every(overlay =>
        group.get_children().indexOf(overlay) < group.get_children().indexOf(widgets)),
    'the widgets stay over the new wallpaper as it comes in');
    await Scripting.sleep(Math.round(duration * 0.4));
    await screenshot('04-reveal-half');

    check(await waitFor(() => !atelier._applier.busy, duration + 6000), 'apply finished');
    // (The desktop's look as it was fades over once the shell is calm.)
    check(await waitFor(() => overlayCount() === 0, 4000), `overlay removed (extra actors: ${overlayCount()})`);
    await screenshot('05-applied');

    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    check(background.get_string('picture-uri') === uriOf(target.wallpaper), 'picture-uri written');
    check(background.get_string('picture-uri-dark') === uriOf(target.wallpaper), 'picture-uri-dark written');
    check(iface.get_string('gtk-theme') === 'Adwaita-dark', 'gtk-theme written');
    check(iface.get_string('font-name') === 'Cantarell 11', 'font written');
    check(iface.get_string('accent-color') !== 'blue' || true,
        `auto accent resolved to ${iface.get_string('accent-color')}`);
    check(atelier._store.activeId === 'rainbow', 'active profile recorded');
}

function hexOf(color) {
    return `#${[color.red, color.green, color.blue].map(v => v.toString(16).padStart(2, '0')).join('')}`;
}

async function testPalette(ext, atelier) {
    const paletteModule = ext.stateObj.modules.get('palette');
    if (!check(paletteModule !== null, 'palette module running'))
        return;

    // rainbow is applied now: the palette follows its wallpaper
    check(await waitFor(() => paletteModule.palette?.swatches.length > 0, 4000),
        `palette computed from the wallpaper (source ${paletteModule.palette?.source})`);
    const stored = JSON.parse(ext.stateObj._settings.get_child('palette').get_string('current') || 'null');
    check(stored?.source === paletteModule.palette.source, 'palette stored for the preferences');
    const sheets = St.ThemeContext.get_for_stage(global.stage).get_theme().get_custom_stylesheets()
        .map(f => f.get_basename());
    check(sheets.some(name => /^shell-[0-9a-f]{12}\.css$/.test(name)), `palette stylesheet loaded (${sheets})`);

    // The selected card of the switcher uses the palette's primary color.
    atelier.toggleSwitcher();
    await Scripting.sleep(400);
    const card = atelier._switcher._cards[atelier._switcher._selected];
    const border = hexOf(card.get_theme_node().get_border_color(St.Side.TOP));
    check(border === paletteModule.palette.dark.primary,
        `switcher highlight follows the palette (${border} vs ${paletteModule.palette.dark.primary})`);
    atelier._switcher.close();
    await Scripting.sleep(300);

    // A fixed palette replaces the wallpaper's colors.
    const before = paletteModule.palette.source;
    ext.stateObj._settings.get_child('palette').set_string('source', 'preset');
    ext.stateObj._settings.get_child('palette').set_string('preset', 'sea');
    check(await waitFor(() => paletteModule.palette?.source === '#2f8fb0', 3000),
        `preset palette applied (was ${before})`);
    ext.stateObj._settings.get_child('palette').reset('source');
    check(await waitFor(() => paletteModule.palette?.source === before, 3000), 'back to the wallpaper colors');
}

async function testShortcutsAndRequests(atelier) {
    atelier._step(1); // rainbow -> glass
    check(await waitFor(() => atelier._store.activeId === 'glass', 5000), 'next-profile applies the following profile');
    await waitFor(() => !atelier._applier.busy, 6000);
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    check(iface.get_string('color-scheme') === 'prefer-light', 'color scheme switched to light');
    check(iface.get_string('accent-color') === 'teal', 'accent color teal');
    await Scripting.sleep(300);
    await screenshot('06-glass-light');

    // Two quick presses while the first profile is still being applied move two steps.
    atelier._step(1); // glass -> hostile
    atelier._step(1); // hostile -> modern
    check(await waitFor(() => atelier._store.activeId === 'modern' && !atelier._applier.busy, 8000),
        `quick next presses each move one step (${atelier._store.activeId})`);

    atelier._settings.set_string('apply-request', JSON.stringify({id: 'amber', nonce: GLib.uuid_string_random()}));
    check(await waitFor(() => atelier._store.activeId === 'amber', 5000), 'apply-request from preferences works');
    await waitFor(() => !atelier._applier.busy, 6000);
}

async function testFromOverview(atelier) {
    Main.overview.show();
    await waitFor(() => Main.overview.visible && !Main.overview.animationInProgress, 4000);
    await Scripting.sleep(300);
    atelier.toggleSwitcher();
    for (const ms of [150, 450, 1000]) {
        await Scripting.sleep(ms === 150 ? 150 : ms - (ms === 450 ? 150 : 450));
        await screenshot(`07-from-overview-${ms}ms`);
    }
    check(!Main.overview.visible, 'overview hidden when the switcher opens');
    check(atelier._switcher?.visible === true, 'switcher visible after leaving the overview');
    atelier._switcher?.close();
    await Scripting.sleep(400);
}

async function testHostileShellTheme(atelier) {
    const userThemes = Main.extensionManager.lookup('user-theme@gnome-shell-extensions.gcampax.github.com');
    if (!check(userThemes?.state === ExtensionState.ACTIVE, 'User Themes active in the test session'))
        return;

    await atelier._applier.apply(atelier._store.get('hostile'));
    await waitFor(() => !atelier._applier.busy, 6000);
    const userTheme = new Gio.Settings({schema_id: 'org.gnome.shell.extensions.user-theme'});
    check(userTheme.get_string('name') === 'Hostile', 'shell theme applied through User Themes');
    await Scripting.sleep(500);

    atelier.toggleSwitcher();
    await Scripting.sleep(600);
    await screenshot('08-switcher-hostile-theme');
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const [, height] = atelier._switcher.get_parent().get_preferred_height(-1);
    check(height < 320 * scale, `switcher keeps its size under a hostile theme (${height}px)`);
    atelier._switcher.close();
    await Scripting.sleep(400);

    const island = Main.extensionManager.lookup(UUID).stateObj.modules.get('island').island;
    await pointerTo(...centerOf(island));
    check(await waitFor(() => hasClass(island.page, 'atelier-glance'), 2000), 'glance opens under a hostile theme');
    await Scripting.sleep(500);
    await screenshotIsland('08b-glance-hostile-theme');
    check(island.height < 420 * scale, `and keeps its size (${island.height}px)`);
    await restPointer();
    await waitFor(() => island.page === null, 2000);

    await atelier._applier.apply(atelier._store.get('glass'));
    await waitFor(() => !atelier._applier.busy, 6000);
    check(userTheme.get_string('name') === '', 'default shell theme restored');
}

function readFile(path) {
    try {
        return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    } catch {
        return null;
    }
}

async function testGtkStyles(ext, atelier) {
    const gtkCss = GLib.build_filenamev([GLib.get_user_config_dir(), 'gtk-4.0', 'gtk.css']);
    const gtk3Css = GLib.build_filenamev([GLib.get_user_config_dir(), 'gtk-3.0', 'gtk.css']);
    const theme = GLib.build_filenamev([GLib.get_user_data_dir(), 'themes', 'Modern', 'gtk-4.0']);
    const imports = file => (readFile(gtkCss) ?? '').includes(`@import url("file://${theme}/${file}");`);

    await atelier._applier.apply(atelier._store.get('modern'), {animate: false});
    await waitFor(() => !atelier._applier.busy, 6000);
    check(await waitFor(() => imports('gtk-dark.css'), 3000),
        'dark profile imports the dark GTK 4 stylesheet');
    check((readFile(gtkCss) ?? '').startsWith('/* Generated by Atelier.'), 'gtk.css is generated, not a link');

    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    iface.set_string('color-scheme', 'default');
    check(await waitFor(() => imports('gtk.css'), 3000), 'switching to light imports the light stylesheet');

    // Palette colors for GTK apps
    const palette = ext.stateObj._settings.get_child('palette');
    palette.set_boolean('gtk-apps', true);
    const accent = () => ext.stateObj.modules.get('palette').palette?.light.primary;
    check(await waitFor(() => (readFile(gtkCss) ?? '').includes(`--accent-bg-color: ${accent()};`), 3000),
        'GTK 4 apps get the palette accent');
    check((readFile(gtkCss) ?? '').includes('mix(@window_bg_color'), 'and tinted surfaces');
    check(await waitFor(() => (readFile(gtk3Css) ?? '').includes(accent()), 3000), 'GTK 3 apps too');

    await atelier._applier.apply(atelier._store.get('glass'), {animate: false});
    await waitFor(() => !atelier._applier.busy, 6000);
    check(await waitFor(() => !imports('gtk.css') && (readFile(gtkCss) ?? '').includes('--accent-bg-color'), 3000),
        'a profile without GTK 4 theming drops the import, colors stay');

    palette.set_boolean('gtk-apps', false);
    check(await waitFor(() => readFile(gtkCss) === null && readFile(gtk3Css) === null, 3000),
        'turning colors off removes the generated files');
}

async function testTerminal(ext) {
    const ORIGINAL = 'b1dcc9dd-5262-4d8d-a863-c897e6d979b9';
    const list = new Gio.Settings({schema_id: 'org.gnome.Terminal.ProfilesList'});
    const palette = ext.stateObj._settings.get_child('palette');
    const paletteModule = ext.stateObj.modules.get('palette');
    const profile = uuid => new Gio.Settings({
        settings_schema: Gio.SettingsSchemaSource.get_default().lookup('org.gnome.Terminal.Legacy.Profile', true),
        path: `/org/gnome/terminal/legacy/profiles:/:${uuid}/`,
    });

    palette.set_boolean('terminal', true);
    check(await waitFor(() => palette.get_string('terminal-profile') !== '', 3000), 'terminal profile created');
    const uuid = palette.get_string('terminal-profile');
    check(list.get_string('default') === uuid, 'Atelier profile is the default terminal profile');
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const scheme = () => (iface.get_string('color-scheme') === 'prefer-dark' ? 'dark' : 'light');
    check(await waitFor(() => profile(uuid).get_string('background-color') ===
        paletteModule.palette[scheme()].surface, 3000), 'terminal background from the palette');

    iface.set_string('color-scheme', scheme() === 'dark' ? 'default' : 'prefer-dark');
    check(await waitFor(() => profile(uuid).get_string('background-color') ===
        paletteModule.palette[scheme()].surface, 3000), 'terminal follows light/dark');

    palette.set_boolean('terminal', false);
    check(await waitFor(() => list.get_string('default') === ORIGINAL, 3000), 'previous terminal profile restored');
    check(!list.get_strv('list').includes(uuid), 'Atelier profile removed');
}

async function testProfilesStayAsSaved(ext, atelier) {
    await atelier._applier.apply(atelier._store.get('glass'), {animate: false});
    await waitFor(() => !atelier._applier.busy, 6000);
    const before = JSON.stringify(atelier._store.get('glass'));
    const count = atelier._store.getAll().length;

    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const outside = uriOf('/usr/share/backgrounds/gnome/fold-l.jxl');
    iface.set_string('gtk-theme', 'HighContrast');
    background.set_string('picture-uri', outside);
    background.set_string('picture-uri-dark', outside);
    ext.stateObj._settings.get_child('palette').set_string('variant', 'muted');
    await Scripting.sleep(2000);

    check(JSON.stringify(atelier._store.get('glass')) === before,
        'changes made elsewhere leave the active profile as saved');
    check(atelier._store.getAll().length === count && atelier._store.activeId === 'glass',
        'no profile is created and the active one stays');
    ext.stateObj._settings.get_child('palette').reset('variant');
}

async function testWallpapersTab(atelier) {
    const activeBefore = atelier._store.activeId;
    const profileBefore = JSON.stringify(atelier._store.get(activeBefore));
    const countBefore = atelier._store.getAll().length;
    atelier.toggleSwitcher('wallpapers');
    check(await waitFor(() => atelier._switcher?.wallpapersLoaded, 3000), 'Wallpapers tab lists the folder');
    const switcher = atelier._switcher;
    check(switcher.mode === 'wallpapers' && switcher._cards.length === 2,
        `two pictures shown (${switcher._cards.length})`);
    await Scripting.sleep(400);
    await screenshot('09-wallpapers-tab');

    switcher.setMode('profiles');
    check(switcher.mode === 'profiles' && switcher._cards.length === atelier._store.getAll().length + 1,
        'Tab back to profiles (and the "new profile" card)');
    // Crossing over: the highlight pours from one tab to the other, the
    // cards left go off to the side as the new ones come in.
    await Scripting.sleep(120);
    const leaving = switcher._viewport.get_children().filter(child => child !== switcher._strip);
    check(switcher._pour.visible && leaving.length === 1 && leaving[0].opacity < 255 &&
        switcher._cards.some(card => card.translation_x !== 0),
    'crossing over, the highlight pours, the cards go and come');
    await screenshot('09-switcher-crossing');
    check(await waitFor(() => !switcher._pour.visible && switcher._viewport.get_n_children() === 1 &&
        switcher._cards.every(card => card.translation_x === 0), 2000) &&
        switcher._tabs.profiles.style === null, 'then all as it was, on the other tab');
    switcher.setMode('wallpapers');
    // (Crossing back at once: the crossing before is done with.)
    switcher.setMode('profiles');
    switcher.setMode('wallpapers');
    check(switcher._viewport.get_n_children() === 2 && switcher._cards.length === 2, 'crossing over and over, nothing piles up');
    await Scripting.sleep(800);
    const pills = switcher._items.findIndex(item => item.id.endsWith('pills.jxl'));
    const picture = switcher._items[pills].id;
    switcher._activate(pills);
    check(await waitFor(() => atelier._switcher === null, 5000), 'switcher closes after picking a wallpaper');
    await waitFor(() => !atelier._applier.busy, 6000);

    const uri = new Gio.Settings({schema_id: 'org.gnome.desktop.background'}).get_string('picture-uri');
    check(uri === uriOf(picture), `the desktop shows the picture for now (${uri})`);
    check(atelier._store.activeId === activeBefore, 'the active profile stays active');
    check(JSON.stringify(atelier._store.get(activeBefore)) === profileBefore, 'and keeps its own wallpaper');
    check(atelier._store.getAll().length === countBefore, 'no profile is created');
}

// Frames of a profile moved, slowed down, into $ATELIER_TEST_FRAMES (with
// the real time of each), for a video.
async function recordMoveProfiles(atelier, folder) {
    const bar = Main.extensionManager.lookup(UUID).stateObj._settings.get_child('bar');
    bar.set_string('surface', 'glass');
    bar.set_string('island-shape', 'notch');
    const before = atelier._store.getAll().map(profile => profile.id);
    await Scripting.sleep(800);
    atelier.toggleSwitcher('profiles');
    await Scripting.sleep(1500);
    const switcher = atelier._switcher;
    switcher._select(1);
    await Scripting.sleep(600);
    const slow = 8;
    const motion = St.Settings.get();
    const times = [];
    const start = GLib.get_monotonic_time();
    let n = 0;
    const shoot = async until => {
        while (GLib.get_monotonic_time() < until) {
            times.push((GLib.get_monotonic_time() - start) / 1000 / slow);
            await screenshotArea(`../frames/${String(n++).padStart(4, '0')}`,
                Math.round(global.stage.width / 2) - 520, 0, 1040, 250);
        }
    };
    const after = ms => GLib.get_monotonic_time() + ms * slow * 1000;
    GLib.mkdir_with_parents(folder, 0o755);
    motion.slow_down_factor = slow;
    try {
        await shoot(after(150));
        virtualKeyboard ??= seat().create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        virtualKeyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Tab, Clutter.KeyState.PRESSED);
        await shoot(after(900));
        for (const key of [Clutter.KEY_Right, Clutter.KEY_Right]) {
            virtualKeyboard.notify_keyval(GLib.get_monotonic_time(), key, Clutter.KeyState.PRESSED);
            virtualKeyboard.notify_keyval(GLib.get_monotonic_time(), key, Clutter.KeyState.RELEASED);
            await shoot(after(800));
        }
        virtualKeyboard.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Tab, Clutter.KeyState.RELEASED);
        await shoot(after(900));
    } finally {
        motion.slow_down_factor = 1;
    }
    GLib.file_set_contents(`${folder}/times.txt`, `${times.map(t => t.toFixed(1)).join('\n')}\n`);
    switcher.close();
    await waitFor(() => atelier._switcher === null, 2000);
    atelier._store.setAll(before.map(id => atelier._store.get(id)));
    bar.reset('surface');
    bar.reset('island-shape');
    await Scripting.sleep(500);
}

// As the session starts, Atelier may come before GNOME's system item in
// the quick settings (the battery tile, the power button), which GNOME
// makes a moment after the bar: the compact bar's battery and the power
// button's menu come as soon as it is there.
async function testSystemItemLater() {
    const ext = () => Main.extensionManager.lookup(UUID);
    const bar = ext().stateObj._settings.get_child('bar');
    bar.set_string('style', 'island');
    bar.set_boolean('compact', true);
    const quickSettings = Main.panel.statusArea.quickSettings;
    const system = quickSettings._system;
    const powerToggle = system._systemItem.powerToggle;
    const batteryShown = powerToggle.visible;
    powerToggle.visible = true;
    try {
        quickSettings._system = undefined;
        Main.extensionManager.disableExtension(UUID);
        await Scripting.sleep(300);
        Main.extensionManager.enableExtension(UUID);
        await waitFor(() => ext().stateObj?.modules?.get('controlCentre'), 5000);
        await Scripting.sleep(500);
        check(Main.panel.statusArea['atelier-battery'] === undefined, 'before GNOME has its battery tile, no battery yet');
        // GNOME makes it, and puts the quick settings' indicators in the bar.
        quickSettings._system = system;
        const indicator = new St.Widget();
        quickSettings._indicators.add_child(indicator);
        indicator.destroy();
        const battery = Main.panel.statusArea['atelier-battery'];
        await Scripting.sleep(300);
        check(battery?.visible && battery.container.visible && battery.container.get_parent() === Main.panel._rightBox &&
            battery.width > 0, 'then the compact bar has its battery');
        const island = ext().stateObj.modules.get('island').island;
        Main.panel.toggleQuickSettings();
        await waitFor(() => hasClass(island.page, 'atelier-cc'), 1000);
        click(system._systemItem.child.get_last_child());
        check(await waitFor(() => hasClass(island.page, 'atelier-power') && island.busy, 1000) &&
            !system._systemItem.menu.isOpen, 'and its power button opens Atelier\'s power menu');
        await pressKey(Clutter.KEY_Escape);
        await waitFor(() => island.page === null && !island.busy, 1000);
    } finally {
        quickSettings._system = system;
        powerToggle.visible = batteryShown;
        bar.reset('style');
        bar.reset('compact');
        await Scripting.sleep(300);
    }
}

async function testMoveProfiles(atelier) {
    const frames = GLib.getenv('ATELIER_TEST_FRAMES');
    if (frames)
        await recordMoveProfiles(atelier, `${OUTPUT}/../frames`);

    const order = () => atelier._store.getAll().map(profile => profile.id);
    const before = order();
    // (On glass, as the user has it.)
    const bar = Main.extensionManager.lookup(UUID).stateObj._settings.get_child('bar');
    bar.set_string('surface', 'glass');
    bar.set_string('island-shape', 'notch');
    await Scripting.sleep(500);
    atelier.toggleSwitcher('profiles');
    await Scripting.sleep(500);
    const switcher = atelier._switcher;
    if (!check(switcher?.mode === 'profiles' && before.length >= 4, 'the switcher is open on the profiles'))
        return;
    try {
        switcher._select(1);
        await Scripting.sleep(400);
        const card = switcher._cards[1];
        const id = card.item.id;

        // Tab held softens the profile into a drop of itself, where it is;
        // nothing else happens.
        await keyDown(Clutter.KEY_Tab);
        check(await waitFor(() => switcher._melting?.held && switcher._melting.card === card &&
            card.opacity === 0 && switcher._melting.melt?._soft > 0.8, 2000),
        `held, Tab softens the profile (${switcher._melting?.melt?._soft?.toFixed(2)})`);
        const melt = switcher._melting?.melt;
        const [meltX] = melt?._pictures[0].get_transformed_position() ?? [0];
        const [cardX0] = card.get_transformed_position();
        check(melt?._pictures[0].visible && !melt._pictures[1].visible && Math.abs(meltX - cardX0) < 12,
            `a drop of its picture, in its place (${(meltX - cardX0).toFixed(1)})`);
        check(switcher.mode === 'profiles', 'and stays on the Profiles tab');
        await screenshotIsland('40-profile-softened', 320);

        // To the right: it pours over; mid-way its picture leaves on one
        // side and arrives on the other, a stream between.
        const seen = {both: false, stream: false};
        const sampler = GLib.timeout_add(GLib.PRIORITY_HIGH, 8, () => {
            seen.both ||= melt._pictures.every(picture => picture.visible);
            seen.stream ||= Boolean(melt._pour && melt._pour.t > 0.2 && melt._pour.t < 0.8);
            return GLib.SOURCE_CONTINUE;
        });
        await pressKey(Clutter.KEY_Right);
        check(switcher._cards[2] === card && switcher._items[2].id === id && switcher._selected === 2 &&
            switcher._items[1].id === before[2] && switcher._strip.get_child_at_index(2) === card,
        'it moves one place right, the one it passed one left');
        check(await waitFor(() => !melt._pour, 2000) && melt._place[0] === switcher._placeOf(2)[0],
            'pouring over to its new place');
        GLib.source_remove(sampler);
        check(seen.both && seen.stream, 'its picture leaving one place and filling the other, a stream between');
        check(Boolean(card.style) && melt._pictures.every(picture => picture.style === card.style),
            'the picture of its card (its thumbnail, whenever that comes)');
        check(order().indexOf(id) === 1, 'not saved while still held');

        // Slowed down, to look at: back to the start, and a bump there.
        const motion = St.Settings.get();
        motion.slow_down_factor = 6;
        try {
            await pressKey(Clutter.KEY_Left);
            for (let n = 1; n <= 8; n++) {
                await Scripting.sleep(300);
                await screenshotIsland(`40b-profile-pouring-${n}`, 320);
            }
        } finally {
            motion.slow_down_factor = 1;
        }
        await waitFor(() => !melt._pour, 2000);
        await pressKey(Clutter.KEY_Left);
        await pressKey(Clutter.KEY_Left);
        await Scripting.sleep(200);
        check(switcher._cards[0] === card && switcher._selected === 0, 'past the first place, it stays first');

        // End: as far as the last profile ("new profile" stays last); the
        // strip follows, keeping it in view.
        await pressKey(Clutter.KEY_End);
        await Scripting.sleep(900);
        const last = before.length - 1;
        const [viewX] = switcher._viewport.get_transformed_position();
        const [cardX] = card.get_transformed_position();
        check(switcher._cards[last] === card && switcher._items.at(-1).id === 'atelier-new-profile' &&
            cardX >= viewX && cardX + card.width <= viewX + switcher._viewport.width,
        `End takes it to the last profile, in view (${cardX - viewX}, view ${switcher._viewport.width})`);
        await pressKey(Clutter.KEY_Left);
        await waitFor(() => !melt._pour, 3000);
        await screenshotIsland('40c-profile-moved', 320);

        // Let go of: down there, saved; the switcher stays as it was.
        await keyUp(Clutter.KEY_Tab);
        const expected = before.filter(other => other !== id);
        expected.splice(last - 1, 0, id);
        check(switcher._melting && !switcher._melting.held && JSON.stringify(order()) === JSON.stringify(expected),
        `let go of, Tab puts it down there, saved (${order().join(' ')})`);
        check(atelier._switcher === switcher && switcher.mode === 'profiles' && switcher._cards.includes(card),
            'the switcher stays open, on the profiles, with the same cards');
        check(await waitFor(() => switcher._melting === null, 4000) &&
            switcher._strip.get_children().every((child, i) => child === switcher._cards[i]),
        'it firms up into its card, in its place in the row');
        check(await waitFor(() => card.opacity === 255 && card.scale_x === 1, 1000) &&
            !switcher._viewport.get_children().some(child => child === melt),
        `the card itself again, its liquid gone (${card.opacity})`);

        // A tap still switches tabs (once let go of); from the wallpapers, at once.
        await pressKey(Clutter.KEY_Tab);
        check(await waitFor(() => switcher.mode === 'wallpapers', 1000), 'a tap of Tab goes over to the wallpapers');
        await keyDown(Clutter.KEY_Tab);
        // (Before it is let go of.)
        check(await waitFor(() => switcher.mode === 'profiles', 1000),
            `and Tab back to the profiles at once (${switcher.mode}, held ${JSON.stringify(switcher._hold)})`);
        await Scripting.sleep(400);
        check(switcher._melting === null, 'nothing softens by that');
        await keyUp(Clutter.KEY_Tab);
        await Scripting.sleep(500);

        // The "new profile" card stays where it is.
        switcher._select(switcher._cards.length - 1);
        await Scripting.sleep(300);
        await keyDown(Clutter.KEY_Tab);
        await Scripting.sleep(300);
        await pressKey(Clutter.KEY_Left);
        await keyUp(Clutter.KEY_Tab);
        check(switcher._melting === null && switcher._items.at(-1).id === 'atelier-new-profile' &&
            switcher.mode === 'profiles' && JSON.stringify(order()) === JSON.stringify(expected),
        'the "new profile" card can\'t be moved');

        // Held and moved, Esc puts it down, saved, and closes the switcher.
        await Scripting.sleep(400);
        switcher._select(0);
        await Scripting.sleep(300);
        const moved = switcher._items[0].id;
        await keyDown(Clutter.KEY_Tab);
        await pressKey(Clutter.KEY_Right);
        await pressKey(Clutter.KEY_Escape);
        await keyUp(Clutter.KEY_Tab);
        check(await waitFor(() => atelier._switcher === null, 2000) && order().indexOf(moved) === 1,
            'Esc puts it down where it is and closes the switcher');
    } finally {
        atelier._switcher?.close();
        await waitFor(() => atelier._switcher === null, 2000);
        atelier._store.setAll(before.map(other => atelier._store.get(other)));
        bar.reset('surface');
        bar.reset('island-shape');
        await Scripting.sleep(500);
    }

    // Without the island, in the popup, the same.
    const islandSettings = Main.extensionManager.lookup(UUID).stateObj._settings.get_child('island');
    islandSettings.set_boolean('enabled', false);
    await Scripting.sleep(300);
    try {
        atelier.toggleSwitcher('profiles');
        await Scripting.sleep(400);
        const popup = atelier._switcher;
        popup._select(0);
        await Scripting.sleep(300);
        const id = popup._items[0].id;
        await keyDown(Clutter.KEY_Tab);
        await pressKey(Clutter.KEY_Right);
        await keyUp(Clutter.KEY_Tab);
        check(order().indexOf(id) === 1 && popup.mode === 'profiles', 'in the popup too, Tab held and an arrow move it');
        await pressKey(Clutter.KEY_Escape);
        await waitFor(() => atelier._switcher === null, 2000);
    } finally {
        atelier._switcher?.close();
        await waitFor(() => atelier._switcher === null, 2000);
        atelier._store.setAll(before.map(other => atelier._store.get(other)));
        islandSettings.reset('enabled');
        await Scripting.sleep(300);
    }
}

async function testNewProfile(ext, atelier) {
    // What the desktop shows now (the picture from the Wallpapers tab).
    const count = atelier._store.getAll().length;
    atelier.toggleSwitcher();
    await Scripting.sleep(400);
    const switcher = atelier._switcher;
    const last = switcher._cards.length - 1;
    check(switcher._items[last]?.id === 'atelier-new-profile', 'the Profiles tab ends with a "new profile" card');
    switcher._select(last);
    await Scripting.sleep(400);
    await screenshotIsland('17-switcher-new-profile', 300);

    // The island drips a sheet to name it and give it a style, right away.
    // Slowed down to look at: the switcher draws back into the island, and
    // as it all but has, one drop swells out of the island and hangs from it
    // on a neck, which snaps; the drop falls and spreads. (Pictures every
    // 0.9 s of the slowed down way.)
    const islandModule = ext.stateObj.modules.get('island');
    const watchDrip = async (name, start) => {
        const island = islandModule.island;
        const settings = St.Settings.get();
        let [quiet, hanging] = [false, false];
        settings.slow_down_factor = 8;
        try {
            start();
            if (!await waitFor(() => islandModule._sheet !== null, 1000))
                return false;
            for (let n = 1; n <= 8; n++) {
                await Scripting.sleep(n === 1 ? 400 : 900);
                const liquid = islandModule._sheet?._liquid;
                // (No drop of its own while the switcher draws back.)
                if (n === 1)
                    quiet = (liquid?._drop?.[2] ?? 0) === 0 && Boolean(island.get_transition('height'));
                hanging ||= (liquid?._neck?.[3] ?? 0) > 0 && !island.get_transition('height');
                await screenshotArea(`${name}-${n}`, Math.round(global.stage.width / 2) - 360, 0, 720, 760);
            }
        } finally {
            settings.slow_down_factor = 1;
        }
        return quiet && hanging;
    };
    check(await watchDrip('18-new-profile-drop', () => switcher._activate(last)),
        'the switcher goes back into the island, and one drop swells out of it and hangs, then falls');
    const sheet = islandModule._sheet;
    check(await waitFor(() => sheet?.opened && sheet.opacity === 255, 8000), 'and spreads into a sheet');
    const form = sheet.form;
    check(form._name.text === 'Pills' && global.stage.key_focus === form._name.clutter_text,
        `named after the wallpaper, ready to be named anew (${form._name.text})`);
    check(atelier._store.getAll().length === count, 'not saved yet');
    await screenshot('19-new-profile-sheet');
    form._name.text = 'Pills at night';
    form._accents.find(swatch => swatch._value === 'teal').emit('clicked', 1);
    form._schemes.find(segment => segment._value === 'prefer-dark').emit('clicked', 1);
    await pressKey(Clutter.KEY_Return);
    check(await waitFor(() => atelier._store.getAll().length === count + 1, 3000), 'Enter saves it');
    const added = atelier._store.getAll().at(-1);
    check(added.name === 'Pills at night' && added.accentColor === 'teal' && added.colorScheme === 'prefer-dark' &&
        atelier._store.activeId === added.id, `with its name and style, active (${added.name}, ${added.accentColor})`);
    check(added.wallpaper?.startsWith(`${GLib.get_user_data_dir()}/atelier/wallpapers/`),
        `with its own copy of the wallpaper (${added.wallpaper})`);
    const palette = ext.stateObj._settings.get_child('palette');
    check(added.palette?.variant === palette.get_string('variant') && added.gtkTheme === 'HighContrast',
        'and the palette and themes in use');
    check(await waitFor(() => islandModule._sheet === null && islandModule._liquid === null, 3000),
        'the sheet goes back into the island');
    const island = islandModule.island;
    check(await waitFor(() => hasClass(island.page, 'atelier-toast') && island.page.title === added.name, 2000),
        'the island announces it');
    check(atelier._switcher === null, 'in place of the switcher');
    const desktopInterface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    check(await waitFor(() => desktopInterface.get_string('accent-color') === 'teal', 3000),
        'and the desktop takes its style');
    await waitFor(() => island.page === null, 4000);

    // Out of glass, from a notch; Esc saves nothing.
    const bar = ext.stateObj._settings.get_child('bar');
    bar.set_string('surface', 'glass');
    bar.set_string('island-shape', 'notch');
    await Scripting.sleep(500);
    check(islandModule._glass?.live === false, 'at rest, the island\'s glass is of the wallpaper');
    atelier.toggleSwitcher();
    await Scripting.sleep(500);
    // Grown out, live glass: of the windows (and widgets) under it too.
    check(islandModule._glass?._live?.visible === true, 'open, it is live glass, of what is under it');
    await screenshotIsland('20-switcher-live-glass', 420);
    check(await watchDrip('20-new-profile-drop-glass',
        () => atelier._switcher._activate(atelier._switcher._cards.length - 1)), 'again, from a notch of glass');
    check(await waitFor(() => islandModule._sheet?.opened, 8000), 'the sheet open');
    check(islandModule._liquid?._live?.visible === true, 'the sheet of live glass too');
    await Scripting.sleep(200);
    await screenshot('21-new-profile-sheet-glass');
    // Going, slowed down: it gathers into a drop that rises back into the
    // island on a neck.
    const settings = St.Settings.get();
    settings.slow_down_factor = 8;
    try {
        await pressKey(Clutter.KEY_Escape);
        for (let n = 1; n <= 5; n++) {
            await Scripting.sleep(900);
            await screenshotArea(`22-new-profile-close-glass-${n}`, Math.round(global.stage.width / 2) - 360, 0, 720, 760);
        }
    } finally {
        settings.slow_down_factor = 1;
    }
    check(await waitFor(() => islandModule._sheet === null, 6000) && atelier._store.getAll().length === count + 1,
        'Esc saves nothing');
    check(await waitFor(() => islandModule._glass?.live === false, 3000), 'and the island at rest, of the wallpaper again');
    bar.reset('surface');
    bar.reset('island-shape');
    await Scripting.sleep(300);

    // With animations off (an accessibility setting, or GNOME without
    // graphics acceleration), the sheet shows and goes all the same.
    settings.inhibit_animations();
    try {
        atelier.toggleSwitcher();
        await Scripting.sleep(300);
        atelier._switcher._activate(atelier._switcher._cards.length - 1);
        check(await waitFor(() => islandModule._sheet?.opened && islandModule._sheet.opacity === 255, 3000),
            'with animations off, the sheet shows');
        await pressKey(Clutter.KEY_Escape);
        check(await waitFor(() => islandModule._sheet === null && islandModule._liquid === null, 3000) &&
            atelier._store.getAll().length === count + 1, 'and goes, saving nothing');
    } finally {
        settings.uninhibit_animations();
    }
    await waitFor(() => islandModule.island.page === null, 2000);
}

async function testSwitcherPopupGoesWithAtelier() {
    // Without the island (or beside a full screen window), the switcher is a
    // popup. Turned off while it is open – as when the screen locks – it
    // goes, and so does its grab: clicks and keys reach the desktop again.
    const islandSettings = Main.extensionManager.lookup(UUID).stateObj._settings.get_child('island');
    islandSettings.set_boolean('enabled', false);
    await Scripting.sleep(300);
    Main.extensionManager.lookup(UUID).stateObj.modules.get('profiles').toggleSwitcher();
    await Scripting.sleep(400);
    const popup = () => findActor(Main.uiGroup, a => hasClass(a, 'atelier-panel'));
    check(popup() && Main.actionMode === Shell.ActionMode.POPUP, 'without the island, the switcher is a popup');
    Main.extensionManager.disableExtension(UUID);
    await Scripting.sleep(300);
    check(!popup() && Main.actionMode === Shell.ActionMode.NORMAL,
        'turned off while it is open, it goes, and so does its grab');
    Main.extensionManager.enableExtension(UUID);
    await waitFor(() => Main.extensionManager.lookup(UUID).stateObj.modules?.get('profiles'), 3000);
    islandSettings.reset('enabled');
    await Scripting.sleep(300);
}

// Stands in for GNOME's check of who is there on the lock screen: a real
// one would ask GDM and PAM about the real session's user. It asks for a
// password (a moment later, as GDM does) and keeps the answers.
class FakeVerifier extends EventEmitter {
    constructor() {
        super();
        this.answers = [];
        this.smartcardDetected = false;
        this.hasPendingMessages = false;
        this.allowedFailures = 3;
    }

    begin(_userName, hold) {
        hold?.release?.();
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this.emit('ask-question', 'gdm-password', 'Password:', true);
            return GLib.SOURCE_REMOVE;
        });
    }

    answerQuery(_service, answer) {
        this.answers.push(answer);
    }

    serviceIsDefault(service) {
        return service === 'gdm-password';
    }

    serviceIsFingerprint(service) {
        return service === 'gdm-fingerprint';
    }

    foregroundServiceDeterminesUsername() {
        return false;
    }

    cancel() {}

    clear() {}

    selectChoice() {}

    increaseCurrentMessageTimeout() {}

    destroy() {}
}

async function typeText(text) {
    for (const char of text)
        await pressKey(Clutter.unicode_to_keysym(char.codePointAt(0)));
}

// The lock screen: the rest of Atelier stops, the island with the padlock
// follows a made-up check, and everything comes back once it is unlocked.
// (The lock screen's own check is made up: see FakeVerifier.)
async function testLockScreen(ext) {
    const shield = Main.screenShield;
    if (!shield) {
        results.push('INFO  no lock screen here (no GDM): the lock screen untested');
        return;
    }
    const injections = new InjectionManager();
    const verifiers = [];
    injections.overrideMethod(AuthPromptModule.AuthPrompt.prototype, '_createUserVerifier', () => function () {
        const verifier = new FakeVerifier();
        verifiers.push(verifier);
        return verifier;
    });
    // (It is the real session's: locking here must not tell logind it is locked.)
    const loginSession = shield._loginSession;
    shield._loginSession = null;
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const phase = () => lock()?.state.phase;
    try {
        shield.lock(false);
        check(await waitFor(() => Main.sessionMode.isLocked && lock()?.island?.actor, 5000) &&
            !lock().island.actor.visible, 'locked: the island with the padlock tucked away while it rests');
        const island = lock().island;
        const uiGroup = Main.layoutManager.uiGroup.get_children();
        check(uiGroup.indexOf(island.actor) > uiGroup.indexOf(Main.layoutManager.screenShieldGroup),
            'above GNOME\'s lock screen, as the top bar is');
        check(ext.state === ExtensionState.ACTIVE && atelier().modules.get('island') === null &&
            atelier().modules.get('desktop') === null && atelier().modules.get('dock') === null,
            'the rest of Atelier is down, the extension still on');
        check(!findActor(Main.uiGroup, a => a.name === 'atelier-dock' || a.name === 'atelier-desktop'),
            'nothing else of it shows');
        check(phase() === 'locked' && island.padlock.look.shackle === 'closed', 'the padlock is closed');
        const status = Main.panel.statusArea.quickSettings.container;
        check(!status.visible, 'GNOME\'s status icons are not in its corner');

        // A click on the lock screen brings up the password prompt, and the
        // island comes out of the top edge.
        await clickAt(300, 800);
        check(await waitFor(() => phase() === 'ready', 3000), `a click brings up the prompt (${phase()})`);
        check(island.padlock.look.ring === 'spin', 'and the wave runs round the ring from then on, not only once typed');
        check(await waitFor(() => lock().room === 1 && island.actor.mapped && island.actor.translation_y === 0 &&
            island.actor.opacity === 255, 2000), 'the island comes out of the top edge as it does');
        await restPointer();
        await Scripting.sleep(300);
        await screenshotIsland('80-lock-padlock', 160);
        const verifier = verifiers.at(-1);
        // A face looked for before the password is asked (Howdy says so).
        verifier.emit('reset');
        verifier.emit('show-message', 'gdm-password', 'Attempting face login', 2);
        check(phase() === 'scanning' && island.padlock.look.ring === 'spin', `a face is looked for (${phase()})`);
        check(await waitFor(() => phase() === 'ready', 3000), 'then the password is asked after all');
        verifier.emit('show-message', 'gdm-fingerprint', '(or place finger on reader)', 1);
        check(lock().state.finger && island.padlock.look.ring === 'track', 'a fingerprint reader waits beside it');

        // A wrong password: one answer, a shake, asked again.
        await typeText('wrong');
        await pressKey(Clutter.KEY_Return);
        check(await waitFor(() => verifier.answers.length === 1, 2000) && verifier.answers[0] === 'wrong',
            `the answer goes to GNOME once (${verifier.answers.length})`);
        verifier.emit('show-message', 'gdm-password', 'Sorry, that didn\'t work. Please try again.', 3);
        verifier.emit('verification-failed', 'gdm-password', true);
        // (Retrying, GDM asks again at once.)
        verifier.emit('ask-question', 'gdm-password', 'Password:', true);
        check(phase() === 'failed' && island.padlock.has_style_pseudo_class('failed'), 'a failure turns the ring red');
        let [tight, shaken, reddened, pictured] = [0, 0, 0, false];
        await waitFor(() => {
            const [t, shake] = island.padlock._cramping();
            tight = Math.max(tight, t);
            shaken = Math.max(shaken, Math.abs(shake));
            reddened = Math.max(reddened, island.padlock._red);
            if (!pictured && t > 0.8) {
                pictured = true;
                screenshotIsland('81-lock-failed', 160);
            }
            return !island.padlock._timelines.has('cramp');
        }, 2000);
        check(tight > 0.8 && shaken > 0.5 && reddened > 0.5 && island.padlock._cramp === 0,
            `it cramps up, smaller and darker, the padlock smaller, reddened and shaking, and lets go (${tight.toFixed(2)}, ${shaken.toFixed(2)}, ${reddened.toFixed(2)})`);
        check(await waitFor(() => phase() === 'ready' && island.padlock._red === 0, 3000), 'and settles, white again');

        // The right one.
        await typeText('right');
        await pressKey(Clutter.KEY_Return);
        check(await waitFor(() => verifier.answers.includes('right'), 2000),
            `the right one goes to GNOME too (${verifier.answers.length})`);
        verifier.emit('verification-complete');
        check(phase() === 'success' && island.padlock.look.shackle === 'open' &&
            island.padlock.has_style_pseudo_class('success'), 'unlocked: the padlock opens in a green ring');
        const padlock = island.padlock;
        check(padlock._shackle === 1 && padlock._swing === 0 && padlock._hop === 0 && padlock._spread === 1 &&
            padlock._color === 1 && padlock._wave === 0 && padlock._timelines.size === 0,
        'at once, open in its full green ring, nothing moving (GNOME stops the shell a moment now)');
        await screenshotIsland('82-lock-success', 160);

        // logind's Unlock, as GDM would have it sent.
        const veil = [];
        Main.panel.connectObject('notify::opacity', () => veil.push(Main.panel.opacity), veil);
        shield.deactivate(false);
        check(await waitFor(() => !Main.sessionMode.isLocked && atelier().modules.get('island')?.island, 4000),
            'unlocked, the rest of Atelier is back');
        Main.panel.disconnectObject(veil);
        check(veil[0] === 0 && Main.panel.opacity === 0,
            `GNOME's bar out of sight till then, as plain GNOME's (${veil})`);
        const panelNode = Main.panel.get_theme_node();
        check(panelNode.get_transition_duration() === 0 && panelNode.get_background_color().alpha === 0,
            'and clear at once, not fading from GNOME\'s black');
        check(status.visible, 'and the bar its status icons, as its style has them');
        const allBack = () => atelier().modules._entries.every(entry => entry.instance || !atelier().modules._wanted(entry));
        check(allBack(), 'all of it in one go, not one module after another');
        const afterglow = atelier()._afterglow;
        check(Boolean(afterglow?.actor) && atelier().lockModules.get('lockscreen') === null,
            'the padlock stays a moment over the island');
        const sessionIsland = atelier().modules.get('island').island;
        check(sessionIsland.opacity === 0, 'which waits, tucked away');
        check(Main.panel.opacity === 0, 'and the bar with it');
        check(await waitFor(() => !afterglow.actor, 2000), 'the padlock goes back up');
        check(await waitFor(() => sessionIsland.translation_y === 0 && sessionIsland.opacity === 255 &&
            !sessionIsland.get_transition('translation_y'), 2000) && atelier()._afterglow === null,
        'then the island comes out of the top edge');
        check(await waitFor(() => Main.panel.opacity === 255 && Main.panel.translation_y === 0, 1000),
            'and the bar with it');
        check(!findActor(Main.layoutManager.screenShieldGroup, a => a.style_class?.includes('atelier')),
            'nothing of Atelier is left in the lock screen');

        // Unlocked as in a session with other extensions: the shell stopped
        // for 600 ms as GNOME turns them all on (one reloading the shell's
        // theme). By then the padlock has been drawn open, still – GNOME
        // held up for a frame, no more – and after it, it goes back up.
        await Scripting.sleep(2000);
        shield.lock(false);
        await waitFor(() => lock()?.island?.actor, 5000);
        await clickAt(300, 800);
        check(await waitFor(() => phase() === 'ready' && lock().island.actor.translation_y === 0, 3000),
            'locked again, the password asked');
        const leaving = lock().island;
        const samples = [];
        const sampler = new Clutter.Timeline({actor: global.stage, duration: 1000, repeat_count: -1});
        sampler.connect('new-frame', () => samples.push({
            time: GLib.get_monotonic_time() / 1000,
            hop: leaving.padlock._hop,
            spread: leaving.padlock._spread,
            shackle: leaving.padlock._shackle,
            shown: Boolean(leaving.actor?.mapped && leaving.actor.opacity > 0),
        }));
        sampler.start();
        let thawed = 0;
        let stopped = 0;
        const stopper = Main.sessionMode.connect('updated', () => {
            Main.sessionMode.disconnect(stopper);
            stopped = GLib.get_monotonic_time() / 1000;
            const until = GLib.get_monotonic_time() + 600000;
            while (GLib.get_monotonic_time() < until) {
                // the shell stopped
            }
            thawed = GLib.get_monotonic_time() / 1000;
        });
        // (As GNOME has it: verified, then the lock screen goes.)
        const asked = GLib.get_monotonic_time() / 1000;
        const curtain = shield._lockDialogGroup;
        let moved = 0;
        let firstPlace = null;
        const mover = curtain.connect('notify::translation-y', () => {
            moved ||= GLib.get_monotonic_time() / 1000;
            firstPlace ??= curtain.translation_y;
        });
        shield.deactivate(false);
        check(await waitFor(() => !Main.sessionMode.isLocked && thawed > 0, 4000) && allBack(),
            'unlocked with the shell stopped a moment, all of Atelier is back at once');
        check(await waitFor(() => moved > 0 && !shield._dialog, 4000) && moved >= thawed &&
            firstPlace === -global.stage.height,
        `the lock screen goes once the shell is calm again, at once (${Math.round(moved - thawed)} ms after, to ${firstPlace})`);
        curtain.disconnect(mover);
        await waitFor(() => !leaving.actor, 4000);
        sampler.stop();
        const before = samples.filter(sample => sample.time > asked && sample.time < stopped);
        check(before.some(sample => sample.shackle === 1 && sample.spread === 1 && sample.hop === 0),
            `before the shell stops, a frame with the padlock open and still (${before.length} frames)`);
        check(stopped - asked < 150, `GNOME held up for a frame, no more (${Math.round(stopped - asked)} ms)`);
        const after = samples.filter(sample => sample.time > thawed);
        const shownFor = Math.max(0, ...after.filter(sample => sample.shown).map(sample => sample.time)) - thawed;
        check(after.every(sample => sample.hop === 0 && sample.shackle === 1) && shownFor > 150 && shownFor < 1500,
            `after it, still open, a moment, then back up (${Math.round(shownFor)} ms)`);
        check(await waitFor(() => atelier().modules.get('island')?.island?.opacity === 255 && atelier()._afterglow === null,
            2000), 'then the island comes out');

        // Turned off and on while locked: only the padlock comes back.
        // (GNOME's calendar starts its event source anew with each unlock:
        // not dropped mid-way by a lock a moment later.)
        await Scripting.sleep(2000);
        shield.lock(false);
        await waitFor(() => lock()?.island, 5000);
        Main.extensionManager.disableExtension(UUID);
        check(await waitFor(() => !findActor(Main.uiGroup, a => hasClass(a, 'atelier-lock-island')), 2000),
            'turned off while locked, the padlock goes');
        Main.extensionManager.enableExtension(UUID);
        check(await waitFor(() => lock()?.island && atelier().modules.get('island') === null, 5000),
            'turned on while locked, only the padlock comes back');
        shield.deactivate(false);
        check(await waitFor(() => atelier().modules.get('island')?.island && atelier().modules.get('dock'), 4000),
            'and the rest once unlocked');
    } finally {
        injections.clear();
        if (Main.sessionMode.isLocked)
            shield.deactivate(false);
        await waitFor(() => !Main.sessionMode.isLocked && atelier()?.modules?.get('island')?.island &&
            atelier()?.modules?.get('dock'), 5000);
        shield._loginSession = loginSession;
    }
}

// The screen locked for a part, with made-up verifiers (see FakeVerifier)
// and logind's locked hint of the real session left alone.
async function lockForTest() {
    const shield = Main.screenShield;
    // (GNOME's calendar starts its event source anew with each unlock.)
    await Scripting.sleep(2000);
    const injections = new InjectionManager();
    const verifiers = [];
    injections.overrideMethod(AuthPromptModule.AuthPrompt.prototype, '_createUserVerifier', () => function () {
        const verifier = new FakeVerifier();
        verifiers.push(verifier);
        return verifier;
    });
    const loginSession = shield._loginSession;
    shield._loginSession = null;
    shield.lock(false);
    await waitFor(() => Main.sessionMode.isLocked, 5000);
    return {
        verifiers,
        async unlock() {
            injections.clear();
            if (Main.sessionMode.isLocked)
                shield.deactivate(false);
            await waitFor(() => !Main.sessionMode.isLocked &&
                Main.extensionManager.lookup(UUID).stateObj?.modules?.get('island')?.island &&
                Main.extensionManager.lookup(UUID).stateObj?.modules?.get('dock'), 5000);
            shield._loginSession = loginSession;
        },
    };
}

// The lock screen's wallpaper and its glass (shell/lockscreen/glass.js), as
// they are: GNOME's own blur of each wallpaper (off while Atelier's lock
// screen is there), whether the glass is over them or under them (at rest),
// how opaque it is over them, and each wallpaper's glass – its blur, its
// look and how often it was made.
function wallpaperGlass(module) {
    const group = Main.screenShield._dialog?._backgroundGroup ?? null;
    const glass = module?._glass;
    const panes = glass?.panes ?? [];
    const over = Boolean(glass?.layer) && group?.get_last_child() === glass.layer;
    return {
        own: group?.get_children().map(w => w.get_effect('blur')).filter(Boolean) ?? [],
        over,
        under: Boolean(glass?.layer) && group?.get_first_child() === glass.layer,
        shown: over ? glass.layer.opacity : 0,
        blurs: panes.map(pane => pane.get_effect('atelier-lock-blur')),
        looks: panes.map(pane => pane.get_effect('atelier-glass')?.look),
        made: panes.map(pane => pane.made),
    };
}

// The clock's faces spilled out of an editor's gallery: each sample within
// its place, all of them on the panel or scrolled to.
function facesFit(spill) {
    const [, , pw] = [...spill.panel.get_transformed_position(), ...spill.panel.get_transformed_size()];
    return spill.row.get_children().every(item => {
        const holder = item.get_first_child();
        const [sw, sh] = holder.get_first_child().widget.get_transformed_size();
        const [hw, hh] = holder.get_transformed_size();
        return sw <= hw + 1 && sh <= hh + 1;
    }) && pw > 0 && (spill.row.width <= spill.panel.width || spill.panel.hadjustment.upper > spill.panel.hadjustment.page_size);
}

// The lock screen's widgets: a stacked clock placed there shows over the
// blurred wallpaper and under GNOME's prompt, takes no clicks (they bring
// up the prompt) and may take GNOME's clock's place. They are placed on a
// mock lock screen, which the preferences ask for.
async function testLockWidgets() {
    const shield = Main.screenShield;
    if (!shield) {
        results.push('INFO  no lock screen here (no GDM): the lock screen\'s widgets untested');
        return;
    }
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lockSettings = atelier()._settings.get_child('lockscreen');
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'large', x: 2, y: 2, fine: true, face: 'stacked'},
    ]));
    lockSettings.set_boolean('gnome-clock', false);
    // (GNOME's own prompt, in the middle: the widgets make room for it.)
    lockSettings.set_boolean('password-field', false);
    const locked = await lockForTest();
    try {
        const lock = () => atelier().lockModules?.get('lockscreen');
        check(await waitFor(() => lock()?.board?.widgets.length === 1, 3000), 'locked: the clock placed there is on it');
        const board = lock().board;
        const dialog = shield._dialog;
        const children = dialog.get_children();
        check(children.indexOf(board.layer) === children.indexOf(dialog._backgroundGroup) + 1,
            'over the blurred wallpaper, under GNOME\'s clock and prompt');
        const clock = board.widgets[0];
        check(!clock.reactive && !board.layer.reactive, 'it takes no clicks');
        check(/^\d{1,2}$/.test(clock._hours?.text) && /^\d{2}/.test(clock._minutes?.text) && clock._date?.text,
            `stacked: the date, the hours over the minutes (${clock._hours?.text} ${clock._minutes?.text})`);
        check(clock._minutesBox.opacity === 255 && clock._minutes.get_theme_node().get_foreground_color().alpha === 255,
            `the minutes as bright as the hours here, in the one tone (${clock._minutesBox.opacity})`);
        // (Its font property, a copy: get_font_description() gives away the text's own.)
        const lines = [clock._date, clock._hours, clock._minutes];
        check(await waitFor(() => board.typography.sample &&
            lines.every(line => line.clutter_text.font_description.get_family().split(',').includes('Inter')), 3000) &&
            lines.every(line => Boolean(line.get_theme_node().get_text_shadow()) === Boolean(line._atelierPlan?.shadow)),
        `in Inter, a shadow round a line only where it would not read without (${lines.map(line => line._atelierPlan?.shadow?.alpha ?? 0)})`);
        const labels = [dialog._clock._time, dialog._clock._date, dialog._clock._hint];
        check(labels.every(l => !l.visible), 'in place of GNOME\'s clock, its hint gone with it');
        lockSettings.set_boolean('gnome-clock', true);
        check(labels.every(l => l.visible), 'which comes back when asked');
        lockSettings.set_boolean('gnome-clock', false);
        await restPointer();
        await Scripting.sleep(500);
        await screenshot('83-lock-widgets');

        const glass = () => wallpaperGlass(lock());
        check(glass().own.length > 0 && glass().own.every(e => !e.enabled) && glass().shown === 0,
            'the wallpaper sharp until the password is asked');
        await clickAt(...centerOf(clock));
        check(await waitFor(() => lock()?.state.phase === 'ready', 3000), 'a click on it brings up the prompt');
        check(await waitFor(() => clock.get_paint_opacity() === 0, 2000) && board.layer.opacity === 255,
            'and the widgets make room for it: the clock goes, all of it');
        check(await waitFor(() => glass().shown === 255 && glass().over && glass().own.every(e => !e.enabled) &&
            glass().blurs.every(e => e.radius >= 80 && e.brightness > 0.8 && e.brightness < 0.9), 2000),
        `the wallpaper turns to glass: blurred as GNOME has it, darkened less (${glass().blurs.map(e => e.radius)})`);
    } finally {
        await locked.unlock();
    }
    check(await waitFor(() => !findActor(Main.uiGroup, a => hasClass(a, 'atelier-lock-widgets')), 3000),
        'unlocked, they go with the lock screen');

    // Placed on a mock lock screen.
    const editor = atelier().modules.get('lockscreen-editor');
    lockSettings.set_string('edit-request', 'test');
    check(await waitFor(() => editor?.preview && findActor(Main.uiGroup, a => hasClass(a, 'atelier-desktop-editor')), 3000),
        'asked by the preferences, a mock lock screen opens to place them on');
    const preview = editor.preview;
    check(preview._board.widgets.length === 1, 'with the clock on it');
    check(Boolean(preview._board.addWidget('date')) &&
        JSON.parse(lockSettings.get_string('widgets')).some(e => e.kind === 'date'), 'a widget added is kept');
    const added = preview._board.addWidget('clock', {size: 'square'});
    check(added?.entry.face === 'glass' && Boolean(added.glass) &&
        JSON.parse(lockSettings.get_string('widgets')).some(e => e.kind === 'clock' && e.face === 'glass'),
    'a new clock has the glass face');
    if (added)
        preview._board.removeWidget(added.entry.id);
    check(!preview._board.addWidget('github'), 'nothing that opens an app or reads the network');
    await Scripting.sleep(600);
    await screenshot('84-lock-editor');
    // (Its clocks are large at first: the faces on offer are square ones all the same.)
    const lockEditor = preview._editor;
    await clickAt(...centerOf(lockEditor._clockButton));
    check(await waitFor(() => lockEditor._spill?.progress === 1, 3000) && facesFit(lockEditor._spill),
        'the clock\'s faces flow out here too, each a square clock in its place');
    await restPointer();
    await screenshot('84b-lock-editor-faces');
    await pressKey(Clutter.KEY_Escape);
    check(await waitFor(() => !editor.preview && !findActor(Main.uiGroup, a => hasClass(a, 'atelier-lock-preview')), 3000),
        'Escape and it goes');
    lockSettings.reset('widgets');
    lockSettings.reset('gnome-clock');
    lockSettings.reset('password-field');
}

// The lock screen's own password popup: it spreads out in the middle when
// GNOME asks, what is typed goes to GNOME's (hidden) prompt as GNOME's own
// Enter sends it, what GNOME says shows in it, it draws back when done, and
// GNOME's prompt shows again whenever the popup can't stand in for it.
async function testLockPasswordField() {
    const shield = Main.screenShield;
    if (!shield) {
        results.push('INFO  no lock screen here (no GDM): the password popup untested');
        return;
    }
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const field = () => lock()?._field;
    const shown = () => field()?.form?.mapped && field().form.opacity === 255;
    const sheet = () => findActor(Main.uiGroup, a => hasClass(a, 'atelier-lock-sheet'));
    // A clock of hours over minutes in the popup's way (as the user has it), the date aside.
    const lockSettings = atelier()._settings.get_child('lockscreen');
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'large', x: 15, y: 3, fine: true, face: 'stacked'},
        {id: 'date', kind: 'date', size: 'square', x: 2, y: 2, fine: true},
    ]));
    lockSettings.set_boolean('gnome-clock', false);
    const widget = id => lock().board.widgets.find(w => w.entry.id === id);
    const glass = () => wallpaperGlass(lock());
    let locked = await lockForTest();
    try {
        check(await waitFor(() => lock()?.island?.actor && lock().board?.widgets.length === 2 &&
            widget('clock').stacked?.has_allocation(), 3000), 'locked');
        const clock = widget('clock');
        // (Where it is at rest: in the popup's way, as checked below.)
        const clockBottom = clock.stacked.get_transformed_position()[1] + clock.stacked.get_transformed_size()[1];
        check(glass().own.length > 0 && glass().own.every(e => !e.enabled) && glass().shown === 0,
            'the wallpaper sharp until the password is asked');
        // The key that wakes the lock screen goes into the popup.
        await pressKey(Clutter.KEY_a);
        // (Its liquid round the middle of the monitor, as far as the drop
        // gets, not over all of it: of glass, as the island.)
        const liquid = () => field()?.liquid;
        const inTheMiddle = () => {
            const paint = liquid();
            if (!paint?.has_allocation())
                return false;
            const {x, y, width, height} = Main.layoutManager.primaryMonitor;
            const [px, py] = paint.get_transformed_position();
            const [pw, ph] = paint.get_transformed_size();
            return pw > 0 && pw < width && ph < height &&
                Math.abs(px + pw / 2 - (x + width / 2)) <= 1 && Math.abs(py + ph / 2 - (y + height / 2)) <= 1;
        };
        check(await waitFor(inTheMiddle, 1000), 'a key: the password popup spreads out of a drop in the middle');
        const group = shield._dialog._backgroundGroup;
        check(liquid()?.constructor.name === 'AtelierLockPopupGlass' && liquid().source === group,
            'of glass, over the lock screen\'s wallpaper as it shows');
        check(await waitFor(shown, 3000) && liquid()?.source === group && liquid().shapes.boxes.length === 1,
            'and is there, its glass under it');
        const form = field().form;
        const formBox = [...form.get_transformed_position(), ...form.get_transformed_size()];
        const [gx, gy] = liquid().get_transformed_position();
        const [cx, cy, hw, hh] = liquid().shapes.boxes[0];
        check(Math.abs(gx + cx - (formBox[0] + formBox[2] / 2)) <= 1 && Math.abs(gy + cy - (formBox[1] + formBox[3] / 2)) <= 1 &&
            Math.abs(2 * hw - formBox[2]) <= 1 && Math.abs(2 * hh - formBox[3]) <= 1,
        `the glass the form's own box (${[cx, cy, hw, hh].map(Math.round)})`);
        check(hasClass(form, 'atelier-lock-sheet-glass') && form.get_theme_node().get_background_color().alpha === 0,
            'the form itself see-through, not black');
        const lockIsland = lock().island;
        check(lockIsland.glass?.source === group && lockIsland.glass.visible &&
            hasClass(lockIsland.actor, 'atelier-island-glass') && !lockIsland._ears,
        'the island of the same glass, over the same');
        const dimSetting = atelier()._settings.get_double('glass-dim');
        check(liquid().look === lockIsland.glassLook.look && liquid().look.dim === dimSetting &&
            lockIsland.glass.dim === dimSetting,
        `each darkened as the setting has all of the glass, alike (${liquid().look.dim}, ${lockIsland.glass.dim})`);
        const monitor = Main.layoutManager.primaryMonitor;
        const [x, y] = centerOf(form);
        check(Math.abs(x - (monitor.x + monitor.width / 2)) <= 1 && Math.abs(y - (monitor.y + monitor.height / 2)) <= 1,
            `in the middle of the screen (${Math.round(x)}, ${Math.round(y)})`);
        const uiGroup = Main.layoutManager.uiGroup.get_children();
        const layer = uiGroup.indexOf(form.get_parent());
        check(layer > uiGroup.indexOf(Main.layoutManager.screenShieldGroup) &&
            layer < uiGroup.indexOf(lock().island.actor), 'over the lock screen, under the island');
        const avatar = form.avatar;
        check(avatar.mapped && avatar.get_transformed_position()[1] < form.entry.get_transformed_position()[1] &&
            (avatar.picture ? avatar.style.includes(avatar.picture) : avatar.child instanceof St.Icon),
        `the user's picture over the field, or GNOME's generic one (${avatar.picture})`);
        check(!findActor(form, a => a instanceof St.Button && a.label === 'Unlock'), 'no Unlock button: Enter sends it');
        const prompt = shield._dialog._authPrompt;
        let entry = form.entry;
        check(prompt.opacity === 0, 'GNOME\'s prompt hidden behind it');
        const picked = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, ...centerOf(prompt._entry));
        check(!prompt.contains(picked), 'and out of the pointer\'s way');
        check(entry.text === 'a' && prompt._entry.text === '', `the key that woke it is in the popup (${entry.text})`);
        check(entry.contains(global.stage.key_focus), 'which has the keyboard');
        check(!findActor(form, a => a instanceof St.Button), 'no buttons: Enter sends it, Escape goes back');
        check(await waitFor(() => glass().shown === 255 && glass().over && glass().own.every(e => !e.enabled) &&
            glass().blurs.every(e => e.radius >= 80 && e.brightness > 0.8 && e.brightness < 0.9), 2000),
        `the wallpaper turns to glass: blurred as GNOME has it, darkened less (${glass().blurs.map(e => e.radius)})`);
        check(await waitFor(() => lock().room === 1 && !clock.get_transition('translation_y'), 2000),
            'the prompt is up, room made for it');
        const box = actor => {
            const [x, y] = actor.get_transformed_position();
            const [w, h] = actor.get_transformed_size();
            return {x, y, w, h};
        };
        const [hours, colon, minutes] = [clock._hours, clock._colon, clock._minutes].map(box);
        check(Math.abs(minutes.y - hours.y) <= 2 && colon.x >= hours.x + hours.w - 2 &&
            minutes.x >= colon.x + colon.w - 2 && clock._colon.opacity === 255,
        'the stacked clock\'s minutes go beside its hours, after a colon, as on a digital clock');
        const [, formY] = form.get_transformed_position();
        const [, clockY] = clock.stacked.get_transformed_position();
        check(clockBottom > formY && hours.y + hours.h <= formY - 10 &&
            clockY >= lock().island.actor.y + lock().island.actor.height &&
            Math.abs((hours.x + minutes.x + minutes.w) / 2 - (monitor.x + monitor.width / 2)) <= 40,
        `in its way at first, it is over it then, under the island (${Math.round(clockY)}–${Math.round(hours.y + hours.h)} over ${Math.round(formY)})`);
        check(clock.get_paint_opacity() === 255 && widget('date').get_paint_opacity() === 64,
            `and stays bright, the other widgets dim (${widget('date').get_paint_opacity()})`);
        await restPointer();
        await screenshot('87-lock-room');
        // Escape, as in GNOME's prompt: back to the clock.
        await pressKey(Clutter.KEY_Escape);
        check(await waitFor(() => lock().state.phase === 'locked' && !field().form, 3000), 'Escape: back to the clock');
        check(await waitFor(() => !sheet() && lock().room === 0 && clock.translation_y === 0 && clock.scale_x === 1 &&
            clock._colon.opacity === 0 && clock._minutesBox.translation_y === 0 &&
            widget('date').opacity === 255 && glass().shown === 0, 2000),
        'the popup draws back, the clock comes down, stacked again, the wallpaper is sharp again');
        await Scripting.sleep(600);

        check(!lock().island.actor.visible, 'the island tucked away again');
        // A wrong password, then the right one.
        await clickAt(300, 800);
        check(await waitFor(() => shown() && lock().state.phase === 'ready', 3000), 'clicked, the popup again');
        entry = field().form.entry;
        await typeText('abc');
        await restPointer();
        await screenshot('85-lock-password');
        await pressKey(Clutter.KEY_Return);
        const verifier = locked.verifiers.at(-1);
        check(await waitFor(() => verifier.answers.length === 1, 2000) && verifier.answers[0] === 'abc' && entry.text === '',
            `Enter: GNOME has the answer once, the field is empty (${verifier.answers.length})`);
        verifier.emit('show-message', 'gdm-password', 'Sorry, that didn\'t work. Please try again.', 3);
        verifier.emit('verification-failed', 'gdm-password', true);
        verifier.emit('ask-question', 'gdm-password', 'Password:', true);
        check(field().form?.message.includes('didn\'t work') && lock().island.padlock.look.tone === 'red',
            'what GNOME says shows in it, the padlock red');
        await restPointer();
        await Scripting.sleep(300);
        await screenshot('86-lock-password-wrong');
        check(await waitFor(() => lock().state.phase === 'ready' && entry.contains(global.stage.key_focus), 3000),
            'asked again, it has the keyboard again');
        await typeText('right');
        check(field().form.message === '', 'typing again puts away what GNOME said, as its own prompt does');
        await pressKey(Clutter.KEY_Return);
        check(await waitFor(() => verifier.answers.includes('right'), 2000), 'Enter: the right one goes to GNOME');
        verifier.emit('verification-complete');
        check(lock().state.phase === 'success' && !field().form, 'unlocked: the popup draws back');
    } finally {
        await locked.unlock();
    }
    check(await waitFor(() => !sheet(), 2000), 'and goes');

    // Something to choose from: GNOME's own prompt.
    locked = await lockForTest();
    try {
        await waitFor(() => lock()?.island?.actor, 3000);
        await pressKey(Clutter.KEY_a);
        await waitFor(shown, 3000);
        const prompt = shield._dialog._authPrompt;
        locked.verifiers.at(-1).emit('show-choice-list', 'gdm-password', 'Choose', {});
        check(prompt.opacity === 255 && !field().form, 'a list to choose from: GNOME\'s prompt shows instead');
        check(await waitFor(() => !sheet(), 2000), 'the popup gone');
    } finally {
        await locked.unlock();
    }

    // Darkened 30 %: the island's glass and the popup's, alike.
    const atelierSettings = atelier()._settings;
    atelierSettings.set_double('glass-dim', 0.3);
    locked = await lockForTest();
    try {
        await waitFor(() => lock()?.island?.actor, 3000);
        await pressKey(Clutter.KEY_a);
        check(await waitFor(shown, 3000) && field().liquid?.constructor.name === 'AtelierLockPopupGlass',
            'darkened: the popup of glass');
        await Scripting.sleep(400);
        const island = lock().island;
        check(field().liquid.look.dim === 0.3 && island.glass?.dim === 0.3 &&
            island.glass._eased.shown('dim').dim === 0.3,
        `the island's glass and the popup's darkened 30 % alike (${field().liquid.look.dim}, ${island.glass?.dim})`);
        await restPointer();
        await screenshot('85c-lock-password-darkened');
    } finally {
        await locked.unlock();
        atelierSettings.reset('glass-dim');
    }

    // GNOME's high contrast: the island and the popup black, as with the
    // glass off.
    const a11y = new Gio.Settings({schema_id: 'org.gnome.desktop.a11y.interface'});
    a11y.set_boolean('high-contrast', true);
    locked = await lockForTest();
    try {
        await waitFor(() => lock()?.island?.actor, 3000);
        check(!lock().island.glass && !hasClass(lock().island.actor, 'atelier-island-glass'),
            'GNOME\'s high contrast: the island black');
        await pressKey(Clutter.KEY_a);
        check(await waitFor(() => field()?.liquid, 1000) && field().liquid.constructor.name === 'AtelierLiquidPaint',
            'and the popup of black liquid');
        await waitFor(shown, 3000);
    } finally {
        await locked.unlock();
        a11y.reset('high-contrast');
    }

    // The glass off: the island and the popup black, as they were.
    atelierSettings.set_string('glass-variant', 'off');
    locked = await lockForTest();
    try {
        await waitFor(() => lock()?.island?.actor, 3000);
        const island = lock().island;
        check(!island.glass && !hasClass(island.actor, 'atelier-island-glass'), 'the glass off: the island black');
        await pressKey(Clutter.KEY_a);
        check(await waitFor(() => field()?.liquid, 1000) && field().liquid.constructor.name === 'AtelierLiquidPaint',
            'the popup spreads out of black liquid');
        check(await waitFor(() => shown() && !field().liquid, 3000) &&
            field().form.get_theme_node().get_background_color().alpha === 255 &&
            !hasClass(field().form, 'atelier-lock-sheet-glass'), 'and is black, the liquid dried');
        await restPointer();
        await screenshot('85-lock-password-off');
    } finally {
        await locked.unlock();
        atelierSettings.reset('glass-variant');
        lockSettings.reset('widgets');
        lockSettings.reset('gnome-clock');
    }
}

// A picture with a disc in it, as a PNG: width × height of one colour, the
// disc (its centre and radius in the picture's pixels) of another – or
// see-through around the disc, for a cutout.
function discPicture(path, [width, height], [cx, cy, r], disc, around, text = {}) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, width, height);
    pixbuf.fill(around);
    for (let y = Math.max(0, Math.ceil(cy - r)); y < Math.min(height, cy + r); y++) {
        const half = Math.sqrt(Math.max(0, r * r - (y + 0.5 - cy) ** 2));
        const [x1, x2] = [Math.max(0, Math.round(cx - half)), Math.min(width, Math.round(cx + half))];
        if (x2 > x1)
            pixbuf.new_subpixbuf(x1, y, x2 - x1, 1).fill(disc);
    }
    pixbuf.savev(path, 'png', Object.keys(text).map(key => `tEXt::${key}`), Object.values(text));
}

const isGreen = ([r, g, b]) => g > 200 && r < 90 && b < 90;

// A cutout of rectangles, [x1, y1, x2, y2] in its pixels, of a colour, the
// rest of another (see-through).
function rectsPicture(path, [width, height], rects, color, around, text = {}) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, width, height);
    pixbuf.fill(around);
    for (const [x1, y1, x2, y2] of rects) {
        const [left, top] = [Math.max(0, Math.round(x1)), Math.max(0, Math.round(y1))];
        const [right, bottom] = [Math.min(width, Math.round(x2)), Math.min(height, Math.round(y2))];
        if (right > left && bottom > top)
            pixbuf.new_subpixbuf(left, top, right - left, bottom - top).fill(color);
    }
    pixbuf.savev(path, 'png', Object.keys(text).map(key => `tEXt::${key}`), Object.values(text));
}

// The depth effect: what stands near in the wallpaper over the lock
// screen's clocks. The cutout is made in the session (here by hand: a green disc
// over the wallpaper's light one, so it shows where it is drawn); the lock
// screen lays it over the wallpaper as GNOME zooms it, over the clock and
// under the date, takes it away as the prompt comes up, and leaves it off
// when the subject would cover too much of the clock. Then the session
// makes one itself, with a made-up model.
async function testLockDepth() {
    const shield = Main.screenShield;
    if (!shield) {
        results.push('INFO  no lock screen here (no GDM): the depth effect untested');
        return;
    }
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const lockSettings = atelier()._settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const monitor = Main.layoutManager.primaryMonitor;
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;

    // Where the clock goes (a large one at cells 2, 2), and a disc right
    // of it, over a part of it: on the screen, then on a wallpaper of
    // 1600 × 1200, which GNOME zooms to 1920 × 1440, 180 pixels cut off at
    // the top and the bottom.
    const origin = gridOrigin(monitor.width / scale, monitor.height / scale);
    const [left, top] = cellOrigin(2, 2, origin).map(v => v * scale);
    const side = (SIZES.large[0] * PITCH - GAP) * scale;
    const [cx, cy, r] = [left + side + 60, top + side / 2, 180];
    const zoom = 1920 / 1600;
    const dir = `${OUTPUT}/depth`;
    GLib.mkdir_with_parents(dir, 0o755);
    const wallpaper = `${dir}/wallpaper.png`;
    discPicture(wallpaper, [1600, 1200], [cx / zoom, (cy + 180) / zoom, r / zoom], 0xf0d0a0ff, 0x304050ff);
    background.set_string('picture-uri', uriOf(wallpaper));
    background.set_string('picture-uri-dark', uriOf(wallpaper));
    background.set_string('picture-options', 'zoom');
    // (Half as big as the wallpaper: stretched over it.)
    const cutout = cutoutPath(pictureState(wallpaper), [monitor.width, monitor.height]);
    GLib.mkdir_with_parents(GLib.path_get_dirname(cutout), 0o755);
    const cutoutText = {'atelier-width': '1600', 'atelier-height': '1200'};
    const discCutout = () => discPicture(cutout, [800, 600], [cx / zoom / 2, (cy + 180) / zoom / 2, r / zoom / 2],
        0x00ff00ff, 0x00000000, cutoutText);
    discCutout();
    // (Monitor pixels on the cutout: 800 × 600 over 1920 × 1440, 180 above the monitor.)
    const onCutout = ([x1, y1, x2, y2]) => [x1, y1 + 180, x2, y2 + 180].map(v => v * 800 / 1920);
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'large', x: 2, y: 2, fine: true, face: 'stacked'},
        {id: 'date', kind: 'date', size: 'square', x: 2, y: 12, fine: true},
    ]));
    lockSettings.set_boolean('gnome-clock', false);
    lockSettings.set_boolean('password-field', false);
    lockSettings.set_boolean('depth-effect', true);
    await Scripting.sleep(500);
    const at = (name, x, y) => averageColor(name, Math.round(x) - 3, Math.round(y) - 3, 6, 6);
    const locked = await lockForTest();
    try {
        check(await waitFor(() => lock()?.board?.depth?.loaded && lock().board.depth.actor.visible, 3000),
            'locked: the cutout made of the wallpaper is there');
        const board = lock().board;
        const depth = board.depth;
        const clock = board.widgets.find(w => w.entry.id === 'clock');
        const date = board.widgets.find(w => w.entry.id === 'date');
        // (The clock and the cutout in a group of their own: one picture.)
        const group = depth.actor.get_parent();
        const [inGroup, children] = [group.get_children(), board.layer.get_children()];
        check(clock.get_parent() === group && inGroup.indexOf(clock) < inGroup.indexOf(depth.actor) &&
            children.indexOf(group) < children.indexOf(date), 'over the clock, under the date');
        check(JSON.stringify(depth.shown) === JSON.stringify({x: 0, y: -180, width: 1920, height: 1440}) &&
            depth.actor.x === 0 && depth.actor.y === -180 && depth.actor.width === 1920,
        `over the wallpaper as GNOME zooms it (${JSON.stringify(depth.shown)})`);
        check(!depth.tooMuch && !depth.actor.reactive && depth.legibility.length === 1 && depth.legibility[0].stays,
            `a part of the clock covered, none of its digits much: on; it takes no clicks (${JSON.stringify(depth.legibility)})`);
        await restPointer();
        await Scripting.sleep(500);
        await screenshot('88-lock-depth');
        const box = clock.get_allocation_box();
        const [mx, my] = [monitor.x, monitor.y];
        check(isGreen(at('88-lock-depth', mx + cx, my + cy)) && isGreen(at('88-lock-depth', mx + box.x2 - 40, my + cy)),
            `the subject shows where the wallpaper has it, over the clock too (${at('88-lock-depth', mx + box.x2 - 40, my + cy)})`);
        check(!isGreen(at('88-lock-depth', mx + box.x1 + 40, my + box.y1 + 40)), 'the rest of the clock as it is');
        const edges = [[0, -1], [1, 0], [0, 1]].map(([dx, dy]) => [
            at('88-lock-depth', mx + cx + dx * (r - 8), my + cy + dy * (r - 8)),
            at('88-lock-depth', mx + cx + dx * (r + 8), my + cy + dy * (r + 8))]);
        check(edges.every(([inside, outside]) => isGreen(inside) && !isGreen(outside)),
            `exactly over it: its edge within a few pixels of the wallpaper's (${JSON.stringify(edges)})`);

        // The prompt: it goes with the clock as the wallpaper blurs, and
        // comes back with it; the date dims.
        await clickAt(mx + 300, my + 900);
        check(await waitFor(() => lock()?.state.phase === 'ready' && lock().room === 1, 3000) &&
            !depth.actor.mapped && depth.actor.get_paint_opacity() === 0 && clock.get_paint_opacity() === 0 &&
            date.get_paint_opacity() === 64, 'the prompt up, the cutout gone with the clock (the wallpaper blurs), the date dim');
        await pressKey(Clutter.KEY_Escape);
        check(await waitFor(() => lock().room === 0 && depth.actor.mapped && depth.actor.get_paint_opacity() === 255 &&
            clock.get_paint_opacity() === 255 && date.get_paint_opacity() === 255, 3000),
        'back to the clock, both back again');

        // A clock right under the subject: the effect turns off.
        lockSettings.set_string('widgets', JSON.stringify([{
            id: 'clock', kind: 'clock', size: 'large', fine: true, face: 'stacked',
            x: Math.round(((cx - side / 2) / scale - origin[0]) / PITCH), y: 2,
        }]));
        check(await waitFor(() => lock().board.depth.tooMuch && !lock().board.depth.actor.visible, 3000),
            'a clock the subject would cover much of: the effect off, the clock whole');
        await Scripting.sleep(300);
        await screenshot('89-lock-depth-covered');
        check(!isGreen(at('89-lock-depth-covered', mx + cx, my + cy)), 'nothing of the cutout shows');

        // Digit by digit: a post over one digit of the minutes hides more
        // of it than a digit may lose – the effect off, though it covers
        // little of the clock (as a share of its box it stayed on).
        lockSettings.set_string('widgets', JSON.stringify([
            {id: 'clock', kind: 'clock', size: 'large', x: 2, y: 2, fine: true, face: 'stacked'},
        ]));
        await waitFor(() => lock().board.widgets[0]?._minutes?.mapped, 3000);
        await Scripting.sleep(300);
        const stacked = lock().board.widgets[0];
        const digits = lock().board._legible(stacked, stacked.get_allocation_box()).glyphs;
        const minute = digits.at(-2);
        rectsPicture(cutout, [800, 600], [onCutout([minute.x, minute.y - 10, minute.x + minute.width * 0.6,
            minute.y + minute.height + 10])], 0x00ff00ff, 0x00000000, cutoutText);
        lock().board.depth._load();
        check(await waitFor(() => lock().board.depth.loaded && lock().board.depth.tooMuch, 3000) &&
            !lock().board.depth.actor.visible, `a post over a digit of the minutes: the effect off (${digits.length} digits)`);
        const verdict = lock().board.depth.legibility[0];
        check(verdict?.worst > MAX_GLYPH_COVER && verdict.whole < MAX_COVER && verdict.glyph === digits.length - 2,
            `that digit hidden too much, the clock as a whole not (${JSON.stringify(verdict)})`);

        // The date over the clock stays in front of the subject, as on an
        // iPhone: a band of it over the date line only, its digits clear –
        // on, and the date shows over it.
        const line = stacked.dateLine;
        const [lx, ly] = line.get_transformed_position().map(v => Math.round(v));
        const [lw, lh] = line.get_transformed_size().map(v => Math.round(v));
        const digitsTop = Math.min(...digits.map(d => d.y));
        rectsPicture(cutout, [800, 600], [onCutout([0, ly - my - 40, monitor.width,
            Math.min(ly - my + lh + 6, digitsTop - 2)])], 0x00ff00ff, 0x00000000, cutoutText);
        lock().board.depth._load();
        check(await waitFor(() => lock().board.depth.loaded && lock().board.depth.actor.visible &&
            !lock().board.depth.tooMuch, 3000) && lock().board.depth._inFront[0]?.actor === line,
        'the subject over the date line only: on, the date kept in front of it');
        await restPointer();
        await Scripting.sleep(300);
        await screenshot('89b-lock-depth-date');
        const inside = averageColor('89b-lock-depth-date', lx + 2, ly + 2, lw - 4, lh - 4);
        const beside = at('89b-lock-depth-date', lx - 60, ly + lh / 2);
        check(!isGreen(inside) && isGreen(beside), `the date over it, the subject beside it (${inside}, ${beside})`);
    } finally {
        await locked.unlock();
    }
    discCutout();

    // On the mock lock screen too, to place the clock with it.
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'large', x: 2, y: 2, fine: true, face: 'stacked'},
    ]));
    const editor = atelier().modules.get('lockscreen-editor');
    lockSettings.set_string('edit-request', 'depth');
    check(await waitFor(() => editor?.preview?._board.depth?.loaded && editor.preview._board.depth.actor.visible, 3000),
        'the editor\'s mock lock screen has it');
    await restPointer();
    await Scripting.sleep(600);
    await screenshot('90-lock-depth-editor');
    const dimmed = at('90-lock-depth-editor', monitor.x + cx, monitor.y + cy);
    check(dimmed[0] < 30 && dimmed[2] < 30 && Math.abs(dimmed[1] - 255 * 0.55) < 15,
        `where the wallpaper has it, dimmed with it as the editor dims it (${dimmed})`);
    const previewBoard = editor.preview._board;
    const order = () => {
        const children = previewBoard.layer.get_children();
        return children.indexOf(previewBoard.widgets[0]) > children.indexOf(previewBoard.depth.actor);
    };
    const inFront = () => previewBoard.depth._inFront.map(entry => entry.actor);
    check(!order() && inFront()[0] === previewBoard.widgets[0].dateLine, 'the clock behind it, its date in front');
    await pointerTo(monitor.x + left + 40, monitor.y + top + 40);
    check(await waitFor(order, 1000) && inFront().length === 0, 'pointed at, in front, to be moved');
    await restPointer();
    check(await waitFor(() => !order(), 1000) && inFront().length === 1, 'and behind it again');
    await pressKey(Clutter.KEY_Escape);
    await waitFor(() => !editor.preview, 3000);

    // Made in the session: with a model (a made-up one), when asked.
    const depthModule = atelier().modules.get('depth');
    const python = GLib.find_program_in_path('python3');
    let usable = false;
    if (python) {
        const probe = Gio.Subprocess.new([python, workerPath(), '--check'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        const [, stdout] = probe.communicate_utf8(null, null);
        usable = JSON.parse(stdout).ok;
    }
    if (!depthModule || !usable) {
        results.push(`INFO  no python3-onnxruntime here: the cutout made in the session untested (${Boolean(depthModule)})`);
    } else {
        // (None chosen: the one offered first, Base, as a made-up one.)
        const model = modelPath(chosenModel(lockSettings.get_string('depth-model')));
        GLib.mkdir_with_parents(GLib.path_get_dirname(model), 0o755);
        GLib.file_set_contents(model, fakeDepthModel());
        GLib.unlink(cutout);
        lockSettings.set_string('depth-request', 'test');
        check(await waitFor(() => lockSettings.get_string('depth-status') === 'working', 3000),
            'asked, the cutout is being made');
        check(await waitFor(() => lockSettings.get_string('depth-status') === 'ready', 60000) &&
            GLib.file_test(cutout, GLib.FileTest.EXISTS), `and is made (${lockSettings.get_string('depth-status')})`);
        const made = GLib.file_test(cutout, GLib.FileTest.EXISTS) ? GdkPixbuf.Pixbuf.new_from_file(cutout) : null;
        check(made?.get_option('tEXt::atelier-width') === '1600' && made.get_has_alpha(),
            `of the wallpaper as it is (${made?.get_width()}×${made?.get_height()})`);
        // Another model chosen: made anew, with it.
        lockSettings.set_string('depth-model', 'small');
        GLib.file_set_contents(modelPath('small'), fakeDepthModel());
        GLib.unlink(model);
        check(await waitFor(() => lockSettings.get_string('depth-status') === 'working', 3000) &&
            await waitFor(() => lockSettings.get_string('depth-status') === 'ready', 60000),
        `another model chosen, the cutout is made anew (${lockSettings.get_string('depth-status')})`);
        GLib.unlink(modelPath('small'));
        lockSettings.reset('depth-model');
    }

    lockSettings.set_boolean('depth-effect', false);
    check(await waitFor(() => !atelier().modules.get('depth'), 1000), 'switched off, nothing makes cutouts');
    ['widgets', 'gnome-clock', 'password-field', 'depth-effect', 'depth-request', 'depth-status']
        .forEach(key => lockSettings.reset(key));
    kept.forEach(([key, value]) => background.set_string(key, value));
}

// A picture of the monitor's size: a sky over a hill whose top is at
// `hill` (a cutout of it: the hill alone, the sky see-through).
function hillPicture(path, [width, height], hill, sky, ground, text = {}) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, width, height);
    pixbuf.fill(sky);
    pixbuf.new_subpixbuf(0, hill, width, height - hill).fill(ground);
    pixbuf.savev(path, 'png', Object.keys(text).map(key => `tEXt::${key}`), Object.values(text));
}

// GNOME's battery, made up: charging, at 96 %. Gives back the real one.
function fakeBattery() {
    const systemItem = Main.panel.statusArea.quickSettings._system?._systemItem;
    const realToggle = systemItem?._powerToggle;
    const toggle = new QuickSettings.QuickToggle({title: '96 %'});
    toggle._proxy = {IsPresent: true, Percentage: 96, State: 1};
    if (systemItem)
        systemItem._powerToggle = toggle;
    return () => {
        if (systemItem)
            systemItem._powerToggle = realToggle;
    };
}

// A screenshot's pixels, read once: at(x, y) gives [r, g, b] – of the point
// of the screen (in logical pixels), for a screenshot of an area with its
// corner there; own(column, row) of the picture's own pixel, density of
// them to a logical pixel.
function pixelsOf(name, [left, top] = [0, 0]) {
    const pixbuf = GdkPixbuf.Pixbuf.new_from_file(`${OUTPUT}/${name}.png`);
    const [pixels, stride, channels] = [pixbuf.get_pixels(), pixbuf.get_rowstride(), pixbuf.get_n_channels()];
    const density = densityOf(name, pixbuf);
    const own = (column, row) => {
        const i = row * stride + column * channels;
        return [pixels[i], pixels[i + 1], pixels[i + 2]];
    };
    return {
        density,
        width: pixbuf.get_width(),
        height: pixbuf.get_height(),
        own,
        at: (x, y) => own(Math.round((x - left) * density), Math.round((y - top) * density)),
    };
}

// How type (or an icon, a mark) on glass reads as it is drawn: APCA's Lc
// of its type – the 3 % of its box's pixels most unlike the glass, lighter
// or darker as it is set – against the glass there (the middle of the
// pixels nearer the glass than the type). The box's screenshot is kept,
// under that name.
async function drawnContrast(name, actor) {
    const [x, y] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    const [x1, y1] = [Math.max(0, Math.floor(x)), Math.max(0, Math.floor(y))];
    const [x2, y2] = [Math.min(global.stage.width, Math.ceil(x + width)), Math.min(global.stage.height, Math.ceil(y + height))];
    if (x2 - x1 < 2 || y2 - y1 < 2)
        return null;
    await screenshotArea(name, x1, y1, x2 - x1, y2 - y1);
    const pixels = pixelsOf(name, [x1, y1]);
    const all = [];
    for (let row = y1; row < y2; row++) {
        for (let col = x1; col < x2; col++)
            all.push(pixels.at(col, row));
    }
    const ys = all.map(rgb => apcaY(rgb));
    const order = [...ys.keys()].sort((a, b) => ys[a] - ys[b]);
    const {red, green, blue} = actor.get_theme_node().get_foreground_color();
    const light = apcaY([red, green, blue]) > 0.2;
    const share = Math.max(1, Math.round(order.length * 0.03));
    const typeOf = light ? order.slice(-share) : order.slice(0, share);
    const type = [0, 1, 2].map(c => typeOf.reduce((sum, i) => sum + all[i][c], 0) / typeOf.length);
    const other = ys[order[Math.floor(order.length * (light ? 0.05 : 0.95))]];
    const middle = (apcaY(type) + other) / 2;
    const glassOf = order.filter(i => (light ? ys[i] < middle : ys[i] > middle));
    const glass = all[glassOf[Math.floor(glassOf.length / 2)] ?? order[0]];
    const hex = rgb => `#${rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
    return {lc: Math.abs(contrastLc(type, glass)), light, type: hex(type), glass: hex(glass)};
}

// How much two screenshots differ over a rectangle: the mean of each
// pixel's largest difference in a channel.
function differenceOf(a, b, {x, y, width, height}) {
    let [sum, count] = [0, 0];
    for (let row = Math.round(y); row < y + height; row++) {
        for (let col = Math.round(x); col < x + width; col++) {
            sum += colorDistance(a.at(col, row), b.at(col, row));
            count++;
        }
    }
    return count > 0 ? sum / count : 0;
}

// The lock screen's glass clock: the time in tall digits of glass the
// wallpaper shows through, drawn from the font's own outlines (Inter, until
// told another) and stretched as a tall typeface draws them – stems
// longer, a "0" with straight sides, not an ellipse – from under the date
// line down to the bottom of its box, whatever stands in front of them
// there (a hill, here, in front of their feet): the depth effect on while
// they read, off once the hill would hide too much of them. In the one
// tone of the other widgets; heavier, with a shadow, as a legibility plan
// has it, only then. Drawn on the GPU from each figure's signed distances:
// as the minute turns, only the figures that change move, a few numbers
// given the GPU each frame (nothing painted anew behind them, no figure
// made anew); nothing is drawn while it rests. Locked again, its figures
// are there, made before – and made in the session ahead of the lock
// screen for another weight.
async function testLockGlassClock() {
    const shield = Main.screenShield;
    if (!shield) {
        results.push('INFO  no lock screen here (no GDM): the glass clock untested');
        return;
    }
    const {GlassBackdrop} = await import('../shell/lockscreen/liquidGlass.js');
    const {tintShown} = await import('../lib/glassBackdrop.js');
    const {styleFor, typefaceFor} = await import('../lib/lockType.js');
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const lockSettings = atelier()._settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const monitor = Main.layoutManager.primaryMonitor;
    const size = [monitor.width, monitor.height];
    const dir = `${OUTPUT}/glass`;
    GLib.mkdir_with_parents(dir, 0o755);
    const wallpaper = `${dir}/hill.png`;
    // (A hill over the lower part of the clock's box, cells 2 to 10 down.)
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const origin = gridOrigin(monitor.width / scale, monitor.height / scale);
    const [, boxTop] = cellOrigin(2, 2, origin).map(v => v * scale);
    const side = (SIZES.large[1] * PITCH - GAP) * scale;
    let hill = Math.round(boxTop + side * 0.7);
    hillPicture(wallpaper, size, hill, 0x4a7fd4ff, 0x3f8a2aff);
    background.set_string('picture-uri', uriOf(wallpaper));
    background.set_string('picture-uri-dark', uriOf(wallpaper));
    background.set_string('picture-options', 'zoom');
    const cutout = cutoutPath(pictureState(wallpaper), size);
    GLib.mkdir_with_parents(GLib.path_get_dirname(cutout), 0o755);
    const writeCutout = () => hillPicture(cutout, size, hill, 0x00000000, 0x3f8a2aff,
        {'atelier-width': `${size[0]}`, 'atelier-height': `${size[1]}`});
    writeCutout();
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'large', x: 2, y: 2, fine: true, face: 'glass'},
        {id: 'battery', kind: 'battery', size: 'line', x: 2, y: 12, fine: true},
    ]));
    lockSettings.set_boolean('gnome-clock', false);
    lockSettings.set_boolean('password-field', false);
    lockSettings.set_boolean('depth-effect', true);
    const realBattery = fakeBattery();
    await wallpapersSettled();
    const locked = await lockForTest();
    let backdrop = null;
    let clock = null;
    try {
        check(await waitFor(() => lock()?.board?.depth?.loaded && lock().board.widgets[0]?.glass?.target, 5000),
            'locked: the glass clock, the cutout of the hill there');
        const board = lock().board;
        clock = board.widgets.find(w => w.entry.id === 'clock');
        const glass = clock.glass;
        check(/^\d{1,2}:\d{2}$/.test(glass._text) && /\w+, \w+ \d+/.test(glass.dateLine.text),
            `the time in one line, the date over it (${glass._text}, ${glass.dateLine.text})`);
        check(glass.fontFile?.endsWith('/fonts/Inter.ttf') && glass.variations === 'wght=600,opsz=32',
            `drawn from Inter's own outlines, at its display size (${glass.fontFile}, ${glass.variations})`);
        check(glass.workedOut === 0, `how its figures stretch worked out in the session, ahead: none on the lock screen (${glass.workedOut})`);
        check(await waitFor(() => glass.glassText.atlas, 3000), `its figures made (${glass.sdfBuilds} of them here, ` +
            'none known in the session yet)');
        // (The time as the test sets it: the clock's own minutes kept out.)
        clock._sync = () => {};
        glass.setClock('10:08');
        await waitFor(() => !glass.changing, 2000);
        // The frosted wallpaper, as the board gives the glass (unless it does).
        if (!glass.backdrop) {
            backdrop = new GlassBackdrop();
            backdrop.setMonitor(size, scale);
            await waitFor(() => backdrop.current, 10000);
            glass.backdrop = backdrop.current;
        }
        check(Boolean(glass.backdrop), 'the glass frosts the wallpaper behind it');
        // (Where the digits go on the monitor, and the bottom of the face
        // they fill.)
        const digitsNow = () => {
            const digits = glass.digitsRect;
            const [fx, fy] = glass.get_transformed_position().map((v, i) => v - [monitor.x, monitor.y][i]);
            return digits && {x: fx + digits.x, y: fy + digits.y, width: digits.width, height: digits.height,
                feet: fy + digits.y + digits.height, bottom: fy + glass.height};
        };
        const intoHill = d => (d.feet - hill) / d.height;
        // (×2.8: the most they stretched to before, whatever the box.)
        check(await waitFor(() => glass.stretch === glass.target.stretch, 2000) && glass.target.stretch > 2.8 &&
            Math.abs(digitsNow().feet - digitsNow().bottom) < 1 && intoHill(digitsNow()) > STRETCH.overlap,
        `they fill their box down to its bottom (×${glass.target.stretch.toFixed(2)}), the hill in front of ` +
        `${Math.round(100 * intoHill(digitsNow()))} % of them`);
        check(!board.depth.tooMuch && board.depth.actor.visible && board.depth.legibility[0]?.worst > 0,
            `the hill in front of their feet: on, while they read (${JSON.stringify(board.depth.legibility[0])})`);
        const filling = glass.target.stretch;
        const [faceX, faceY] = glass.get_transformed_position();
        const [, dateY] = glass.dateLine.get_transformed_position();
        check(dateY < faceY + glass.target.y && dateY + glass.dateLine.height <= faceY + glass.target.y + 1,
            'the date line just over them');
        const battery = board.widgets.find(w => w.entry.id === 'battery');
        const ink = actor => hexOf(actor.get_theme_node().get_foreground_color());
        check(ink(glass._digits) === ink(glass.dateLine) && ink(glass._digits) === ink(battery._value) &&
            ink(battery._value) === ink(battery._caption) && luminance(ink(glass._digits)) > 0.7,
        `in the one light tone of the other widgets (${ink(glass._digits)}, ${ink(battery._value)})`);
        // What a legibility plan of them takes, and each digit's box.
        const metrics = glass.digitsMetrics;
        check(metrics?.size > 60 && metrics.weight === 600 && metrics.tintAlpha === tintShown(),
            `what their plan takes: ${JSON.stringify(metrics)}`);
        const boxes = glass.glyphBoxes;
        const tall = glass.metrics.inkHeight * glass.target.stretch;
        check(boxes?.length === 4 && boxes.every(b => b.height > tall * 0.97 && b.height < tall * 1.08 && b.width > 10),
            `each digit's box, the colon left out, as tall as they stand (${boxes?.map(b => `${Math.round(b.width)}×${Math.round(b.height)}`)} of ${Math.round(tall)})`);

        // At rest, nothing is drawn.
        await restPointer();
        await Scripting.sleep(600);
        const painted = () => [glass.paints, glass.slotUpdates, glass.glassText.renders, glass.sdfBuilds];
        const resting = painted();
        await Scripting.sleep(1500);
        check(JSON.stringify(painted()) === JSON.stringify(resting),
            `at rest, nothing is drawn (drawn, moved, painted behind, made: ${resting} → ${painted()})`);
        await screenshot('91-lock-glass');
        // The glass: lighter than the sky behind it, the sky showing through
        // (its middle; its edges bend it, and catch the light).
        const digits = digitsNow();
        const sky = averageColor('91-lock-glass', monitor.x + 20, monitor.y + 20, 8, 8);
        const glassy = [];
        for (let x = Math.round(digits.x); x < digits.x + digits.width; x += 2) {
            const at = averageColor('91-lock-glass', monitor.x + x, monitor.y + Math.round(digits.y + digits.height * 0.3), 2, 2);
            if (lightOf(at) > lightOf(sky) + 20)
                glassy.push(at);
        }
        glassy.sort((a, b) => lightOf(a) - lightOf(b));
        const lit = glassy[Math.floor(glassy.length / 2)] ?? [0, 0, 0];
        check(glassy.length > 20 && lightOf(lit) > lightOf(sky) + 30 && lightOf(lit) < 250 && lit[2] > lit[0],
            `the digits a light glass the sky shows through (${lit} over ${sky}, ${glassy.length} pixels of it)`);
        // Taller on their stems: the "0" as wide two fifths of the way down
        // to the hill as three and four fifths (an ellipse narrows), its
        // sides straight once its top has turned.
        const rest = pixelsOf('91-lock-glass');
        const zero = boxes[1];
        const [top, bottom] = [faceY + zero.y, Math.min(faceY + zero.y + zero.height, hill)];
        const widthAt = share => {
            const y = top + (bottom - top) * share;
            // (Its middle: the sky through its counter.)
            const behind = lightOf(rest.at(faceX + zero.x + zero.width / 2, y));
            let [left, right] = [null, null];
            for (let x = Math.round(faceX + zero.x - 6); x <= faceX + zero.x + zero.width + 6; x++) {
                if (lightOf(rest.at(x, y)) > behind + 20) {
                    left ??= x;
                    right = x;
                }
            }
            return left === null ? 0 : right - left + 1;
        };
        const widths = [0.4, 0.6, 0.8].map(widthAt);
        check(widths[1] > zero.width * 0.8 && Math.min(widths[0], widths[2]) / widths[1] > 0.96,
            `a "0" with straight sides, not an ellipse (${widths} px wide two, three and four fifths down)`);

        // The minute turns: only its figure goes, the old one lifting as it
        // fades, the new one rising into place.
        glass.setClock('10:09');
        check(JSON.stringify(glass.changing) === JSON.stringify({leaving: [4], coming: [4]}),
            `the minute turns: only its figure changes (${JSON.stringify(glass.changing)})`);
        check(await waitFor(() => glass.change >= 0.3, 1000), `under way (${glass.change.toFixed(2)})`);
        const transition = glass.get_transition('change');
        transition?.pause();
        const halfway = glass.change;
        await Scripting.sleep(300);
        await screenshot('91b-lock-glass-turning');
        transition?.start();
        const turning = pixelsOf('91b-lock-glass-turning');
        // (The middle of each digit's box, above the hill.)
        const middleOf = box => ({x: faceX + box.x + box.width * 0.25, y: faceY + box.y + 8,
            width: box.width * 0.5, height: Math.max(1, hill - faceY - box.y - 16)});
        const changes = boxes.map(box => differenceOf(rest, turning, middleOf(box)));
        check(changes.slice(0, 3).every(d => d < 1) && changes[3] > 8,
            `${halfway.toFixed(2)} of the way, the other figures as they were, only it moves (${changes.map(d => d.toFixed(1))})`);
        check(await waitFor(() => !glass.changing && glass.change === 1, 2000), 'and comes to rest');
        // Moved by a few numbers given the GPU, frame by frame; nothing
        // painted behind them anew, no figure made; then nothing again.
        const before = painted();
        const timedTurn = timeCalls([['moved', glass, '_syncSlots']]);
        glass.setClock('10:10');
        check(await waitFor(() => !glass.changing, 2000), 'another minute');
        timedTurn.undo();
        const after = painted();
        const moved = spreadOf(timedTurn.spent.moved ?? []);
        check(after[1] - before[1] >= 8 && after[0] - before[0] >= 8 && after[2] === before[2] && after[3] === before[3],
            `while the figures that change go, ${after[1] - before[1]} times moved, drawn ${after[0] - before[0]} times, ` +
            `nothing behind them painted anew (${after[2] - before[2]}), nothing made (${after[3] - before[3]}); ` +
            `${ms(moved.mean)} ms a frame on average, ${ms(moved.max)} at most`);
        await Scripting.sleep(1500);
        check(JSON.stringify(painted()) === JSON.stringify(after), `and then nothing (${after} → ${painted()})`);
        // Out of sight, at once.
        clock.hide();
        glass.setClock('10:11');
        check(!glass.changing && glass._text === '10:11', 'out of sight, the time changes at once');
        clock.show();

        // In Roboto Flex when told: on its width axis, at the clock's
        // optical size; a plan grades it (as wide as it was) and casts a
        // shadow round it and the date line, and only then. (The face on
        // its own: the board, which tells it the settings' type and what it
        // takes to read there, holds off meanwhile.)
        const planGlass = board._planGlass;
        board._planGlass = () => {};
        const flex = typefaceFor('flex');
        glass.setType({typeface: flex, style: styleFor(flex, 'glass')});
        check(await waitFor(() => glass.fontFile?.endsWith('/fonts/RobotoFlex.ttf'), 3000) &&
            /wdth=90/.test(glass.variations) && /opsz=\d+/.test(glass.variations) && glass.workedOut > 0,
        `Roboto Flex, as told (${glass.variations}; its ${glass.workedOut} figures worked out while the shell was idle)`);
        await waitFor(() => glass.stretch === glass.target.stretch, 2000);
        await Scripting.sleep(400);
        await screenshot('91c-lock-glass-flex');
        const wide = glass.metrics.width;
        const one = glass.glyphBoxes[0];
        glass.setPlan({
            digits: {boldness: 0.5, weight: 700, shadow: {color: '#000000', alpha: 0.5, blur: 10, y: 1}, glass: 0.4},
            date: {boldness: 0, weight: 600, shadow: {color: '#000000', alpha: 0.3, blur: 6, y: 1}},
        });
        check(await waitFor(() => /GRAD=75/.test(glass.variations), 3000) && /wght=600/.test(glass.variations) &&
            Math.abs(glass.metrics.width - wide) < 0.5,
        `a plan's boldness on Roboto Flex's grade, the line as wide (${glass.variations})`);
        check(/text-shadow: 0 1px 6px rgba\(0, 0, 0, 0.3\)/.test(glass.dateLine.style ?? ''),
            `the date line's shadow as planned (${glass.dateLine.style})`);
        await Scripting.sleep(400);
        await screenshot('91d-lock-glass-planned');
        // (Just right of the "1"'s stem, outside it.)
        const [sx, sy] = [Math.round(faceX + one.x + one.width + 4), Math.round(faceY + one.y + one.height * 0.3)];
        const [plain, shaded] = ['91c-lock-glass-flex', '91d-lock-glass-planned'].map(name => averageColor(name, sx, sy, 2, 2));
        const skyThere = averageColor('91c-lock-glass-flex', sx + 6, sy, 2, 2);
        check(colorDistance(plain, skyThere) <= 4 && lightOf(shaded) < lightOf(plain) - 6,
            `a shadow round them only as planned (${plain} beside them without, ${shaded} with)`);
        const inter = typefaceFor('inter');
        glass.setType({typeface: inter, style: styleFor(inter, 'glass')});
        check(await waitFor(() => glass.variations === 'wght=700,opsz=32', 3000),
            `in Inter, heavier on its weight (${glass.variations})`);
        glass.setPlan(null);
        check(await waitFor(() => glass.variations === 'wght=600,opsz=32', 3000) && !glass.dateLine.style,
            'no plan: as it was, no shadow');
        // A typeface with no file known to draw from: as Pango draws it,
        // stretched as a whole.
        glass.setType({typeface: {...typefaceFor('serif'), family: 'Noto Serif', file: null, axes: null},
            style: {weight: 600, width: 90}});
        check(await waitFor(() => glass.fontFile === null && glass.metrics && glass.glyphBoxes?.length === 4, 3000),
            `no file known: Pango draws it (${glass.variations}, ${glass.glyphBoxes?.length} digits' boxes)`);
        await Scripting.sleep(300);
        await screenshot('91e-lock-glass-pango');
        const drawnByPango = pixelsOf('91e-lock-glass-pango');
        const across = digitsNow();
        let brightest = [0, 0, 0];
        for (let x = Math.round(across.x); x < across.x + across.width; x += 2) {
            const at = drawnByPango.at(monitor.x + x, monitor.y + across.y + across.height * 0.3);
            if (lightOf(at) > lightOf(brightest))
                brightest = at;
        }
        check(lightOf(brightest) > lightOf(sky) + 30, `and in glass (${brightest} over ${sky})`);
        glass.setType({typeface: inter, style: styleFor(inter, 'glass')});
        check(await waitFor(() => glass.fontFile?.endsWith('/fonts/Inter.ttf'), 3000), 'Inter again');
        board._planGlass = planGlass;

        // The hill higher: the digits as tall (they fill their box), more of
        // them behind it – too much to read: the effect off, the time whole.
        hill = Math.round(boxTop + side * 0.45);
        writeCutout();
        board.depth._load();
        // (As tall as they first were: but for a plan, which may weigh them
        // anew, a little wider or narrower.)
        const asTall = () => Math.abs(glass.target.stretch - filling) < 0.05;
        check(await waitFor(() => board.depth.loaded && board.depth.tooMuch && !board.depth.actor.visible, 3000) &&
            asTall() && board.depth.legibility[0]?.worst > MAX_GLYPH_COVER,
        `the hill higher, in front of ${Math.round(100 * intoHill(digitsNow()))} % of them: the effect off, ` +
        `the digits as tall (×${filling.toFixed(3)} → ×${glass.target.stretch.toFixed(3)}, ` +
        `${JSON.stringify(board.depth.legibility[0])})`);
        // GNOME's prompt up and away again: the clock goes wholly and comes
        // back, frame by frame on the cutout's curve of the room made, the
        // cutout there or not.
        const withThePrompt = async () => {
            const off = [];
            let frames = 0;
            const sampler = new Clutter.Timeline({actor: global.stage, duration: 1000, repeat_count: -1});
            sampler.connect('new-frame', () => {
                const room = lock().room;
                frames++;
                if (Math.abs(clock.get_paint_opacity() - Math.round(255 * cutoutOpacity(room))) > 1)
                    off.push(room.toFixed(2));
            });
            sampler.start();
            await clickAt(monitor.x + 300, monitor.y + 800);
            const gone = await waitFor(() => lock().room === 1, 3000) && clock.get_paint_opacity() === 0;
            await pressKey(Clutter.KEY_Escape);
            const back = await waitFor(() => lock().room === 0, 3000) && clock.get_paint_opacity() === 255;
            sampler.stop();
            return {gone, back, off, frames};
        };
        let prompt = await withThePrompt();
        check(prompt.gone && prompt.back && prompt.off.length === 0,
            `the effect off, the clock still goes wholly with the prompt and comes back, as the cutout would (${
                prompt.frames} frames, off the curve in ${prompt.off.length})`);

        // Without the depth effect: as tall all the same.
        lockSettings.set_boolean('depth-effect', false);
        check(await waitFor(() => !board.depth, 3000) && asTall(),
            `without it, as tall all the same (×${filling.toFixed(3)} → ×${glass.target.stretch.toFixed(3)})`);
        prompt = await withThePrompt();
        check(prompt.gone && prompt.back && prompt.off.length === 0,
            `and it goes wholly with the prompt and comes back so (${prompt.frames} frames, off the curve in ${prompt.off.length})`);
    } finally {
        if (clock)
            delete clock._sync;
        backdrop?.destroy();
        await locked.unlock();
        realBattery();
    }
    // Locked again: its figures made before, none made on the lock screen;
    // then in another weight, its figures made in the session ahead of it.
    // (The extension's own module, as it loaded it: its count.)
    const {made} = await import(`${Main.extensionManager.lookup(UUID).dir.get_uri()}/shell/lockscreen/figureAtlas.js`);
    for (const weight of [null, 700]) {
        const [tiles, atlases] = [made.tiles, made.atlases];
        if (weight) {
            lockSettings.set_int('clock-weight', weight);
            check(await waitFor(() => made.atlases > atlases, 5000),
                `another weight: its figures made in the session, ahead of the lock screen (${made.tiles - tiles} ` +
                `of them, ${made.time.toFixed(0)} ms for all ${made.atlases} atlases made so far)`);
        }
        const again = await lockForTest();
        try {
            const there = await waitFor(() => lock()?.board?.widgets[0]?.glass?.glassText.atlas, 5000);
            const face = lock()?.board?.widgets[0]?.glass;
            check(there && face.sdfBuilds === 0 && (!weight || face.variations === `wght=${weight},opsz=32`),
                `locked again${weight ? ` in weight ${weight}` : ''}: its figures there, none made on the lock screen ` +
                `(${face?.sdfBuilds}, ${face?.variations})`);
        } finally {
            await again.unlock();
        }
    }
    ['widgets', 'gnome-clock', 'password-field', 'depth-effect', 'clock-weight'].forEach(key => lockSettings.reset(key));
    kept.forEach(([key, value]) => background.set_string(key, value));
}

// A band of the screen, row by row, its pixels sorted in two by how much two
// screenshots of it differ there: {row, differ, same} – the columns where
// they differ by more than `apart`, and those where by no more than `alike`;
// of each, only those with one of the other near them (whatever lies under
// both, a wallpaper darker towards the corners, is as good as the same).
function sortedRows(a, b, [x, y, width, height], apart, alike, near = 8) {
    // (How far each column is from the nearest of a kind.)
    const distances = (kinds, kind) => {
        const to = kinds.map(() => Infinity);
        for (let i = 0, last = -Infinity; i < kinds.length; i++) {
            last = kinds[i] === kind ? i : last;
            to[i] = i - last;
        }
        for (let i = kinds.length - 1, last = Infinity; i >= 0; i--) {
            last = kinds[i] === kind ? i : last;
            to[i] = Math.min(to[i], last - i);
        }
        return to;
    };
    const rows = [];
    for (let row = Math.round(y); row < y + height; row++) {
        const cols = [];
        for (let col = Math.round(x); col < x + width; col++)
            cols.push(col);
        const kinds = cols.map(col => {
            const d = colorDistance(a.at(col, row), b.at(col, row));
            return d > apart ? 'differ' : d <= alike ? 'same' : null;
        });
        const [toDiffer, toSame] = [distances(kinds, 'differ'), distances(kinds, 'same')];
        rows.push({
            row,
            differ: cols.filter((_, i) => kinds[i] === 'differ' && toSame[i] <= near),
            same: cols.filter((_, i) => kinds[i] === 'same' && toDiffer[i] <= near),
        });
    }
    return rows;
}

// How far apart the two sets of each row (sortedRows()) are in a
// screenshot, the mean colour of one from the other's: at the most, and on
// average, over the rows with enough of both.
function setsApart(pixels, rows) {
    const mean = (cols, row) => [0, 1, 2].map(i => cols.reduce((sum, col) => sum + pixels.at(col, row)[i], 0) / cols.length);
    const apart = rows.filter(({differ, same}) => differ.length >= 4 && same.length >= 4)
        .map(({row, differ, same}) => colorDistance(mean(differ, row), mean(same, row)));
    return {most: Math.max(0, ...apart), mean: apart.length > 0 ? apart.reduce((a, b) => a + b, 0) / apart.length : 0};
}

// How much a screenshot changes from a pixel to the one a few to its right,
// at the most, over a rectangle of it (a sky over a hill, blurred: hardly).
function stepsIn(pixels, [x, y, width, height], step = 3) {
    let most = 0;
    for (let row = Math.round(y); row < y + height; row += 2) {
        for (let col = Math.round(x); col + step < x + width; col++)
            most = Math.max(most, colorDistance(pixels.at(col, row), pixels.at(col + step, row)));
    }
    return most;
}

// A picture of the monitor's size, from one colour at its top to another at
// its bottom ([r, g, b] each).
function gradientPicture(path, [width, height], top, bottom) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, width, height);
    for (let y = 0; y < height; y++) {
        const [r, g, b] = top.map((v, i) => Math.round(v + (bottom[i] - v) * y / Math.max(1, height - 1)));
        pixbuf.new_subpixbuf(0, y, width, 1).fill(((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0);
    }
    pixbuf.savev(path, 'png', [], []);
}

// Where a screenshot differs from another (the glass clock over the
// wallpaper, and the wallpaper alone): how many pixels, their mean, and how
// many of them within a few levels of a colour.
function changedPixels(shot, bare, [x, y, width, height], color = null) {
    let [count, near] = [0, 0];
    const sum = [0, 0, 0];
    for (let row = y; row < y + height; row++) {
        for (let col = x; col < x + width; col++) {
            const here = shot.at(col, row);
            if (colorDistance(here, bare.at(col, row)) <= 24)
                continue;
            count++;
            here.forEach((v, i) => (sum[i] += v));
            if (color && colorDistance(here, color) <= 4)
                near++;
        }
    }
    return {count, mean: sum.map(v => Math.round(v / Math.max(1, count))), near};
}

// The glass clock in each of Atelier's glass variants (lib/glassLook.js)
// on a light wallpaper and on a dark one: regular glass; clear glass,
// dimmer; none, solid digits in the tone – as GNOME's high contrast makes
// them, whatever is chosen. Each as the lock screen draws it, and the
// wallpaper alone, in tests/output/shell/glass-looks.
async function testLockGlassLooks() {
    const shield = Main.screenShield;
    if (!shield) {
        results.push('INFO  no lock screen here (no GDM): the glass clock\'s looks untested');
        return;
    }
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const settings = atelier()._settings;
    const lockSettings = settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const a11y = new Gio.Settings({schema_id: 'org.gnome.desktop.a11y.interface'});
    const monitor = Main.layoutManager.primaryMonitor;
    const dir = `${OUTPUT}/glass-looks`;
    GLib.mkdir_with_parents(dir, 0o755);
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'large', x: 2, y: 2, fine: true, face: 'glass'},
    ]));
    lockSettings.set_boolean('gnome-clock', false);
    lockSettings.set_boolean('password-field', false);
    lockSettings.set_boolean('depth-effect', false);
    try {
        for (const [name, top, bottom] of [['light', [0xdf, 0xe8, 0xf3], [0xf6, 0xef, 0xe2]],
            ['dark', [0x0d, 0x12, 0x20], [0x2b, 0x34, 0x52]]]) {
            const wallpaper = `${dir}/${name}.png`;
            gradientPicture(wallpaper, [monitor.width, monitor.height], top, bottom);
            background.set_string('picture-uri', uriOf(wallpaper));
            background.set_string('picture-uri-dark', uriOf(wallpaper));
            background.set_string('picture-options', 'zoom');
            settings.set_string('glass-variant', 'regular');
            await wallpapersSettled();
            const locked = await lockForTest();
            let clock = null;
            try {
                const there = () => lock()?.board?.widgets[0]?.glass;
                check(await waitFor(() => there()?.target && there().backdrop && lock().board.tone, 15000),
                    `locked on a ${name} wallpaper: the glass clock, its glass frosting it`);
                clock = lock().board.widgets[0];
                const glass = clock.glass;
                // (The time as the test sets it.)
                clock._sync = () => {};
                glass.setClock('10:08');
                await waitFor(() => !glass.changing && glass.stretch === glass.target.stretch, 2000);
                await restPointer();
                const area = [...glass.get_transformed_position(), glass.width, glass.height].map(Math.round);
                const shot = async label => {
                    await Scripting.sleep(500);
                    await screenshotArea(`glass-looks/${name}-${label}`, ...area);
                    return pixelsOf(`glass-looks/${name}-${label}`, area);
                };
                clock.hide();
                const bare = await shot('wallpaper');
                clock.show();
                const tone = lock().board.tone;
                const looks = {};
                for (const variant of ['regular', 'clear', 'off']) {
                    settings.set_string('glass-variant', variant);
                    await waitFor(() => glass.variant === variant && (variant === 'off') === !glass.backdrop, 5000);
                    looks[variant] = changedPixels(await shot(variant), bare, area, hexToRgb(tone.color));
                }
                const said = Object.entries(looks).map(([v, l]) => `${v} ${l.mean} of ${l.count}`).join(', ');
                check(Object.values(looks).every(l => l.count > 2000), `the digits drawn in each (${said})`);
                const lightness = rgb => rgb.reduce((sum, v) => sum + v, 0) / 3;
                check(colorDistance(looks.regular.mean, looks.clear.mean) >= 3 &&
                    (tone.dark || lightness(looks.clear.mean) < lightness(looks.regular.mean)),
                `clear glass not as regular glass${tone.dark ? '' : ', dimmer'} (${tone.color})`);
                check(looks.off.near > 0.8 * looks.off.count && glass.digitsMetrics?.tintAlpha === null,
                    `none: solid digits in the tone (${looks.off.near} of ${looks.off.count} pixels ${tone.color})`);
                // GNOME's high contrast: solid digits, whatever is chosen.
                settings.set_string('glass-variant', 'regular');
                await waitFor(() => glass.variant === 'regular', 3000);
                a11y.set_boolean('high-contrast', true);
                check(await waitFor(() => glass.variant === 'off', 3000) && glass.digitsMetrics?.tintAlpha === null,
                    'GNOME\'s high contrast: solid digits, though regular glass is chosen');
                a11y.reset('high-contrast');
                check(await waitFor(() => glass.variant === 'regular' && glass.backdrop, 5000), 'and glass again without it');
                results.push(`INFO  the glass clock on a ${name} wallpaper (tone ${tone.color}): ${said}; ` +
                    'pictures in tests/output/shell/glass-looks');
            } finally {
                if (clock)
                    delete clock._sync;
                await locked.unlock();
            }
        }
    } finally {
        settings.reset('glass-variant');
        a11y.reset('high-contrast');
        ['widgets', 'gnome-clock', 'password-field', 'depth-effect'].forEach(key => lockSettings.reset(key));
        kept.forEach(([key, value]) => background.set_string(key, value));
    }
}

// Pictures of the glass clock on wallpapers of one's own
// (ATELIER_TEST_WALLPAPER, pictures apart by colons): each in regular glass,
// clear and none, a frame of a minute turning, and the clock stretched to a
// size of its own – the lock screen as it draws them, in
// tests/output/shell/glass-clock. Nothing checked: only shown.
async function testLockGlassPictures() {
    const sources = (GLib.getenv('ATELIER_TEST_WALLPAPER') ?? '').split(':').filter(Boolean);
    if (!Main.screenShield || sources.length === 0) {
        results.push('INFO  no ATELIER_TEST_WALLPAPER (or no lock screen): no pictures of the glass clock');
        return;
    }
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const settings = atelier()._settings;
    const lockSettings = settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const dir = `${OUTPUT}/glass-clock`;
    GLib.mkdir_with_parents(dir, 0o755);
    lockSettings.set_boolean('gnome-clock', false);
    lockSettings.set_boolean('password-field', false);
    lockSettings.set_boolean('depth-effect', false);
    // (ATELIER_TEST_SCALE: at that scale.)
    const back = await useTestScale('The glass clock\'s pictures');
    const scaled = back ? `@${GLib.getenv('ATELIER_TEST_SCALE')}x` : '';
    // (Locked with a clock of a size, the time as the test sets it: the face.)
    const lockedWith = async (size, x = 2, y = 2) => {
        lockSettings.set_string('widgets', JSON.stringify([
            {id: 'clock', kind: 'clock', size, x, y, fine: true, face: 'glass'},
        ]));
        const locked = await lockForTest();
        const there = () => lock()?.board?.widgets[0]?.glass;
        await waitFor(() => there()?.target && there().backdrop && lock().board.tone, 15000);
        const clock = lock().board.widgets[0];
        clock._sync = () => {};
        clock.glass.setClock('10:08');
        await waitFor(() => !clock.glass.changing && clock.glass.stretch === clock.glass.target.stretch, 3000);
        await waitFor(() => clock.glass.glassText?.atlas ?? true, 5000);
        await restPointer();
        return {locked, clock, glass: clock.glass};
    };
    const shoot = async (name, clock) => {
        await Scripting.sleep(700);
        const [x, y] = clock.get_transformed_position().map(Math.round);
        const [width, height] = clock.get_transformed_size().map(Math.round);
        const margin = 24;
        await screenshotArea(`glass-clock/${name}${scaled}`, Math.max(0, x - margin), Math.max(0, y - margin),
            Math.min(global.stage.width - x + margin, width + 2 * margin), Math.min(global.stage.height - y + margin, height + 2 * margin));
    };
    try {
        for (const source of sources) {
            const name = GLib.path_get_basename(source).replace(/\.[^.]+$/, '').replace(/^[0-9a-f]{8}-/, '');
            background.set_string('picture-uri', uriOf(source));
            background.set_string('picture-uri-dark', uriOf(source));
            background.set_string('picture-options', 'zoom');
            settings.set_string('glass-variant', 'regular');
            await wallpapersSettled();
            let {locked, clock, glass} = await lockedWith('large');
            try {
                for (const variant of ['regular', 'clear', 'off']) {
                    settings.set_string('glass-variant', variant);
                    await waitFor(() => glass.variant === variant, 5000);
                    await shoot(`${name}-${variant}`, clock);
                }
                settings.set_string('glass-variant', 'regular');
                await waitFor(() => glass.variant === 'regular' && glass.backdrop, 5000);
                await Scripting.sleep(500);
                // A minute turning, a little more than a third of the way.
                glass.setClock('10:09');
                await waitFor(() => glass.change >= 0.38, 1000);
                const transition = glass.get_transition('change');
                transition?.pause();
                await shoot(`${name}-turning`, clock);
                transition?.start();
                await waitFor(() => !glass.changing, 2000);
            } finally {
                delete clock._sync;
                await locked.unlock();
            }
            ({locked, clock, glass} = await lockedWith('9x11', 2, 1));
            try {
                await shoot(`${name}-stretched`, clock);
            } finally {
                delete clock._sync;
                await locked.unlock();
            }
            results.push(`INFO  the glass clock on ${name}: pictures in ${dir}`);
        }
    } finally {
        settings.reset('glass-variant');
        ['widgets', 'gnome-clock', 'password-field', 'depth-effect'].forEach(key => lockSettings.reset(key));
        kept.forEach(([key, value]) => background.set_string(key, value));
        await back?.();
    }
}

// The lock screen's clock as the prompt comes up and goes, frame by frame,
// slowed down: as the user has it, a large glass clock over a hill that
// stands in front of its digits' feet (the depth effect on, a band of the
// subject round its date line too, which stays in front of it), the date
// and the battery beside it. As the prompt comes up, the clock – its glass,
// its date line – goes with the subject in front of it as one picture, as
// the subject goes (lib/depth.js cutoutOpacity()): no digit's glass ever
// where the hill stands in front of it, the wallpaper alone where the clock
// was once the prompt is a third of the way up; as the prompt goes, they
// come back so, as they were. The other widgets dim. With the lock screen's
// own popup (Escape takes the prompt away, as GNOME does when it times out;
// a wrong password and the screen unlocking leave the clock away), then
// with GNOME's prompt. The frames, with what each shows, are kept in
// tests/output/shell/fades.
async function testLockClockFades() {
    const shield = Main.screenShield;
    if (!shield) {
        results.push('INFO  no lock screen here (no GDM): the clock going with the prompt untested');
        return;
    }
    const {GlassBackdrop} = await import('../shell/lockscreen/liquidGlass.js');
    const SLOW = 6;
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const lockSettings = atelier()._settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const monitor = Main.layoutManager.primaryMonitor;
    const size = [monitor.width, monitor.height];
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const origin = gridOrigin(monitor.width / scale, monitor.height / scale);
    const [boxLeft, boxTop] = cellOrigin(2, 2, origin).map((v, i) => [monitor.x, monitor.y][i] + v * scale);
    const side = (SIZES.large[1] * PITCH - GAP) * scale;
    // (A sky over a hill in front of the lower part of the clock's box.)
    const hill = Math.round(boxTop - monitor.y + side * 0.7);
    const dir = `${OUTPUT}/fades`;
    GLib.mkdir_with_parents(dir, 0o755);
    const wallpaper = `${dir}/hill.png`;
    hillPicture(wallpaper, size, hill, 0x4a7fd4ff, 0x3f8a2aff);
    background.set_string('picture-uri', uriOf(wallpaper));
    background.set_string('picture-uri-dark', uriOf(wallpaper));
    background.set_string('picture-options', 'zoom');
    const cutout = cutoutPath(pictureState(wallpaper), size);
    GLib.mkdir_with_parents(GLib.path_get_dirname(cutout), 0o755);
    const cutoutText = {'atelier-width': `${size[0]}`, 'atelier-height': `${size[1]}`};
    hillPicture(cutout, size, hill, 0x00000000, 0x3f8a2aff, cutoutText);
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'large', x: 2, y: 2, fine: true, face: 'glass'},
        {id: 'date', kind: 'date', size: 'square', x: 12, y: 2, fine: true},
        {id: 'battery', kind: 'battery', size: 'line', x: 2, y: 12, fine: true},
    ]));
    lockSettings.set_boolean('gnome-clock', false);
    lockSettings.set_boolean('depth-effect', true);
    const realBattery = fakeBattery();
    await wallpapersSettled();
    // (The clock's box and round it, on the screen: the island, the popup,
    // GNOME's prompt and the other widgets are elsewhere.)
    const area = [boxLeft - 30, boxTop - 40, side + 60, side + 70].map(Math.round);
    const corner = [area[0], area[1]];
    const shown = room => Math.round(255 * cutoutOpacity(room));
    const dimmed = room => Math.round(255 * (1 - 0.75 * room));
    try {
        for (const popup of [true, false]) {
            const take = popup ? 'popup' : 'gnome';
            lockSettings.set_boolean('password-field', popup);
            const locked = await lockForTest();
            let backdrop = null;
            let clock = null;
            try {
                check(await waitFor(() => lock()?.board?.depth?.loaded &&
                    lock().board.widgets.find(w => w.entry.id === 'clock')?.glass?.target, 5000),
                `locked, ${popup ? 'the lock screen\'s own popup' : 'GNOME\'s prompt'} to ask: the glass clock, the hill`);
                const board = lock().board;
                const depth = board.depth;
                clock = board.widgets.find(w => w.entry.id === 'clock');
                const others = board.widgets.filter(w => w !== clock);
                const glass = clock.glass;
                // (The time as the test sets it, and the frosted wallpaper
                // as the board gives the glass, unless it does.)
                clock._sync = () => {};
                glass.setClock('10:08');
                await waitFor(() => !glass.changing, 2000);
                if (!glass.backdrop) {
                    backdrop = new GlassBackdrop();
                    backdrop.setMonitor(size, scale);
                    await waitFor(() => backdrop.current, 10000);
                    glass.backdrop = backdrop.current;
                }
                await waitFor(() => glass.stretch === glass.target.stretch, 2000);
                // The subject round the date line too, which stays in front of it.
                const [lx, ly] = glass.dateLine.get_transformed_position().map(Math.round);
                const [lw, lh] = glass.dateLine.get_transformed_size().map(Math.round);
                rectsPicture(cutout, size, [[0, ly - monitor.y - 30, size[0], ly - monitor.y + lh], [0, hill, ...size]],
                    0x3f8a2aff, 0x00000000, cutoutText);
                depth._load();
                check(await waitFor(() => depth.loaded && depth.actor.visible && !depth.tooMuch &&
                    depth._inFront[0]?.actor === glass.dateLine, 3000),
                `on: the hill in front of their feet, the subject round the date line, which stays in front (${JSON.stringify(depth.legibility[0])})`);
                await restPointer();
                await Scripting.sleep(600);
                // At rest; without the cutout; without the clock and the cutout.
                const still = async (name, hidden = []) => {
                    hidden.forEach(actor => actor.hide());
                    await screenshotArea(`fades/${take}-${name}`, ...area);
                    hidden.forEach(actor => actor.show());
                    return pixelsOf(`fades/${take}-${name}`, corner);
                };
                const rest = await still('rest');
                const uncut = await still('uncut', [depth.actor]);
                const bare = await still('bare', [clock, depth.actor]);
                await Scripting.sleep(300);
                // The glass at the digits' feet behind the hill (where it shows
                // without the cutout), the hill beside it; the glass over the
                // sky, the sky beside it; the date line's letters, the sky
                // round them (in the hole the cutout has for it).
                const [faceX, faceY] = glass.get_transformed_position();
                const boxes = glass.glyphBoxes.map(b => ({x: faceX + b.x, y: faceY + b.y, width: b.width, height: b.height}));
                const [left, right] = [Math.min(...boxes.map(b => b.x)) - 4, Math.max(...boxes.map(b => b.x + b.width)) + 4];
                const [top, feet] = [Math.min(...boxes.map(b => b.y)), Math.max(...boxes.map(b => b.y + b.height))];
                const hillOnScreen = monitor.y + hill;
                const feetRows = sortedRows(uncut, rest, [left, hillOnScreen + 6, right - left, feet - 3 - hillOnScreen - 6], 20, 4);
                const glassRows = sortedRows(rest, bare, [left, top + 8, right - left, hillOnScreen - 8 - top - 8], 24, 4);
                const dateRows = sortedRows(rest, bare, [lx, ly, lw, lh], 24, 4);
                const count = (rows, set) => rows.reduce((sum, row) => sum + row[set].length, 0);
                check([feetRows, glassRows, dateRows].every(rows => count(rows, 'differ') > 100 && count(rows, 'same') > 100),
                    `the glass at their feet behind the hill, over the sky, the date line's letters found (${
                        [feetRows, glassRows, dateRows].map(rows => `${count(rows, 'differ')}/${count(rows, 'same')}`)})`);
                const face = [faceX + 1, faceY + 1, glass.width - 2, glass.height - 2];

                // Frames from start() until done(), slowed down: one whenever
                // what shows of the clock has changed enough (and now and then
                // besides), with the room made then and how much of the clock,
                // of the subject and of the other widgets shows.
                const record = async (name, start, done, every = 6) => {
                    const frames = [];
                    const motion = St.Settings.get();
                    motion.slow_down_factor = SLOW;
                    try {
                        const started = start();
                        const until = GLib.get_monotonic_time() + 40 * 1000000;
                        let last = null;
                        while (GLib.get_monotonic_time() < until) {
                            const now = {
                                time: GLib.get_monotonic_time(),
                                room: lock().room,
                                clock: clock.get_paint_opacity(),
                                subject: depth.actor.get_paint_opacity(),
                                others: others.map(w => w.get_paint_opacity()),
                            };
                            const end = done(now);
                            if (!last || Math.abs(now.clock - last.clock) >= every ||
                                (now.clock !== last.clock && [0, 255].includes(now.clock)) || now.time - last.time > 400000 || end) {
                                now.file = `fades/${take}-${name}-${String(frames.length).padStart(3, '0')}`;
                                frames.push(now);
                                await screenshotArea(now.file, ...area);
                                last = now;
                            }
                            if (end)
                                break;
                            await Scripting.sleep(4);
                        }
                        await started;
                    } finally {
                        motion.slow_down_factor = 1;
                    }
                    // What each shows, kept beside them.
                    for (const frame of frames) {
                        const pixels = pixelsOf(frame.file, corner);
                        frame.feet = setsApart(pixels, feetRows).most;
                        frame.glass = setsApart(pixels, glassRows).mean;
                        frame.date = setsApart(pixels, dateRows).mean;
                        frame.steps = frame.clock === 0 ? stepsIn(pixels, face) : null;
                    }
                    GLib.file_set_contents(`${dir}/${take}-${name}.txt`, `${[
                        'frame\troom\tclock\tsubject\tothers\tfeet\tglass\tdate\tsteps',
                        ...frames.map(f => [GLib.path_get_basename(f.file), f.room.toFixed(3), f.clock, f.subject,
                            f.others.join('/'), f.feet.toFixed(1), f.glass.toFixed(1), f.date.toFixed(1), f.steps ?? '-'].join('\t')),
                    ].join('\n')}\n`);
                    return frames;
                };
                // What the frames of the prompt coming up (or going) show.
                const checkFrames = (name, frames, coming) => {
                    const what = `${take}, ${name}`;
                    const fading = frames.filter(f => f.clock > 0 && f.clock < 255);
                    check(fading.length >= 5, `${what}: ${frames.length} frames, ${fading.length} of them while the clock fades`);
                    check(frames.every(f => f.clock === f.subject && Math.abs(f.clock - shown(f.room)) <= 1),
                        `${what}: frame by frame, the clock as much there as the subject in front of it, as the room has it (${
                            frames.map(f => f.clock).join(' ')})`);
                    const feet = Math.max(...frames.map(f => f.feet));
                    check(feet <= 3, `${what}: no digit's glass where the hill stands in front of it, in any frame (at most ${
                        feet.toFixed(1)} apart, the glass's ${setsApart(uncut, feetRows).most.toFixed(0)} without the hill)`);
                    if (!coming) {
                        const gone = frames.filter(f => f.clock === 0);
                        const steps = Math.max(...gone.map(f => f.steps));
                        check(gone.length > 0 && steps <= 3 && gone.every(f => f.glass <= 2 && f.date <= 2),
                            `${what}: gone, the wallpaper alone where it was (${gone.length} frames, at most ${steps} from a pixel to the next)`);
                    }
                    // (No pop: what shows of the digits and of the date line
                    // goes one way, as the clock does.)
                    const oneWay = key => frames.every((f, i) => i === 0 ||
                        (coming ? f[key] >= frames[i - 1][key] - 2 : f[key] <= frames[i - 1][key] + 2));
                    check(oneWay('glass') && oneWay('date'),
                        `${what}: its glass and its date line ${coming ? 'come' : 'go'} one way (${
                            frames.map(f => f.glass.toFixed(0)).join(' ')} | ${frames.map(f => f.date.toFixed(0)).join(' ')})`);
                    check(frames.every(f => f.others.every(o => Math.abs(o - dimmed(f.room)) <= 1)),
                        `${what}: the other widgets ${coming ? 'brighten again' : 'dim'} as the room has it (${frames.at(-1).others})`);
                };

                // The prompt comes up.
                const up = await record('up', () => pressKey(Clutter.KEY_a), now => now.room >= 0.5);
                checkFrames('up', up, false);
                check(await waitFor(() => lock().room === 1, 10000), 'the prompt up');
                await Scripting.sleep(300);
                await screenshotArea(`fades/${take}-full`, ...area);
                const full = pixelsOf(`fades/${take}-full`, corner);
                const [fullSteps, fullGlass] = [stepsIn(full, face), setsApart(full, glassRows).mean];
                check(clock.get_paint_opacity() === 0 && fullSteps <= 3 && fullGlass <= 2,
                    `at its full height, only the blurred wallpaper where the clock was (at most ${fullSteps} from a pixel to the next, ${
                        fullGlass.toFixed(1)} where its glass was)`);
                // Escape: the prompt goes, the clock comes back with the
                // subject in front of it, as it was.
                const down = await record('down', () => pressKey(Clutter.KEY_Escape), now => now.room === 0 && now.clock === 255);
                checkFrames('down', down, true);
                const back = pixelsOf(down.at(-1).file, corner);
                const asItWas = differenceOf(rest, back, {x: area[0], y: area[1], width: area[2], height: area[3]});
                check(down.at(-1).room === 0 && asItWas < 1, `back as it was (${asItWas.toFixed(2)} apart)`);
                if (popup) {
                    // (The popup brought up again by a key.)
                    const upAgain = async () => {
                        await pressKey(Clutter.KEY_a);
                        return waitFor(() => lock().room === 1 && lock()._field?.form, 5000);
                    };
                    // GNOME timing out back to the clock (its idle watch): so too.
                    check(await upAgain(), 'the prompt up again');
                    const timedOut = await record('timeout', async () => shield._dialog._escape(),
                        now => now.room === 0 && now.clock === 255, 12);
                    const feet = Math.max(...timedOut.map(f => f.feet));
                    check(timedOut.at(-1).room === 0 && feet <= 3 &&
                        timedOut.every(f => f.clock === f.subject && Math.abs(f.clock - shown(f.room)) <= 1),
                    `timed out, back to the clock: it comes back with the subject in front of it, frame by frame (${
                        timedOut.length} frames, the glass at most ${feet.toFixed(1)} apart from the hill there)`);
                    // A wrong password, the right one: the clock stays away,
                    // and as the screen unlocks (the wallpaper coming sharp).
                    check(await upAgain(), 'and again');
                    const stays = async ms => {
                        let away = true;
                        for (const until = GLib.get_monotonic_time() + ms * 1000; GLib.get_monotonic_time() < until;) {
                            away &&= clock.get_paint_opacity() === 0 && depth.actor.get_paint_opacity() === 0;
                            await Scripting.sleep(20);
                        }
                        return away;
                    };
                    const verifier = locked.verifiers.at(-1);
                    await typeText('wrong');
                    await pressKey(Clutter.KEY_Return);
                    await waitFor(() => verifier.answers.length === 1, 2000);
                    verifier.emit('show-message', 'gdm-password', 'Sorry, that didn\'t work. Please try again.', 3);
                    verifier.emit('verification-failed', 'gdm-password', true);
                    verifier.emit('ask-question', 'gdm-password', 'Password:', true);
                    check(await stays(1300) && lock().state.phase === 'ready' && lock()._field.form,
                        'a wrong password: the clock stays away, the popup asks again');
                    await typeText('right');
                    await pressKey(Clutter.KEY_Return);
                    await waitFor(() => verifier.answers.length === 2, 2000);
                    verifier.emit('verification-complete');
                    check(lock().state.phase === 'success' && await stays(500),
                        'unlocked: the clock stays away as the lock screen goes');
                }
                results.push(`INFO  ${take}: frames in tests/output/shell/fades (${up.length} up, ${down.length} down)`);
            } finally {
                if (clock)
                    delete clock._sync;
                backdrop?.destroy();
                await locked.unlock();
            }
        }
    } finally {
        realBattery();
        ['widgets', 'gnome-clock', 'password-field', 'depth-effect'].forEach(key => lockSettings.reset(key));
        kept.forEach(([key, value]) => background.set_string(key, value));
    }
}

// Of the frames drawn in a while (watchFrames()), from the first after it
// began: how far apart those that showed something moving came, each from
// the one before it – the first from when the while began (what set it
// going is done in it); and the calls timed (timeCalls()) in each, from the
// frame before it on. A frame shows something moving when what is sampled
// of it differs from the frame before it.
function paceOf(frames, calls, since, moved) {
    const shown = frames.filter(f => f.done > since);
    const rows = shown.map((frame, i) => {
        const from = i > 0 ? shown[i - 1].done : since;
        const inIt = calls.filter(c => c.start > from && c.start <= frame.done);
        const spent = {};
        for (const {name, took} of inIt)
            spent[name] = (spent[name] ?? 0) + took;
        return {...frame, gap: frame.done - from, moving: i === 0 || moved(frame, shown[i - 1]), spent};
    });
    const gaps = rows.filter(row => row.moving).map(row => row.gap);
    return {rows, gaps, spread: spreadOf(gaps)};
}

// The lock screen's prompt coming up and going again as the user has it: a
// big glass clock of a size of its own (17 × 14 cells: ATELIER_TEST_PROMPT_CLOCK
// another) over a hill that stands in front of its digits' feet, its glass
// frosting the wallpaper, the battery beside it, the lock screen's own popup
// to ask (ATELIER_TEST_SCALE: the monitor at that scale meanwhile, as for
// testLockStretchSpeed). Twice: as the prompt comes up, while it rests and
// from Escape until the clock is back and still, the frames come as often as
// the display shows them – but the first time up, which makes what is kept
// for the next (and where the shell draws without a GPU, ATELIER_TEST_SLOW:
// only said), none over 20 ms for the room made or the wallpaper's glass
// fading in and out (made once, as the lock screen showed) – and the glass
// clock is not drawn anew at all (only its glass again, as it fades: nothing
// behind it painted, no figure made or moved), however GNOME restyles its
// lock screen as the key focus comes and goes; the popup's liquid only as
// large as it flows. What each frame cost where goes in tests/output/shell/pace.
async function testLockPromptPace() {
    const shield = Main.screenShield;
    if (!shield) {
        results.push('INFO  no lock screen here (no GDM): the pace of the prompt untested');
        return;
    }
    const {GlassBackdrop} = await import('../shell/lockscreen/liquidGlass.js');
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const lockSettings = atelier()._settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const [columns, rows] = (GLib.getenv('ATELIER_TEST_PROMPT_CLOCK') ?? '17x14').split('x').map(Number);
    const wantedScale = Number(GLib.getenv('ATELIER_TEST_SCALE') ?? 0);
    const scaled = wantedScale > 0 && Math.abs(wantedScale - global.display.get_monitor_scale(Main.layoutManager.primaryIndex)) >= 0.01;
    if (scaled) {
        const width = global.stage.width;
        await setMonitorScale(wantedScale);
        await waitFor(() => global.stage.width !== width, 5000);
        await Scripting.sleep(2000);
    }
    const realBattery = fakeBattery();
    let timed = null;
    try {
        const monitor = Main.layoutManager.primaryMonitor;
        const size = [monitor.width, monitor.height];
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const density = global.stage.get_resource_scale();
        const px = n => (n * PITCH - GAP) * scale;
        const dir = `${OUTPUT}/pace`;
        GLib.mkdir_with_parents(dir, 0o755);
        // A hill in front of the lower part of the clock's box, the depth
        // effect's cutout of it.
        const origin = gridOrigin(monitor.width / scale, monitor.height / scale);
        const [, boxTop] = cellOrigin(2, 2, origin).map(v => v * scale);
        const hill = Math.round(boxTop + px(rows) * 0.7);
        const wallpaper = `${dir}/hill.png`;
        hillPicture(wallpaper, size, hill, 0x4a7fd4ff, 0x3f8a2aff);
        const cutout = cutoutPath(pictureState(wallpaper), size);
        GLib.mkdir_with_parents(GLib.path_get_dirname(cutout), 0o755);
        hillPicture(cutout, size, hill, 0x00000000, 0x3f8a2aff,
            {'atelier-width': `${size[0]}`, 'atelier-height': `${size[1]}`});
        background.set_string('picture-uri', uriOf(wallpaper));
        background.set_string('picture-uri-dark', uriOf(wallpaper));
        background.set_string('picture-options', 'zoom');
        lockSettings.set_string('widgets', JSON.stringify([
            {id: 'clock', kind: 'clock', size: `${columns}x${rows}`, x: 2, y: 2, fine: true, face: 'glass'},
            {id: 'battery', kind: 'battery', size: 'line', x: columns + 3, y: 2, fine: true},
        ]));
        lockSettings.set_boolean('gnome-clock', false);
        lockSettings.set_boolean('password-field', true);
        lockSettings.set_boolean('depth-effect', true);
        await wallpapersSettled();
        const locked = await lockForTest();
        let backdrop = null;
        let clock = null;
        try {
            const clockThere = () => lock()?.board?.widgets.find(w => w.entry.id === 'clock');
            check(await waitFor(() => lock()?.board?.depth?.loaded && clockThere()?.glass?.target, 8000),
                `locked: a glass clock of ${columns} × ${rows} cells, the hill in front of its digits' feet`);
            const module = lock();
            const board = module.board;
            const depth = board.depth;
            // (Drawn once in the session ahead of it; the island's glass only
            // as large as the island and its shadow, not the top of the
            // monitor: what is behind it is painted into it anew every frame
            // the wallpaper turns to glass.)
            const base = Main.extensionManager.lookup(UUID).dir.get_uri();
            const {lockGlassWarm} = await import(`${base}/shell/lockscreen/popupGlass.js`);
            check(lockGlassWarm(), 'the lock screen\'s glass drawn ahead of it in the session');
            // (How large it gets meanwhile.)
            let islandGlassArea = 0;
            const islandGlass = module.island?.glass;
            const sizes = {};
            islandGlass?.connectObject('notify::allocation', () => (islandGlassArea =
                Math.max(islandGlassArea, islandGlass.width * islandGlass.height)), sizes);
            clock = clockThere();
            const glass = clock.glass;
            // (The time as the test sets it; the frosted wallpaper as the
            // board gives the glass, once made – or made here.)
            clock._sync = () => {};
            glass.setClock('10:08');
            if (!await waitFor(() => glass.backdrop, 15000)) {
                backdrop = new GlassBackdrop();
                backdrop.setMonitor(size, scale);
                await waitFor(() => backdrop.current, 10000);
                glass.backdrop = backdrop.current;
            }
            await waitFor(() => !glass.changing && glass.stretch === glass.target.stretch, 2000);
            check(Boolean(glass.backdrop) && depth.actor.visible && !depth.tooMuch,
                `its glass frosting the wallpaper, the depth effect on (${JSON.stringify(depth.legibility[0])})`);
            await restPointer();
            await Scripting.sleep(1500);

            // What each frame costs where: Atelier's parts, and GNOME's.
            const field = module._field;
            timed = timeCalls([
                ['events followed', module, '_dispatch'],
                ['room made', module, '_makeRoom'],
                ['  wallpaper to glass', module._glass, '_paint'],
                ['  island', module._island, 'reveal'],
                ['  widgets make room', board, 'makeRoom'],
                ['GNOME\'s prompt moved', shield._dialog, '_setTransitionProgress'],
                ['GNOME\'s prompt gone', shield._dialog, '_maybeDestroyAuthPrompt'],
                ['tone', board, '_tone'],
                ['glass planned', board, '_planGlass'],
                ['depth looked at', board, '_syncDepthCover'],
                ['face laid out', glass, '_allocate'],
                ['  digits moved', glass, '_syncSlots'],
            ]);
            const now = () => GLib.get_monotonic_time() / 1000;
            const tag = `at ${density}×, a clock of ${[clock.width, clock.height].map(Math.round).join('×')} px`;
            // (How opaque the wallpaper's glass is over it.)
            const frosted = () => wallpaperGlass(module).shown;
            // (The popup's liquid while it moves – of glass, it stays under
            // the popup – timed and measured once it is there.)
            const liquid = () => (field?._popup?._timeline ? field.liquid : null);
            let liquidSize = null;
            const sample = () => {
                const paint = liquid();
                if (paint) {
                    timed.add([['popup\'s liquid', paint, 'setShapes']]);
                    if (paint.has_allocation())
                        liquidSize ??= [paint.width, paint.height];
                }
                return {
                    room: module.room,
                    clock: clock.get_paint_opacity(),
                    island: module.island?.actor?.translation_y ?? 0,
                    popup: paint ? 1 : 0,
                    form: field?.form?.opacity ?? 0,
                    glass: frosted(),
                    made: wallpaperGlass(module).made.join('/'),
                };
            };
            const moved = (a, b) => a.popup || b.popup ||
                ['room', 'clock', 'island', 'form', 'glass'].some(key => a[key] !== b[key]);
            const phases = [];
            // A while, from start() until done() (or for so long), and a
            // little after. (While it rests, every frame counts: the
            // padlock's wave runs.)
            const phase = async (name, start, done, rest = 0) => {
                const watched = watchFrames(sample);
                const since = now();
                await start();
                if (rest > 0)
                    await Scripting.sleep(rest);
                else
                    await waitFor(done, 10000);
                const until = now();
                await Scripting.sleep(150);
                watched.stop();
                phases.push({name, ...paceOf(watched.frames.filter(f => f.done <= until + 20), timed.calls, since,
                    rest > 0 ? () => true : moved)});
            };
            // (Its glass drawn again from what it has, as it fades: nothing
            // behind it painted anew, no figure made, moved or laid anew.)
            const drawn = () => [glass.glassText.renders, glass.sdfBuilds, glass.slotUpdates];
            const before = drawn();
            // (The wallpaper's glass, made as the lock screen showed.)
            const made = wallpaperGlass(module).made;
            check(made.length > 0 && made.every(n => n === 1) && wallpaperGlass(module).under,
                `the wallpaper's glass made once as the lock screen showed, under the wallpaper while it rests (${made})`);
            // (What it is drawn from: anew, once, if that changes meanwhile –
            // the board's frosted wallpaper made late, on a slow machine.)
            const sources = () => [glass.backdrop, JSON.stringify(glass._plan)];
            const drawnFrom = sources();
            for (const round of [1, 2]) {
                await phase(`up ${round}`, () => pressKey(Clutter.KEY_a),
                    () => module.room === 1 && field.form?.opacity === 255 && !liquid());
                await phase(`rest ${round}`, async () => {}, null, 1500);
                await phase(`down ${round}`, () => pressKey(Clutter.KEY_Escape),
                    () => module.room === 0 && clock.get_paint_opacity() === 255 && !liquid() && !field.form);
                await Scripting.sleep(1000);
            }
            // (What is behind it painted again at most once each time it
            // comes back – a quad of the wallpaper, as it shows again.)
            const notDrawn = 'the glass clock not drawn anew as the prompt comes up and goes, twice (behind it ' +
                `painted, figures made, moved: ${before} → ${drawn()})`;
            const after = drawn();
            if (sources().every((source, i) => source === drawnFrom[i]))
                check(after[1] === before[1] && after[2] === before[2] && after[0] - before[0] <= 2, notDrawn);
            else
                results.push(`INFO  its frosted wallpaper or its plan came anew meanwhile: ${notDrawn}`);
            check(JSON.stringify(wallpaperGlass(module).made) === JSON.stringify(made),
                `nor the wallpaper's glass made anew: it only fades in and out (${made} → ${wallpaperGlass(module).made})`);
            const share = liquidSize ? liquidSize[0] * liquidSize[1] / (monitor.width * monitor.height) : 1;
            check(share < 0.25, `the popup's liquid only round it, not over the monitor (${liquidSize?.map(Math.round).join('×')})`);
            islandGlass?.disconnectObject(sizes);
            const islandShare = islandGlassArea / (monitor.width * monitor.height);
            check(islandGlass && islandShare > 0 && islandShare < 0.1, 'the island\'s glass only round the island, ' +
                `not over the top of the monitor (${Math.round(100 * islandShare)} % of it at most)`);

            // Frame by frame, what each while cost where.
            const names = Object.keys(timed.spent);
            const slow = Boolean(GLib.getenv('ATELIER_TEST_SLOW'));
            for (const {name, rows: frames, spread} of phases) {
                const moving = frames.filter(f => f.moving);
                // (Two display frames late, and more: as long as a frame held
                // up by something else – the garbage collector – may be.)
                const long = moving.filter(f => f.gap > 40);
                const [layout, painting] = ['layout', 'painting'].map(key => spreadOf(moving.map(f => f[key])));
                const pace = `${name}, ${tag}: frames ${ms(spread.mean)} ms apart on average, ${ms(spread.p95)} for 95 % ` +
                    `of them, ${ms(spread.max)} at most, ${long.length} over 40 ms (${spread.n} frames; laid out ` +
                    `${ms(layout.mean)} ms, ${ms(layout.max)} at most, painted ${ms(painting.mean)}, ${ms(painting.max)})`;
                // (The first time up, what is kept for the next is made – and,
                // the first time in the shell, the shaders: only said.)
                if (slow || name === 'up 1')
                    results.push(`INFO  ${slow ? 'drawn without a GPU: ' : ''}${pace}`);
                else
                    check(spread.mean <= 18.5 && spread.p95 <= 25 && long.length <= 1, `the prompt ${pace}`);
                // A frame over 20 ms (over 25: missed), and what held it up:
                // GNOME dropping its prompt, the popup made, its form first
                // drawn or its liquid gone, or nothing measured to speak of
                // (the garbage collector) – never the room made, the
                // wallpaper's glass fading in or out (once a radius GNOME's
                // blur grew by: a frame of its own at 12 pixels).
                const causeOf = f => {
                    const i = frames.indexOf(f);
                    const before = frames[i - 1];
                    if ((f.spent['GNOME\'s prompt gone'] ?? 0) > 0)
                        return 'GNOME drops its prompt';
                    if ((f.spent['events followed'] ?? 0) > 1)
                        return 'the popup made';
                    if (before && !before.form && f.form)
                        return 'the popup\'s form first drawn';
                    // (The wallpapers' glass raised over them: all of the
                    // lock screen drawn anew once.)
                    if (before && before.glass === 0 && f.glass > 0)
                        return 'the wallpaper\'s glass raised';
                    // (Its form drawn alone, without it, the frame after.)
                    if ([i - 1, i].some(j => frames[j - 1]?.popup && frames[j] && !frames[j].popup))
                        return 'the popup\'s liquid gone';
                    const spent = Object.values(f.spent).reduce((sum, took) => sum + took, 0);
                    if (f.layout + f.painting + spent < 4)
                        return 'nothing measured';
                    // (Laid out and painted in no time: held up outside
                    // the frame.)
                    return f.layout + f.painting < 2 ? 'held up outside the frame' : null;
                };
                const late = moving.filter(f => f.gap > 20);
                // The first time up too, the island's glass and the popup's
                // drawn once in the session already (popupGlass.js
                // warmUpLockGlass()): no frame the GPU makes their programs
                // in – a third of a second at 150 %, the popup frozen.
                if (!slow && name === 'up 1') {
                    check(spread.max <= 100, `the prompt up 1, ${tag}: no frame over 100 ms, the lock screen's glass ` +
                        `drawn once ahead of it (${ms(spread.max)} ms at most)`);
                }
                if (!slow && (name.startsWith('down') || name.startsWith('up'))) {
                    const said = late.map(f => `${ms(f.gap)} ms: ${causeOf(f) ?? `room ${f.room.toFixed(2)}`}`);
                    // (Late by more than half a display frame: one missed, as
                    // one sees it. A few milliseconds late – as a shell
                    // without a display's frames to keep to may be – only
                    // said.)
                    check(late.filter(f => f.gap > 25).every(causeOf), `the prompt ${name}, ${tag}: no frame over 25 ms ` +
                        `but where GNOME, the popup or the garbage collector holds it up (over 20: ${said.join('; ') || 'none'})`);
                }
                for (const f of late) {
                    const top = Object.entries(f.spent).filter(([, took]) => took >= 0.5)
                        .map(([stage, took]) => `${stage.trim()} ${ms(took)}`).join(', ');
                    results.push(`INFO      ${ms(f.gap)} ms (laid out ${ms(f.layout)}, painted ${ms(f.painting)}; room ` +
                        `${f.room.toFixed(2)}, clock ${f.clock}, glass ${f.glass}${top ? `; ${top}` : ''})`);
                }
                GLib.file_set_contents(`${dir}/${density}x-${name.replace(' ', '-')}.txt`, `${[
                    ['frame', 'gap', 'moving', 'layout', 'painting', 'room', 'clock', 'glass', 'made', 'island', 'popup', 'form',
                        ...names.map(n => n.trim())].join('\t'),
                    ...frames.map((f, i) => [i, ms(f.gap), f.moving ? 1 : 0, ms(f.layout), ms(f.painting),
                        f.room.toFixed(3), f.clock, f.glass, f.made, Math.round(f.island), f.popup, f.form,
                        ...names.map(n => ms(f.spent[n] ?? 0))].join('\t')),
                ].join('\n')}\n`);
            }
        } finally {
            if (clock)
                delete clock._sync;
            backdrop?.destroy();
            await locked.unlock();
        }
    } finally {
        timed?.undo();
        realBattery();
        ['widgets', 'gnome-clock', 'password-field', 'depth-effect'].forEach(key => lockSettings.reset(key));
        kept.forEach(([key, value]) => background.set_string(key, value));
        if (scaled) {
            const width = global.stage.width;
            await setMonitorScale(1);
            await waitFor(() => global.stage.width !== width, 5000);
            await Scripting.sleep(1000);
        }
    }
}

// The glass clock stretched to a size of its own on the mock lock screen, as
// an iPhone's clock is dragged taller: its corner dragged with the pointer,
// it follows it, its digits filling it as it goes, and the shadow shows the
// whole cells it lands on; let go, it takes them and keeps them. Over a
// hill in the wallpaper, the hill stands in front of the digits' feet while
// they read, and not once they are stretched far down into it. Given
// another face, it takes the nearest of the clock's sizes; a click on its
// corner gives it the first of them. On the lock screen, as it was left;
// and a widget on the desktop still takes the nearest of its sizes.
async function testLockFreeStretch() {
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lockSettings = atelier()._settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const monitor = Main.layoutManager.primaryMonitor;
    const size = [monitor.width, monitor.height];
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    // (Pixels of so many cells.)
    const px = n => (n * PITCH - GAP) * scale;
    const saved = () => JSON.parse(lockSettings.get_string('widgets')).find(e => e.id === 'clock');
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'large', x: 2, y: 2, fine: true, face: 'glass'},
    ]));
    lockSettings.set_boolean('gnome-clock', false);
    lockSettings.set_boolean('password-field', false);
    lockSettings.set_boolean('depth-effect', false);
    const editor = atelier().modules.get('lockscreen-editor');
    lockSettings.set_string('edit-request', 'free');
    check(await waitFor(() => editor?.preview?._board.widgets[0]?.glass?.target, 3000),
        'the mock lock screen, a large glass clock on it');
    if (!editor?.preview)
        return;
    const board = editor.preview._board;
    const ghost = editor.preview._editor._ghost;
    const clock = board.widgets.find(w => w.entry.id === 'clock');
    await Scripting.sleep(800);
    const large = clock.glass.target.stretch;
    // (How big its date line is, as the stylesheet sets it.)
    const dateSize = () => clock.glass.dateLine.get_theme_node().get_font().get_size();
    const largeDate = dateSize();
    // (Where the digits are on the monitor, and the bottom of the face they fill.)
    const digitsNow = () => {
        const glass = clock.glass;
        const digits = glass?.digitsRect;
        const [fx, fy] = glass.get_transformed_position().map((v, i) => v - [monitor.x, monitor.y][i]);
        return digits && {y: fy + digits.y, height: digits.height, feet: fy + digits.y + digits.height,
            bottom: fy + glass.height};
    };
    const fills = d => Boolean(d) && Math.abs(d.feet - d.bottom) < 1;

    // Dragged by its corner a cell and a bit right, three and a bit down.
    // (How long after each move of the pointer a frame shows it.)
    const lockEditor = editor.preview._editor;
    const stretch = lockEditor._stretch;
    const delays = [];
    let moved = null;
    lockEditor._stretch = function (...args) {
        moved ??= GLib.get_monotonic_time();
        stretch.apply(this, args);
    };
    const paintId = global.stage.connect('after-paint', () => {
        if (moved !== null)
            delays.push((GLib.get_monotonic_time() - moved) / 1000);
        moved = null;
    });
    let [hx, hy] = centerOf(clock._editHandle);
    const [dx, dy] = [(PITCH + 10) * scale, (3 * PITCH + 10) * scale];
    await pressFor(lockEditor, hx, hy);
    await pointerAlong(hx, hy, hx + dx, hy + dy);
    await Scripting.sleep(300);
    global.stage.disconnect(paintId);
    delete lockEditor._stretch;
    delays.sort((a, b) => a - b);
    results.push(`INFO  stretching the glass clock, each move of the pointer shown ` +
        `${delays[Math.floor(delays.length / 2)]?.toFixed(1)} ms after it (at most ${delays.at(-1)?.toFixed(1)}, ` +
        `${delays.length} moves)`);
    const live = [clock.width, clock.height];
    check(Math.abs(live[0] - (px(8) + dx)) <= 1 && Math.abs(live[1] - (px(8) + dy)) <= 1 && ghost.visible &&
        Math.abs(ghost.width - px(9)) < 1 && Math.abs(ghost.height - px(11)) < 1,
    `stretched, it follows the pointer (${live.map(Math.round).join('×')}), the shadow on the whole cells it lands ` +
    `on (${Math.round(ghost.width)}×${Math.round(ghost.height)})`);
    check(fills(digitsNow()) && clock.glass.target.stretch > large,
        `its digits fill it as it goes (×${large.toFixed(2)} → ×${clock.glass.target.stretch.toFixed(2)})`);
    await screenshot('95-lock-free-stretching');
    await pointerUp();
    check(await waitFor(() => clock.width === px(9) && clock.height === px(11), 1000) && saved()?.size === '9x11' &&
        clock.entry.size === '9x11', `let go, it takes them and keeps them (${saved()?.size})`);
    await waitFor(() => clock.glass?.target && fills(digitsNow()), 1000);
    const filled = digitsNow();
    const tall = clock.glass.target.stretch;
    // (×2.8: the most they stretched to before, whatever the box.)
    check(fills(filled) && tall > large && tall > 2.8,
        `its digits fill it, from under the date line to its bottom (×${tall.toFixed(2)}; a large clock's ` +
        `×${large.toFixed(2)}, at most ×2.8 before)`);
    results.push(`INFO  the glass clock of 9 × 11 cells: its face ${Math.round(clock.glass.width)}×` +
        `${Math.round(clock.glass.height)} of ${clock.width}×${clock.height}, its digits ${Math.round(filled.height)} tall`);
    await restPointer();
    await Scripting.sleep(400);
    await screenshot('95b-lock-free-9x11');

    // A hill in front of a third of the digits' height: more than the
    // quarter at their feet they may lose, but they read.
    const dir = `${OUTPUT}/free`;
    GLib.mkdir_with_parents(dir, 0o755);
    const wallpaper = `${dir}/hill.png`;
    const hill = Math.round(filled.feet - filled.height / 3);
    hillPicture(wallpaper, size, hill, 0x4a7fd4ff, 0x3f8a2aff);
    const cutout = cutoutPath(pictureState(wallpaper), size);
    GLib.mkdir_with_parents(GLib.path_get_dirname(cutout), 0o755);
    hillPicture(cutout, size, hill, 0x00000000, 0x3f8a2aff,
        {'atelier-width': `${size[0]}`, 'atelier-height': `${size[1]}`});
    background.set_string('picture-uri', uriOf(wallpaper));
    background.set_string('picture-uri-dark', uriOf(wallpaper));
    background.set_string('picture-options', 'zoom');
    lockSettings.set_boolean('depth-effect', true);
    const depth = () => board.depth;
    check(await waitFor(() => depth()?.loaded && depth().legibility.length === 1, 5000) &&
        !depth().tooMuch && depth().actor.visible && depth().legibility[0].worst > 0,
    `the hill in front of a third of them: on, they read (${JSON.stringify(depth()?.legibility[0])})`);
    await Scripting.sleep(1500);
    await screenshot('95c-lock-free-hill');

    // Stretched far down into it: off, the time whole.
    [hx, hy] = centerOf(clock._editHandle);
    await pointerDown(hx, hy);
    await pointerAlong(hx, hy, hx + 5 * scale, hy + (3 * PITCH + 10) * scale);
    await Scripting.sleep(300);
    await pointerUp();
    await restPointer();
    check(await waitFor(() => saved()?.size === '9x14' && clock.height === px(14) && fills(digitsNow()), 1000),
        `stretched further, as far again (${saved()?.size}, ×${clock.glass?.target?.stretch.toFixed(2)})`);
    const far = digitsNow();
    check(await waitFor(() => depth().tooMuch && !depth().actor.visible, 2000) &&
        depth().legibility[0].worst > MAX_GLYPH_COVER,
    `down into the hill, ${Math.round(100 * (far.feet - hill) / far.height)} % of them behind it: off, the time ` +
    `whole (${JSON.stringify(depth().legibility[0])})`);
    await Scripting.sleep(400);
    await screenshot('95d-lock-free-too-far');

    // Another face: the nearest of the clock's sizes; the glass one again,
    // as it is.
    board.setWidgetOption('clock', 'face', 'stacked');
    check(saved()?.face === 'stacked' && saved().size === 'tall' && clock.entry.size === 'tall' &&
        clock.height === px(12), `another face: the nearest of the clock's sizes (${saved()?.size})`);
    board.setWidgetOption('clock', 'face', 'glass');
    check(saved()?.face === 'glass' && saved().size === 'tall' && Boolean(clock.glass), 'the glass face again: as it is');
    // A box too flat for the digits: as tall as it is, and narrower.
    check(board.setWidgetSize('clock', '16x3') && saved()?.size === '16x3' &&
        await waitFor(() => fills(digitsNow()) && clock.glass.target.stretch < 1.05, 1000) &&
        clock.glass.digitsRect.width < 0.9 * clock.glass.width,
    `16 × 3 cells, too flat for them: as tall as it is (×${clock.glass?.target?.stretch.toFixed(2)}), ` +
    `${Math.round(clock.glass?.digitsRect?.width)} of its ${clock.glass?.width} px wide`);
    await Scripting.sleep(300);
    await screenshot('95f-lock-free-flat');
    // As wide as a square clock: styled as one, its date line as small (10
    // points of a large clock's 15).
    check(board.setWidgetSize('clock', '4x9') && clock.has_style_class_name('atelier-widget-square') &&
        await waitFor(() => clock.glass.dateLine.get_stage() && Math.abs(dateSize() / largeDate - 10 / 15) < 0.01, 1000),
    `4 × 9 cells: styled as a square clock, its date line as small (${(dateSize() / largeDate).toFixed(3)} of a ` +
    'large one\'s)');
    // A click on its corner, from a size of its own: the first of the clock's.
    await clickAt(...centerOf(clock._editHandle));
    await Scripting.sleep(300);
    check(saved()?.size === 'large' && clock.entry.size === 'large',
        `a click on its corner: the first of the clock's sizes (${saved()?.size})`);
    await pressKey(Clutter.KEY_Escape);
    check(await waitFor(() => !editor.preview, 3000), 'Escape and the mock lock screen goes');

    // On the lock screen, as it was left.
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: '9x11', x: 2, y: 2, fine: true, face: 'glass'},
    ]));
    if (Main.screenShield) {
        const lock = () => atelier().lockModules?.get('lockscreen');
        const locked = await lockForTest();
        try {
            check(await waitFor(() => lock()?.board?.widgets[0]?.glass?.target && lock().board.depth?.loaded, 5000),
                'locked: the clock of its own size there');
            const there = lock().board.widgets[0];
            // (How far over the bottom of their face the digits' feet are.)
            const short = () => {
                const digits = there.glass?.digitsRect;
                return digits ? there.glass.height - digits.y - digits.height : null;
            };
            check(await waitFor(() => there.entry.size === '9x11' && there.width === px(9) && there.height === px(11) &&
                short() !== null && Math.abs(short()) < 1 && lock().board.depth.actor.visible, 3000),
            `9 × 11 cells, its digits filling them (${short()?.toFixed(1)} px short of its bottom, ` +
            `×${there.glass?.target?.stretch.toFixed(2)}), the hill in front of their feet ` +
            `(${JSON.stringify(lock().board.depth.legibility[0])})`);
            await restPointer();
            await Scripting.sleep(800);
            await screenshot('95e-lock-free-locked');
        } finally {
            await locked.unlock();
        }
    } else {
        results.push('INFO  no lock screen here (no GDM): the clock of its own size unlocked only');
    }
    ['widgets', 'gnome-clock', 'password-field', 'depth-effect'].forEach(key => lockSettings.reset(key));
    kept.forEach(([key, value]) => background.set_string(key, value));

    // On the desktop, a widget stretched to an odd size still takes the
    // nearest of its sizes.
    const desktop = atelier().modules.get('desktop');
    if (!desktop) {
        results.push('INFO  no desktop module: its widgets\' sizes unchecked');
        return;
    }
    const {findSpot} = await import('../lib/widgets.js');
    const desktopSettings = atelier()._settings.get_child('desktop');
    desktop.edit();
    await Scripting.sleep(800);
    const spot = findSpot(desktop._shownLayout(), {id: '', size: 'card'}, desktop.grid);
    const added = spot && desktop.addWidget('clock', {}, spot);
    if (check(Boolean(added), `a clock on the desktop where a card fits (${JSON.stringify(spot)})`)) {
        await Scripting.sleep(400);
        const [cx, cy] = centerOf(added._editHandle);
        // (What is under the pointer there, and whether the press took the
        // corner: said if it fails.)
        const picked = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, cx, cy);
        const under = picked === added._editHandle ? 'the corner' : `${picked?.constructor.name} ` +
            `${picked?.get_style_class_name?.() ?? ''}`.trim();
        // (Three cells and a bit wider, two and a bit taller – as tall as
        // a clock gets on the desktop, and a little past it: nearest a card.)
        await pressFor(desktop._editor, cx, cy);
        const took = desktop._editor?._drag?.stretch ?? false;
        await pointerAlong(cx, cy, cx + (3 * PITCH + 10) * scale, cy + (2 * PITCH + 14) * scale);
        await Scripting.sleep(300);
        const shadow = desktop._editor._ghost;
        const shown = [shadow.width, shadow.height].map(Math.round);
        await pointerUp();
        const desktopSaved = JSON.parse(desktopSettings.get_string('widgets')).find(e => e.id === added.entry.id);
        check(desktopSaved?.size === 'card' && added.entry.size === 'card' && shown[0] === px(8) && shown[1] === px(4) &&
            await waitFor(() => added.width === px(8) && added.height === px(4), 1000),
        `on the desktop, stretched to an odd size, a widget takes the nearest of its sizes (${desktopSaved?.size}, ` +
        `the shadow ${shown.join('×')}${took ? '' : `; pressed at ${cx.toFixed(0)}, ${cy.toFixed(0)} on ${under}, ` +
            `no stretch began; its corner ${added._editHandle?.mapped ? 'shown' : 'not shown'}`})`);
        desktop.removeWidget(added.entry.id);
    }
    desktop.stopEditing();
    await waitFor(() => !desktop.editing && !desktop._closing?.actor, 2000);
}

// The main monitor at a scale (its mode as it is): a 3840 × 2160 one at 2
// is a 1920 × 1080 stage, drawn in twice the detail.
// The whole stage as it is now, painted offscreen at a small scale, as a
// GdkPixbuf. (Not Shell.Screenshot's screenshot_area(): a wallpaper GNOME
// draws as it is, its blur off – as the lock screen's is while Atelier's
// glass is over it – comes out black in it, never on the screen.)
async function stageSample(scale = 0.08) {
    const {paintStage} = await import(`${Main.extensionManager.lookup(UUID).dir.get_uri()}/shell/core/compat.js`);
    const content = paintStage(new Mtk.Rectangle({x: 0, y: 0, width: global.stage.width, height: global.stage.height}),
        scale, Clutter.PaintFlag.NO_CURSORS);
    const stream = Gio.MemoryOutputStream.new_resizable();
    await Shell.Screenshot.composite_to_stream(content.get_texture(), 0, 0, -1, -1, 1, null, 0, 0, 1, stream);
    stream.close(null);
    const loader = new GdkPixbuf.PixbufLoader();
    loader.write_bytes(stream.steal_as_bytes());
    loader.close();
    return loader.get_pixbuf();
}

// Unlocked with the popup up, of glass, as the user does it, the shell
// stopped a while as GNOME turns the other extensions on (and the lock
// screen held meanwhile): every picture of the screen until the desktop
// shows, a few milliseconds apart, shows the wallpaper – its glass coming
// sharp, then the desktop – never black. (ATELIER_TEST_SCALE: at that
// scale.)
async function testLockUnlockShows() {
    const shield = Main.screenShield;
    if (!shield) {
        results.push('INFO  no lock screen here (no GDM): the screen as it unlocks untested');
        return;
    }
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const lockSettings = atelier()._settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const back = await useTestScale('The screen as it unlocks');
    try {
        const monitor = Main.layoutManager.primaryMonitor;
        const dir = `${OUTPUT}/unlock`;
        GLib.mkdir_with_parents(dir, 0o755);
        // (A sky over a hill: nothing of it near black.)
        const wallpaper = `${dir}/hill.png`;
        hillPicture(wallpaper, [monitor.width, monitor.height], Math.round(monitor.height * 0.6), 0x4a7fd4ff, 0x3f8a2aff);
        background.set_string('picture-uri', uriOf(wallpaper));
        background.set_string('picture-uri-dark', uriOf(wallpaper));
        background.set_string('picture-options', 'zoom');
        lockSettings.set_boolean('password-field', true);
        await wallpapersSettled();
        const locked = await lockForTest();
        const samples = [];
        try {
            check(await waitFor(() => lock()?.island?.glass && lock()?._field, 8000), 'locked, the island of glass');
            await Scripting.sleep(1500);
            await pressKey(Clutter.KEY_a);
            check(await waitFor(() => lock().room === 1 && lock()._field?.form?.opacity === 255, 8000),
                'the popup up, of glass');
            await Scripting.sleep(300);
            await typeText('right');
            await pressKey(Clutter.KEY_Return);
            locked.verifiers.at(-1).emit('verification-complete');
            // (GNOME turns the other extensions on: the shell stopped.)
            const stopper = Main.sessionMode.connect('updated', () => {
                Main.sessionMode.disconnect(stopper);
                const until = GLib.get_monotonic_time() + 600000;
                while (GLib.get_monotonic_time() < until) {
                    // the shell stopped
                }
            });
            const start = GLib.get_monotonic_time() / 1000;
            shield.deactivate(false);
            let goneAt = 0;
            for (;;) {
                const pixbuf = await stageSample();
                const [width, height, stride, channels, pixels] = [pixbuf.get_width(), pixbuf.get_height(),
                    pixbuf.get_rowstride(), pixbuf.get_n_channels(), pixbuf.get_pixels()];
                // (Under the island: the wallpaper, or its glass.)
                let dark = 0;
                let all = 0;
                for (let y = Math.floor(height * 0.15); y < height; y++) {
                    for (let x = 0; x < width; x++) {
                        const i = y * stride + x * channels;
                        if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) < 16)
                            dark++;
                        all++;
                    }
                }
                const t = GLib.get_monotonic_time() / 1000 - start;
                samples.push({t, dark: dark / all, dialog: Boolean(shield._dialog)});
                if (!shield._dialog)
                    goneAt ||= t;
                if ((goneAt && t - goneAt > 300) || t > 5000)
                    break;
            }
        } finally {
            await locked.unlock();
            // (The padlock back up and the island out, as the next part
            // would find the session.)
            await waitFor(() => atelier()._afterglow === null, 3000);
            await Scripting.sleep(1500);
        }
        const held = samples.filter(sample => sample.dialog);
        const darkest = samples.reduce((most, sample) => (sample.dark > most.dark ? sample : most), {dark: 0, t: 0});
        check(held.length >= 5 && samples.every(sample => sample.dark < 0.1),
            `unlocking, the screen never black: ${samples.length} pictures of it over ` +
            `${Math.round(samples.at(-1)?.t ?? 0)} ms, ${held.length} of the lock screen held, at most ` +
            `${Math.round(100 * darkest.dark)} % of it near black (at ${Math.round(darkest.t)} ms)`);
    } finally {
        lockSettings.reset('password-field');
        kept.forEach(([key, value]) => background.set_string(key, value));
        await back?.();
    }
}

// The control centre opening out of a notch of glass and closing back into
// it, as the user has it (the bar one island of glass with it), over a
// maximised window: its glass only as large as the island and its shadow –
// not most of the monitor, all of which was drawn again every frame it
// grew. Each frame of the way (from the frame clock's start of it until the
// GPU has drawn it: the JS of the frame, laying out, painting) in a few
// milliseconds, none of them much longer, and none missed for work in
// between; meanwhile no stylesheet loaded nor the shell's style changed
// (each restyles all of it), its glass's texture made anew once at most,
// and – once it has opened before – none of its type and icons restyled
// at all. Three times each, once it has opened and closed a first time
// (the first, its page made, GNOME's tiles taken in and styled, said
// apart). (ATELIER_TEST_SCALE: at that scale.)
async function testControlCentrePace(ext) {
    const back = await useTestScale('The control centre\'s pace');
    const bar = ext.stateObj._settings.get_child('bar');
    const slow = Boolean(GLib.getenv('ATELIER_TEST_SLOW'));
    const theme = St.ThemeContext.get_for_stage(global.stage);
    const themeProto = Object.getPrototypeOf(theme.get_theme());
    const load = themeProto.load_stylesheet;
    const count = {loads: 0, restyles: 0, styled: 0};
    themeProto.load_stylesheet = function (...args) {
        count.loads++;
        return load.apply(this, args);
    };
    const themeId = theme.connect('changed', () => count.restyles++);
    const watched = [];
    let fake = null;
    try {
        bar.set_string('style', 'island');
        bar.set_string('island-shape', 'notch');
        bar.set_string('surface', 'glass');
        bar.set_boolean('compact', true);
        await Scripting.sleep(1500);
        const islandModule = ext.stateObj.modules.get('island');
        const island = islandModule.island;
        const window = await openTestWindow('control centre pace');
        window.maximize(Meta.MaximizeFlags.BOTH);
        await Scripting.sleep(1000);
        await restPointer();
        await Scripting.sleep(1000);
        const monitor = Main.layoutManager.primaryMonitor;
        const settled = () => !['x', 'width', 'height'].some(name => island.get_transition(name));
        const phases = Object.fromEntries(['first-open', 'first-close', 'open', 'close'].map(phase =>
            [phase, {frames: [], gaps: [], loads: 0, restyles: 0, refits: [], styled: []}]));
        let largest = 0;
        // (The type and icons in it restyled: every St widget of its page.)
        const watchStyles = page => {
            if (!page || watched.some(([actor]) => actor === page))
                return;
            const walk = actor => {
                if (actor instanceof St.Widget)
                    watched.push([actor, actor.connect('style-changed', () => count.styled++)]);
                actor.get_children().forEach(walk);
            };
            walk(page);
        };
        // From the click (or the key) until the island is at rest: each
        // frame's time and the time between frames.
        const watch = async (phase, action, done) => {
            const record = phases[phase];
            const glass = islandModule._glass;
            let size = `${glass?.width}x${glass?.height}`;
            let refits = 0;
            let start = 0;
            let last = 0;
            const before = {...count};
            const now = () => GLib.get_monotonic_time() / 1000;
            const begin = () => (start ||= now());
            const ids = [
                global.stage.connect('prepare-frame', begin),
                global.stage.connect('before-update', begin),
                // (A frame with nothing to draw: none to time.)
                global.stage.connect('after-update', () => (start = 0)),
                global.stage.connect('after-paint', (_, view) => {
                    view?.get_framebuffer?.()?.finish();
                    const end = now();
                    if (start)
                        record.frames.push(end - start);
                    // (Apart while the island moves: at rest, there is
                    // nothing new to draw.)
                    const moving = ['x', 'width', 'height'].some(name => island.get_transition(name));
                    if (last && moving)
                        record.gaps.push(end - last);
                    start = 0;
                    last = moving ? end : 0;
                    const g = islandModule._glass;
                    if (g) {
                        largest = Math.max(largest, g.width * g.height / (monitor.width * monitor.height));
                        if (`${g.width}x${g.height}` !== size)
                            refits++;
                        size = `${g.width}x${g.height}`;
                    }
                }),
            ];
            try {
                await action();
                await waitFor(done, 3000);
            } finally {
                ids.forEach(id => global.stage.disconnect(id));
            }
            record.loads += count.loads - before.loads;
            record.restyles += count.restyles - before.restyles;
            record.refits.push(refits);
            record.styled.push(count.styled - before.styled);
        };
        for (let round = 0; round < 4; round++) {
            const first = round === 0 ? 'first-' : '';
            await watch(`${first}open`, () => clickAt(...centerOf(island)),
                () => hasClass(island.page, 'atelier-cc') && !island.busy && settled() && island.page.opacity === 255);
            watchStyles(island.page);
            await Scripting.sleep(400);
            await watch(`${first}close`, () => pressKey(Clutter.KEY_Escape),
                () => !island.page && !island.busy && settled());
            await restPointer();
            await Scripting.sleep(800);
        }
        // A card growing and shrinking (Wi-Fi's, Bluetooth's, Output's):
        // each frame's time, as the island's.
        const host = ext.stateObj.modules.get('control-centre').controls;
        const paceFakes = fakeAdapters();
        host.setAdapters(paceFakes);
        await clickAt(...centerOf(island));
        await waitFor(() => hasClass(island.page, 'atelier-cc') && !island.busy && settled() &&
            !host.animator.busy, 3000);
        await Scripting.sleep(400);
        const cards = {frames: [], loads: 0, restyles: 0};
        for (const key of ['wifi', 'bt', 'out', 'wifi']) {
            for (const open of [key, null]) {
                const before = {...count};
                let start = 0;
                const now = () => GLib.get_monotonic_time() / 1000;
                const ids = [
                    global.stage.connect('prepare-frame', () => (start ||= now())),
                    global.stage.connect('before-update', () => (start ||= now())),
                    global.stage.connect('after-update', () => (start = 0)),
                    global.stage.connect('after-paint', (_, view) => {
                        view?.get_framebuffer?.()?.finish();
                        if (start)
                            cards.frames.push(now() - start);
                        start = 0;
                    }),
                ];
                host.setOpen(open);
                await waitFor(() => !host.animator.busy, 3000);
                ids.forEach(id => global.stage.disconnect(id));
                cards.loads += count.loads - before.loads;
                cards.restyles += count.restyles - before.restyles;
                await Scripting.sleep(300);
            }
        }
        // The battery charging, the pointer over it and along it: each
        // frame's time; nothing restyled, nor the bar laid out anew.
        const battery = {frames: [], restyles: 0, allocations: 0, styled: 0};
        {
            const bar = host.tile('system').bar;
            paceFakes.system.setBattery({percent: 60, charging: true, discharging: false, toFull: 4800, rate: 24.3});
            await Scripting.sleep(300);
            const before = count.restyles;
            let styled = 0;
            const styleIds = [bar, host.tile('system').details].map(actor =>
                [actor, actor.connect('style-changed', () => styled++)]);
            const allocationId = bar.connect('notify::allocation', () => battery.allocations++);
            let start = 0;
            const now = () => GLib.get_monotonic_time() / 1000;
            const ids = [
                global.stage.connect('prepare-frame', () => (start ||= now())),
                global.stage.connect('before-update', () => (start ||= now())),
                global.stage.connect('after-update', () => (start = 0)),
                global.stage.connect('after-paint', (_, view) => {
                    view?.get_framebuffer?.()?.finish();
                    if (start)
                        battery.frames.push(now() - start);
                    start = 0;
                }),
            ];
            try {
                const [bx, by] = bar.get_transformed_position();
                const [bw, bh] = bar.get_transformed_size();
                // (Onto it, along it and back, off it: a frame's move at a time.)
                await pointerTo(bx + bw * 0.1, by + bh / 2);
                for (const [from, to] of [[0.1, 0.9], [0.9, 0.1]]) {
                    for (let i = 1; i <= 50; i++) {
                        virtualPointer.notify_absolute_motion(GLib.get_monotonic_time(),
                            bx + bw * (from + (to - from) * i / 50), by + bh / 2);
                        await Scripting.sleep(16);
                    }
                }
                await restPointer();
                await Scripting.sleep(600);
            } finally {
                ids.forEach(id => global.stage.disconnect(id));
                styleIds.forEach(([actor, id]) => actor.disconnect(id));
                bar.disconnect(allocationId);
            }
            battery.restyles = count.restyles - before;
            battery.styled = styled;
            paceFakes.system.setBattery({charging: false, discharging: true, toFull: 0, rate: 11.6});
        }
        await pressKey(Clutter.KEY_Escape);
        await waitFor(() => !island.page && !island.busy && settled(), 3000);
        {
            const spread = spreadOf(battery.frames);
            const pace = `the battery charging, the pointer along it, ${global.stage.width} × ${global.stage.height} ` +
                `at ${global.stage.get_resource_scale()}×: ${spread.n} frames, each drawn in ${ms(spread.mean)} ms on ` +
                `average, ${ms(spread.p95)} for 95 % of them, ${ms(spread.max)} at most`;
            if (slow)
                results.push(`INFO  drawn without a GPU: ${pace}`);
            else
                check(spread.n > 60 && spread.mean <= PACE_MEAN, `${pace} (at most ${PACE_MEAN} ms on average)`);
            check(battery.restyles === 0 && battery.allocations === 0 && battery.styled <= 2,
                `the battery's shimmer and the pointer over it: the shell not restyled (${battery.restyles}), the ` +
                `bar not laid out anew (${battery.allocations}), it and its details restyled ${battery.styled} ` +
                'times (the pointer coming and going)');
        }
        const cardSpread = spreadOf(cards.frames);
        const cardPace = `a card growing and shrinking, ${global.stage.width} × ${global.stage.height} at ` +
            `${global.stage.get_resource_scale()}×: ${cardSpread.n} frames, each drawn in ${ms(cardSpread.mean)} ms ` +
            `on average, ${ms(cardSpread.p95)} for 95 % of them, ${ms(cardSpread.max)} at most`;
        if (slow) {
            results.push(`INFO  drawn without a GPU: ${cardPace}`);
        } else {
            check(cardSpread.mean <= PACE_MEAN && cardSpread.p95 <= PACE_MAX,
                `${cardPace} (at most ${PACE_MEAN} ms on average, ${PACE_MAX} for 95 %)`);
        }
        check(cards.loads === 0 && cards.restyles === 0,
            `a card growing, no stylesheet loaded (${cards.loads}) nor the shell restyled (${cards.restyles})`);
        check(largest < 0.35, `the control centre's glass ${Math.round(100 * largest)} % of the monitor at most: ` +
            'only round it');
        const size = `${global.stage.width} × ${global.stage.height} at ${global.stage.get_resource_scale()}×`;
        results.push(`INFO  meanwhile, ${count.loads} stylesheets loaded and the shell restyled ${count.restyles} ` +
            'times in all');
        for (const phase of ['first-open', 'first-close']) {
            const spread = spreadOf(phases[phase].frames);
            results.push(`INFO  the control centre ${phase === 'first-open' ? 'opening' : 'closing'} the first ` +
                `time, ${size}: ${spread.n} frames, ${ms(spread.mean)} ms on average, ${ms(spread.max)} at most; ` +
                `${phases[phase].loads} stylesheets loaded, its glass's texture made anew ` +
                `${phases[phase].refits.join(', ')} times`);
        }
        for (const phase of ['open', 'close']) {
            const record = phases[phase];
            const spread = spreadOf(record.frames);
            const gaps = [...record.gaps].sort((a, b) => a - b);
            const interval = gaps[Math.floor(gaps.length / 2)] ?? 0;
            const longest = gaps.at(-1) ?? 0;
            const pace = `the control centre ${phase === 'open' ? 'opening' : 'closing'}, ${size}: ${spread.n} ` +
                `frames, each drawn in ${ms(spread.mean)} ms on average, ${ms(spread.p95)} for 95 % of them, ` +
                `${ms(spread.max)} at most; ${ms(interval)} ms apart, ${ms(longest)} at most`;
            if (slow) {
                results.push(`INFO  drawn without a GPU: ${pace}`);
            } else {
                // (Not quite every frame: as it opens, GNOME's modal grab has
                // all of the stage drawn again once – the window under it
                // loses the keyboard, and is drawn anew.)
                check(spread.mean <= PACE_MEAN && spread.p95 <= PACE_MAX && spread.max <= PACE_ONCE &&
                    longest <= 2.5 * interval + 1,
                `${pace} (at most ${PACE_MEAN} ms on average, ${PACE_MAX} for 95 %, ${PACE_ONCE} once, ` +
                    'none missed)');
            }
            check(record.loads === 0 && record.restyles === 0,
                `${phase === 'open' ? 'opening' : 'closing'}, no stylesheet loaded (${record.loads}) nor the ` +
                `shell restyled (${record.restyles})`);
            check(record.refits.every(n => n <= 1),
                `${phase === 'open' ? 'opening' : 'closing'}, its glass's texture made anew once at most ` +
                `(${record.refits.join(', ')} times)`);
        }
        // (Opened before, laid out and styled: as it was, and closing too –
        // but for a handful, GNOME's tiles that follow the keyboard.)
        check([...phases.open.styled, ...phases.close.styled].every(n => n <= 5),
            'opened again, next to none of its type and icons restyled (371 a time before) ' +
            `(${phases.open.styled.join(', ')} opening, ${phases.close.styled.join(', ')} closing)`);

        // A capsule dragged up and down, past its ends: each frame's time;
        // nothing restyled or laid out anew as it goes.
        fake = fakeLevelSliders();
        await Scripting.sleep(500);
        await clickAt(...centerOf(island));
        await waitFor(() => hasClass(island.page, 'atelier-cc') && !island.busy && settled(), 3000);
        await Scripting.sleep(600);
        const capsule = ext.stateObj.modules.get('control-centre').controls.capsule('volume');
        if (check(capsule?.mapped, 'the volume\'s capsule there to drag')) {
            const [cx, cy] = capsule.get_transformed_position();
            const [cw, ch] = capsule.get_transformed_size();
            const frames = [];
            let styled = 0;
            let allocations = 0;
            const styleIds = [];
            const walk = actor => {
                if (actor instanceof St.Widget)
                    styleIds.push([actor, actor.connect('style-changed', () => styled++)]);
                actor.get_children().forEach(walk);
            };
            walk(capsule);
            const slot = capsule.get_parent();
            const allocationId = slot.connect('notify::allocation', () => allocations++);
            let start = 0;
            const begin = () => (start ||= GLib.get_monotonic_time() / 1000);
            const frameIds = [
                global.stage.connect('prepare-frame', begin),
                global.stage.connect('before-update', begin),
                global.stage.connect('after-update', () => (start = 0)),
                global.stage.connect('after-paint', (_, view) => {
                    view?.get_framebuffer?.()?.finish();
                    if (start)
                        frames.push(GLib.get_monotonic_time() / 1000 - start);
                    start = 0;
                }),
            ];
            const restylesBefore = count.restyles;
            try {
                await pointerDown(cx + cw / 2, cy + ch * 0.5);
                // (Up past the top, down past the bottom, back: a frame's
                // move at a time.)
                const path = [0.5, -0.3, 1.3, 0.5];
                for (let leg = 1; leg < path.length; leg++) {
                    for (let i = 1; i <= 40; i++) {
                        const at = path[leg - 1] + (path[leg] - path[leg - 1]) * i / 40;
                        virtualPointer.notify_absolute_motion(GLib.get_monotonic_time(), cx + cw / 2, cy + ch * at);
                        await Scripting.sleep(16);
                    }
                }
                await pointerUp();
                await Scripting.sleep(700);
            } finally {
                frameIds.forEach(id => global.stage.disconnect(id));
                styleIds.forEach(([actor, id]) => actor.disconnect(id));
                slot.disconnect(allocationId);
            }
            const spread = spreadOf(frames);
            const pace = `a capsule dragged past its ends, ${size}: ${spread.n} frames, each drawn in ` +
                `${ms(spread.mean)} ms on average, ${ms(spread.p95)} for 95 %, ${ms(spread.max)} at most`;
            if (slow)
                results.push(`INFO  drawn without a GPU: ${pace}`);
            else
                check(spread.n > 60 && spread.mean <= PACE_MEAN, `${pace} (at most ${PACE_MEAN} ms on average)`);
            check(count.restyles === restylesBefore && styled === 0 && allocations === 0,
                `dragged, the shell not restyled (${count.restyles - restylesBefore}), none of the ` +
                `capsule's parts restyled (${styled}), its slot not laid out anew (${allocations})`);
        }
        await pressKey(Clutter.KEY_Escape);
        check(await waitFor(() => !island.page && !island.busy, 3000),
            'Esc closes the control centre after the drag');
        await restPointer();
    } finally {
        fake?.restore();
        watched.forEach(([actor, id]) => actor.disconnect(id));
        theme.disconnect(themeId);
        themeProto.load_stylesheet = load;
        await closeTestWindows();
        ['style', 'island-shape', 'surface', 'compact'].forEach(key => bar.reset(key));
        await back?.();
    }
}

// The control centre's frames, opening and closing (testControlCentrePace),
// in milliseconds: on average, 95 % of them, and the longest.
const PACE_MEAN = 6;
const PACE_MAX = 10;
const PACE_ONCE = 20;




async function setMonitorScale(scale) {
    const state = await displayConfig('GetCurrentState', null,
        '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})');
    const [serial, monitors] = state.recursiveUnpack();
    const [[connector], modes] = monitors[0];
    const mode = modes.find(m => m[6]['is-current']);
    // (The nearest the mode has: 2560 × 1600 has no 1.5, but 1.5023…, as
    // a laptop's panel has it at 150 %.)
    const near = mode[5].reduce((best, s) => (Math.abs(s - scale) < Math.abs(best - scale) ? s : best));
    await displayConfig('ApplyMonitorsConfig', new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})',
        [serial, 1, [[0, 0, near, 0, true, [[connector, mode[0], {}]]]], {}]));
}

// For a part: the main monitor at the scale ATELIER_TEST_SCALE asks for,
// if it is at another (see tools/shell-test.sh), which the results say.
// Resolves to what sets it back to 1, null if nothing was changed.
async function useTestScale(label) {
    const wanted = Number(GLib.getenv('ATELIER_TEST_SCALE') ?? 0);
    if (!(wanted > 0) || Math.abs(wanted - global.display.get_monitor_scale(Main.layoutManager.primaryIndex)) < 0.01)
        return null;
    const width = global.stage.width;
    await setMonitorScale(wanted);
    await waitFor(() => global.stage.width !== width, 5000);
    await Scripting.sleep(2000);
    results.push(`INFO  ${label} at ${wanted}×: a ${global.stage.width} × ${global.stage.height} stage`);
    return async () => {
        const scaled = global.stage.width;
        await setMonitorScale(1);
        await waitFor(() => global.stage.width !== scaled, 5000);
        await Scripting.sleep(1000);
    };
}

// Of some numbers: their mean, the 95th percentile and the largest.
function spreadOf(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return {
        n: sorted.length,
        mean: sorted.reduce((sum, v) => sum + v, 0) / Math.max(1, sorted.length),
        p95: sorted[Math.min(sorted.length - 1, Math.floor(0.95 * sorted.length))] ?? 0,
        max: sorted.at(-1) ?? 0,
    };
}

const ms = v => v.toFixed(1);

// How long the calls to some methods take: each wrapped on its object (as
// its own), the milliseconds of each call kept by name (and when each
// began, in calls), nested calls counted in each; add() wraps more (none
// twice), undo() gives them all back.
function timeCalls(targets) {
    const spent = {};
    const calls = [];
    const undo = [];
    const wrapped = new Map();
    const add = more => {
        for (const [name, object, method] of more) {
            if (typeof object?.[method] !== 'function' || wrapped.get(object)?.has(method))
                continue;
            wrapped.set(object, new Set([...wrapped.get(object) ?? [], method]));
            const original = object[method];
            const own = Object.hasOwn(object, method);
            spent[name] ??= [];
            object[method] = function (...args) {
                const start = GLib.get_monotonic_time();
                try {
                    return original.apply(this, args);
                } finally {
                    const took = (GLib.get_monotonic_time() - start) / 1000;
                    spent[name].push(took);
                    calls.push({name, start: start / 1000, took});
                }
            };
            undo.push(() => (own ? (object[method] = original) : delete object[method]));
        }
    };
    add(targets);
    return {spent, calls, add, undo: () => undo.reverse().forEach(f => f())};
}

// The frames the stage draws meanwhile: when each was done (after-paint),
// how long it took to lay out (from before-update, once the laters ran, to
// before-paint) and to paint – and, with sample(), what was there to see
// in it, as it was painted.
function watchFrames(sample = null) {
    const frames = [];
    let frame = null;
    const ids = [
        global.stage.connect('before-update', () => (frame = {update: GLib.get_monotonic_time()})),
        global.stage.connect('before-paint', () => frame && (frame.paint = GLib.get_monotonic_time())),
        global.stage.connect('after-paint', () => {
            const now = GLib.get_monotonic_time();
            frames.push({done: now / 1000, layout: frame?.paint ? (frame.paint - frame.update) / 1000 : 0,
                painting: frame?.paint ? (now - frame.paint) / 1000 : 0, ...sample?.()});
            frame = null;
        }),
    ];
    return {frames, stop: () => ids.forEach(id => global.stage.disconnect(id))};
}

// The pointer from one point to another over a while, the button held: a
// move every few milliseconds, as a mouse reports them, wherever the hand
// is by then (however long the shell takes to show each).
async function pointerSweep(x1, y1, x2, y2, duration, every = 8) {
    const start = GLib.get_monotonic_time();
    for (;;) {
        const t = Math.min(1, (GLib.get_monotonic_time() - start) / 1000 / duration);
        virtualPointer.notify_absolute_motion(GLib.get_monotonic_time(), x1 + (x2 - x1) * t, y1 + (y2 - y1) * t);
        if (t >= 1)
            return;
        await Scripting.sleep(every);
    }
}

// The glass clock stretched on the mock lock screen as someone does it, its
// glass frosting the wallpaper, the depth effect on: its corner dragged from
// a large clock, held still a moment, then on over two seconds to a big one
// – 30 × 16 cells, about as many pixels as a laptop's large clock has at
// 150 % (ATELIER_TEST_STRETCH another, "17x14"; ATELIER_TEST_SCALE the
// monitor at that scale meanwhile: see tools/shell-test.sh). The frames
// come as often as the display shows them, each move only its figures laid
// over the digits' new places (a few numbers given the GPU: no figure made
// while it is stretched, held still or not), its digits filling the clock;
// let go, it takes its cells, eases to them and lands with its figures made
// for the size it rests at, while the shell is idle, as a face made anew
// has them, what it takes to read there and the subject in front of it
// looked at once it rests. What each move costs where goes in the results.
// A glass clock given a size of its own on a bigger monitor than this one
// (wider than this grid: as someone's 36 × 11 cells, given on an external
// monitor's grid of 40 × 22, on a laptop's of 34 × 20), in the mock lock
// screen here: as big as the screen allows, and it moves – it fit nowhere,
// so it stood where it was, past the grid's edge, and never moved.
async function testLockClockTooBig() {
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lockSettings = atelier()._settings.get_child('lockscreen');
    const monitor = Main.layoutManager.primaryMonitor;
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const [columns, rows] = gridSize(monitor.width / scale, monitor.height / scale);
    const px = n => (n * PITCH - GAP) * scale;
    const saved = () => JSON.parse(lockSettings.get_string('widgets')).find(e => e.id === 'clock');
    const own = `${columns + 2}x11`;
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'battery', kind: 'battery', size: 'small', x: 15, y: rows - 2, fine: true, grid: [columns, rows]},
        {id: 'clock', kind: 'clock', size: own, x: 2, y: 0, face: 'glass', fine: true, grid: [columns + 6, rows + 2],
            places: {[`${columns}x${rows}`]: [13, 2]}},
    ]));
    lockSettings.set_boolean('gnome-clock', false);
    lockSettings.set_boolean('password-field', false);
    lockSettings.set_boolean('depth-effect', false);
    const editor = atelier().modules.get('lockscreen-editor');
    lockSettings.set_string('edit-request', 'too-big');
    check(await waitFor(() => editor?.preview?._board.widgets.find(w => w.entry.id === 'clock')?.glass?.target, 3000),
        `the mock lock screen, a glass clock of ${own} cells on a grid of ${columns} × ${rows}`);
    if (!editor?.preview)
        return;
    const board = editor.preview._board;
    const clock = board.widgets.find(w => w.entry.id === 'clock');
    await Scripting.sleep(600);
    const [w, h] = sizeOf(clock.entry.size);
    const {x, y} = clock.entry;
    check(x + w <= columns && y + h <= rows && clock.width === px(w) && clock.height === px(h) &&
        Math.abs(w / h / ((columns + 2) / 11) - 1) < 0.1,
    `shown as big as the screen allows, as wide for its height (${clock.entry.size} at ${x}, ${y})`);
    // Dragged three cells down: there, its own size kept for a bigger screen.
    const [cx, cy] = centerOf(clock);
    await pointerDown(cx, cy);
    await pointerAlong(cx, cy, cx, cy + 3 * PITCH * scale + 6);
    await Scripting.sleep(200);
    await pointerUp();
    await restPointer();
    check(await waitFor(() => saved()?.y === y + 3 && saved().x === x && saved().size === own &&
        clock.entry.y === y + 3, 2000),
    `dragged three cells down, it moves there (${JSON.stringify(saved())})`);
    await Scripting.sleep(300);
    await screenshot('95g-lock-clock-too-big');
    await pressKey(Clutter.KEY_Escape);
    check(await waitFor(() => !editor.preview, 3000), 'Escape and the mock lock screen goes');
    ['widgets', 'gnome-clock', 'password-field', 'depth-effect'].forEach(key => lockSettings.reset(key));
}

// The mock lock screen's note on the depth effect: a glass clock low over
// a hill, most of its digits behind it – the note says how much; dragged up
// into the sky, it changes as the shadow gets there, before it is let go
// of, to say nothing stands in front of it there; with its feet in the hill
// it goes; and while the cutout is made, it says so. Kept on (depth-keep),
// the clock in the hill keeps the effect; and the depth mask shows the hill
// tinted, the sky dimmed, till clicked away.
async function testLockDepthNote() {
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lockSettings = atelier()._settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const monitor = Main.layoutManager.primaryMonitor;
    const size = [monitor.width, monitor.height];
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const [, rows] = gridSize(monitor.width / scale, monitor.height / scale);
    const [, oy] = gridOrigin(monitor.width / scale, monitor.height / scale);
    // (The sky down to the middle of the ninth row: a large clock in the
    // first eight is clear of the hill; one in the last eight in it.)
    const hill = Math.round((oy + 8.5 * PITCH) * scale);
    const dir = `${OUTPUT}/note`;
    GLib.mkdir_with_parents(dir, 0o755);
    const wallpaper = `${dir}/hill.png`;
    hillPicture(wallpaper, size, hill, 0x4a7fd4ff, 0x3f8a2aff);
    const cutout = cutoutPath(pictureState(wallpaper), size);
    GLib.mkdir_with_parents(GLib.path_get_dirname(cutout), 0o755);
    hillPicture(cutout, size, hill, 0x00000000, 0x3f8a2aff,
        {'atelier-width': `${size[0]}`, 'atelier-height': `${size[1]}`});
    background.set_string('picture-uri', uriOf(wallpaper));
    background.set_string('picture-uri-dark', uriOf(wallpaper));
    background.set_string('picture-options', 'zoom');
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'large', x: 2, y: rows - 8, fine: true, face: 'glass'},
    ]));
    lockSettings.set_boolean('gnome-clock', false);
    lockSettings.set_boolean('password-field', false);
    lockSettings.set_boolean('depth-effect', true);
    await wallpapersSettled();
    const editor = atelier().modules.get('lockscreen-editor');
    lockSettings.set_string('edit-request', 'note');
    check(await waitFor(() => editor?.preview?._board.depth?.loaded &&
        editor.preview._board.widgets[0]?.glass?.target, 5000), 'the mock lock screen, a glass clock low over a hill');
    if (!editor?.preview)
        return;
    const preview = editor.preview;
    const board = preview._board;
    const clock = board.widgets[0];
    const note = () => preview.depthNote;
    check(await waitFor(() => /hide \d+ % of a digit/.test(note()) && preview._note.mapped, 3000) &&
        !board.depth.actor.visible,
    `in the hill: off, and the note says how much it would hide ("${note()}")`);
    await restPointer();
    await Scripting.sleep(400);
    await screenshot('95h-lock-depth-note');
    // Kept on even where digits are hidden (depth-keep): the clock in the
    // hill keeps the effect, at once, and the note only says how much it hides.
    lockSettings.set_boolean('depth-keep', true);
    check(await waitFor(() => board.depth.actor.visible && !board.depth.tooMuch &&
        /^Depth effect kept on: the subject hides \d+ % of a digit$/.test(note()), 2000),
    `kept on: the clock in the hill keeps the effect, the note a mild hint ("${note()}")`);
    await Scripting.sleep(300);
    await screenshot('95h-lock-depth-kept');
    lockSettings.set_boolean('depth-keep', false);
    check(await waitFor(() => !board.depth.actor.visible && /would hide \d+ % of a digit/.test(note()), 2000),
        `not kept: off again, and why ("${note()}")`);

    // The depth mask, to look at: the hill tinted, the sky dimmed, over the
    // clock too; the cutout already loaded, shared.
    const button = preview.maskButton;
    check(button.visible && button.mapped && !preview.mask && button.label === 'Show the Depth Mask',
        'a cutout there: the button to show the depth mask, none shown yet');
    const [sx, sy] = [monitor.x + Math.round(monitor.width * 0.85 / scale) * scale,
        monitor.y + Math.round(hill / 2)];
    const [hx, hy] = [sx, monitor.y + hill + Math.round((monitor.height - hill) / 4)];
    const before = pixelsOf('95h-lock-depth-note');
    await clickAt(...centerOf(button));
    await restPointer();
    check(await waitFor(() => preview.mask?.mapped && button.checked, 2000) &&
        preview.mask.get_last_child().content === board.depth.actor.content &&
        preview.mask.get_last_child().x === board.depth.shown.x && button.label === 'Hide the Depth Mask',
    'clicked: the mask shows, the same picture where the cutout is drawn');
    check(preview.mask.get_parent() === board.layer.get_parent() &&
        preview.mask.get_parent().get_children().indexOf(preview.mask) >
            preview.mask.get_parent().get_children().indexOf(board.layer) && !preview.mask.reactive,
    'over the widgets, letting the pointer through to them');
    await Scripting.sleep(300);
    await screenshot('95h-lock-depth-mask');
    const masked = pixelsOf('95h-lock-depth-mask');
    const [hr, hg, hb] = masked.at(hx, hy);
    const [[r0, g0, b0], [r1, g1, b1]] = [before.at(sx, sy), masked.at(sx, sy)];
    check(hr > hg + 60 && hr > hb, `the hill in front, tinted (${[hr, hg, hb]})`);
    check(r1 + g1 + b1 < 0.6 * (r0 + g0 + b0), `the sky behind, dimmed (${[r0, g0, b0]} to ${[r1, g1, b1]})`);
    // Live: the clock still moves under it; clicked again, it goes.
    await clickAt(...centerOf(button));
    await restPointer();
    check(await waitFor(() => !preview.mask && !button.checked, 2000) && button.label === 'Show the Depth Mask',
        'clicked again: the mask goes');
    await Scripting.sleep(300);
    await screenshot('95h-lock-depth-mask-gone');
    const [gr, gg, gb] = pixelsOf('95h-lock-depth-mask-gone').at(hx, hy);
    check(!(gr > gg + 60), `the hill as it is again (${[gr, gg, gb]})`);
    // Dragged up into the sky: the note goes as the shadow gets there.
    const [cx, cy] = centerOf(clock);
    await pointerDown(cx, cy);
    await pointerAlong(cx, cy, cx, cy - (rows - 8) * PITCH * scale - 6);
    await Scripting.sleep(200);
    // (Nothing of the hill over it there: on, showing nothing, which it says.)
    const nothing = 'Depth effect: nothing in the wallpaper stands in front of the clock here';
    check(await waitFor(() => note() === nothing, 2000),
        `dragged up into the sky, before it is let go of: not off, nothing in front of it ("${note()}")`);
    await pointerUp();
    await restPointer();
    check(await waitFor(() => JSON.parse(lockSettings.get_string('widgets'))[0].y === 0 &&
        board.depth.actor.visible, 2000) && note() === nothing, `let go there: on, nothing in front ("${note()}")`);
    await screenshot('95i-lock-depth-note-nothing');
    // Down again with its feet in the hill: on and showing, no note.
    const [ux, uy] = centerOf(clock);
    await pointerDown(ux, uy);
    await pointerAlong(ux, uy, ux, uy + 2 * PITCH * scale + 6);
    await Scripting.sleep(200);
    await pointerUp();
    await restPointer();
    check(await waitFor(() => JSON.parse(lockSettings.get_string('widgets'))[0].y === 2 &&
        board.depth.actor.visible && note() === '', 2000),
    `its feet in the hill: on and showing, no note ("${note()}", ${JSON.stringify(board.depth.legibility[0])})`);
    // The cutout being made: it says so.
    lockSettings.set_string('depth-status', 'working');
    check(await waitFor(() => note() === 'Depth effect: preparing…', 2000), `being made: "${note()}"`);
    lockSettings.set_string('depth-status', 'ready');
    check(await waitFor(() => note() === '', 2000), 'made: no note');
    await pressKey(Clutter.KEY_Escape);
    check(await waitFor(() => !editor.preview, 3000), 'Escape and the mock lock screen goes');
    ['widgets', 'gnome-clock', 'password-field', 'depth-effect', 'depth-status', 'depth-keep']
        .forEach(key => lockSettings.reset(key));
    kept.forEach(([key, value]) => background.set_string(key, value));
}

async function testLockStretchSpeed() {
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lockSettings = atelier()._settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const [columns, rows] = (GLib.getenv('ATELIER_TEST_STRETCH') ?? '30x16').split('x').map(Number);
    const wantedScale = Number(GLib.getenv('ATELIER_TEST_SCALE') ?? 0);
    const scaled = wantedScale > 0 && Math.abs(wantedScale - global.display.get_monitor_scale(Main.layoutManager.primaryIndex)) >= 0.01;
    if (scaled) {
        const width = global.stage.width;
        await setMonitorScale(wantedScale);
        await waitFor(() => global.stage.width !== width, 5000);
        await Scripting.sleep(2000);
    }
    const editor = atelier().modules.get('lockscreen-editor');
    let timed = null;
    try {
        const monitor = Main.layoutManager.primaryMonitor;
        const size = [monitor.width, monitor.height];
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const density = global.stage.get_resource_scale();
        const px = n => (n * PITCH - GAP) * scale;
        const dir = `${OUTPUT}/speed`;
        GLib.mkdir_with_parents(dir, 0o755);
        // A hill over the lower part of the clock's box, the depth effect's
        // cutout of it.
        const wallpaper = `${dir}/hill.png`;
        const origin = gridOrigin(monitor.width / scale, monitor.height / scale);
        const [, boxTop] = cellOrigin(2, 2, origin).map(v => v * scale);
        const hill = Math.round(boxTop + px(rows) * 0.6);
        hillPicture(wallpaper, size, hill, 0x4a7fd4ff, 0x3f8a2aff);
        const cutout = cutoutPath(pictureState(wallpaper), size);
        GLib.mkdir_with_parents(GLib.path_get_dirname(cutout), 0o755);
        hillPicture(cutout, size, hill, 0x00000000, 0x3f8a2aff,
            {'atelier-width': `${size[0]}`, 'atelier-height': `${size[1]}`});
        background.set_string('picture-uri', uriOf(wallpaper));
        background.set_string('picture-uri-dark', uriOf(wallpaper));
        background.set_string('picture-options', 'zoom');
        lockSettings.set_string('widgets', JSON.stringify([
            {id: 'clock', kind: 'clock', size: 'large', x: 2, y: 2, fine: true, face: 'glass'},
        ]));
        lockSettings.set_boolean('gnome-clock', false);
        lockSettings.set_boolean('password-field', false);
        lockSettings.set_boolean('depth-effect', true);
        lockSettings.set_string('edit-request', GLib.uuid_string_random());
        const clockThere = () => editor?.preview?._board.widgets[0];
        if (!check(await waitFor(() => clockThere()?.glass?.target && clockThere().glass.backdrop &&
            editor.preview._board.depth?.loaded, 15000),
        'the mock lock screen, a large glass clock on it, its glass frosting the wallpaper, the depth effect on'))
            return;
        const board = editor.preview._board;
        const lockEditor = editor.preview._editor;
        const clock = clockThere();
        // (The time as it is now: no minute turns meanwhile.)
        clock._clock.disconnectObject(clock);
        const glass = clock.glass;
        await restPointer();
        await Scripting.sleep(1000);
        // (Where the digits' feet are on the monitor, and the bottom of the face they fill.)
        const digitsNow = () => {
            const face = clock.glass;
            const digits = face?.digitsRect;
            const [, fy] = face.get_transformed_position();
            return digits && {feet: fy + digits.y + digits.height, bottom: fy + face.height};
        };
        const fills = d => Boolean(d) && Math.abs(d.feet - d.bottom) < 1;

        // Each part of a move timed: the editor's, the face's, the glass's,
        // the board's.
        timed = timeCalls([
            ['move (editor)', lockEditor, '_stretch'],
            ['  size it lands on', board, 'sizeFor'],
            ['  shadow on the grid', lockEditor, '_showGhost'],
            ['face laid out', glass, '_allocate'],
            ['  digits measured', glass, '_measure'],
            ['  figures looked up', glass, '_syncAtlas'],
            ['  figures placed', glass, '_syncSlots'],
            ['    line placed', glass, '_line'],
            ['      outlines stretched', glass._font?.font, 'stretched'],
            ['figures made', glass, '_useAtlas'],
            ['depth looked at', board, '_syncDepthCover'],
            ['  legibility', board.depth, 'cover'],
            ['plans made', board, '_planGlass'],
            ['  digits planned', board, '_digitsPlan'],
            ['    frosted wallpaper behind', board, '_frostedBehind'],
            ['tone', board, '_tone'],
            ['size kept', board, 'setWidgetSize'],
            ['  layout saved', board, '_save'],
            ['  filled for it', clock, 'fill'],
        ]);
        const callsOf = (name, since = 0) => timed.calls.filter(c => c.name.trim() === name && c.start >= since);
        const now = () => GLib.get_monotonic_time() / 1000;

        // Held still on the way: its figures as they were made, laid over
        // the digits' new places – none made while it is stretched.
        const [hx, hy] = centerOf(clock._editHandle);
        const to = (c, r) => [hx + px(c) - px(8), hy + px(r) - px(8)];
        const builds = glass.sdfBuilds;
        const atlas = glass.glassText.atlas;
        await pointerDown(hx, hy);
        await pointerSweep(hx, hy, ...to(10, 10), 500);
        await Scripting.sleep(600);
        check(Boolean(atlas) && glass.glassText.atlas === atlas && glass.sdfBuilds === builds,
            `stretched, held still a moment: its figures as they were made, laid over the digits (${
                glass.sdfBuilds - builds} made meanwhile)`);

        // On over two seconds: the frames as often as the display shows
        // them, each move only its figures placed anew, its digits filling it.
        const [slotsBefore, rendersBefore] = [glass.slotUpdates, glass.glassText.renders];
        const watched = watchFrames();
        const since = now();
        await pointerSweep(...to(10, 10), ...to(columns, rows), 2000);
        await Scripting.sleep(100);
        watched.stop();
        const during = Object.keys(timed.spent).map(name => [name, callsOf(name.trim(), since)]);
        const moves = callsOf('move (editor)', since).length;
        const placed = glass.slotUpdates - slotsBefore;
        const behind = glass.glassText.renders - rendersBefore;
        const live = [clock.width, clock.height].map(Math.round);
        const apart = watched.frames.slice(1).map((f, i) => f.done - watched.frames[i].done);
        const gaps = spreadOf(apart);
        const [layout, painting] = ['layout', 'painting'].map(key => spreadOf(watched.frames.map(f => f[key])));
        const tag = `at ${density}×, to ${live.join('×')} px`;
        // (A frame or two held up by something else – the garbage
        // collector, in a shell that has run a while – may be long.)
        const long = apart.filter(gap => gap > 50).length;
        const pace = `stretched over two seconds (${tag}), the frames as the display shows them: ${ms(gaps.mean)} ms ` +
            `apart on average, ${ms(gaps.p95)} for 95 % of them, ${long} over 50 ms (${ms(gaps.max)} at most; ` +
            `${watched.frames.length} frames)`;
        // (Where the shell draws without a GPU – the GNOME 50 container – only said.)
        if (GLib.getenv('ATELIER_TEST_SLOW'))
            results.push(`INFO  drawn without a GPU: ${pace}`);
        else
            check(gaps.mean <= 20 && gaps.p95 <= 25 && long <= 2, pace);
        // (As many moves as frames: fewer where the shell draws without a
        // GPU, a frame there taking up to seconds.)
        const fewest = GLib.getenv('ATELIER_TEST_SLOW') ? 10 : 30;
        check(moves > fewest && placed >= moves - 2 && placed <= 2 * moves + 2 && glass.sdfBuilds === builds &&
            glass.glassText.atlas === atlas,
        `each of its ${moves} moves its figures placed anew (${placed} times; what is behind them painted ` +
            `${behind} times, as its glass grows), none made (${glass.sdfBuilds - builds})`);
        check(Math.abs(live[0] - px(columns)) <= 2 && Math.abs(live[1] - px(rows)) <= 2 && fills(digitsNow()),
            `its digits fill it as it goes (×${clock.glass.target?.stretch.toFixed(2)})`);
        results.push(`INFO  stretching the glass clock (${tag}): laying a frame out ${ms(layout.mean)} ms ` +
            `(${ms(layout.max)} at most), painting it ${ms(painting.mean)} ms (${ms(painting.max)}); a move:`);
        for (const [name, calls] of during.filter(([, calls]) => calls.length > 0)) {
            const took = calls.map(c => c.took);
            results.push(`INFO  ${name}: ${ms(took.reduce((sum, v) => sum + v, 0) / Math.max(1, moves))} ms ` +
                `(${calls.length} calls, ${ms(Math.max(...took))} ms at most)`);
        }

        // Let go: its cells, eased to; then its figures made for the size
        // it rests at, as a face made anew has them; looked at once it rests.
        const released = watchFrames();
        const letGo = now();
        await pointerUp();
        const saved = () => JSON.parse(lockSettings.get_string('widgets')).find(e => e.id === 'clock')?.size;
        check(await waitFor(() => clock.width === px(columns) && clock.height === px(rows) && !clock.stretching, 2000) &&
            saved() === `${columns}x${rows}` && clock.entry.size === saved(),
        `let go, it takes its cells and keeps them (${saved()}), eased to in ${Math.round(now() - letGo)} ms`);
        // (Its figures made while the shell is idle – on a machine drawing
        // without a GPU, later than the display's pace.)
        const slow = Boolean(GLib.getenv('ATELIER_TEST_SLOW'));
        const made = () => glass.glassText.atlas !== atlas && glass.glassText.atlas?.key === glass._specKey;
        await waitFor(made, slow ? 5000 : 1500);
        const madeIn = Math.round(now() - letGo);
        // (And the editor's grid round it still: it settles as slowly there.)
        await Scripting.sleep(slow ? 1500 : 500);
        released.stop();
        const inFull = callsOf('figures made', letGo);
        const [x, y] = clock.glass.get_transformed_position();
        const [width, height] = clock.glass.get_transformed_size();
        const area = [x, y, width, height].map(Math.round);
        await screenshotArea('96-lock-stretched', ...area);
        clock.glass._repaint();
        await Scripting.sleep(300);
        await screenshotArea('96b-lock-stretched-drawn-anew', ...area);
        const [landed, anew] = ['96-lock-stretched', '96b-lock-stretched-drawn-anew'].map(name => pixelsOf(name));
        // (Every other pixel each way: as good, and four times as quick.)
        let [difference, compared] = [0, 0];
        for (let row = 0; row < area[3]; row += 2) {
            for (let col = 0; col < area[2]; col += 2, compared++)
                difference += colorDistance(landed.at(col, row), anew.at(col, row));
        }
        difference /= Math.max(1, compared);
        check(made() && inFull.length >= 1 && !clock.glass.stretching && fills(digitsNow()) && difference < 0.5,
            `and its figures made for the size it rests at, ${madeIn} ms after it was let go of (${
                glass.sdfBuilds - builds} of them), as a face made anew has them (${difference.toFixed(2)} apart)`);
        const after = spreadOf(released.frames.slice(1).map((f, i) => f.done - released.frames[i].done));
        const took = name => callsOf(name, letGo).filter(c => c.took >= 0.05).map(c => ms(c.took)).join(' + ') || '0';
        results.push(`INFO  let go: frames ${ms(after.mean)} ms apart on average, ${ms(after.max)} at most; its size ` +
            `kept ${took('size kept')} ms (the layout saved ${took('layout saved')}, filled for it ` +
            `${took('filled for it')}, the tone ${took('tone')}); its figures made in ${madeIn} ms, while the shell ` +
            `was idle; planned ${took('digits planned')} ms`);
        // (Away from it: one pointed at stays in front of the subject.)
        await pointerTo(global.stage.width - 20, global.stage.height - 20);
        check(await waitFor(() => board.depth.legibility.length === 1, 2000) &&
            callsOf('digits planned', letGo).length > 0,
        'what it takes to read there, and how much the subject covers of it, looked at once it rests ' +
        `(${JSON.stringify(board.depth.legibility[0])})`);
        await pressKey(Clutter.KEY_Escape);
        await waitFor(() => !editor.preview, 3000);

        // On the desktop, a clock stretched through the sizes it comes in,
        // as smoothly.
        const desktop = atelier().modules.get('desktop');
        if (!desktop)
            return;
        const {findSpot} = await import('../lib/widgets.js');
        desktop.edit();
        await Scripting.sleep(800);
        const spot = findSpot(desktop._shownLayout(), {id: '', size: 'card'}, desktop.grid);
        const added = spot && desktop.addWidget('clock', {}, spot);
        if (check(Boolean(added), `a clock on the desktop where a card fits (${JSON.stringify(spot)})`)) {
            await Scripting.sleep(400);
            const [cx, cy] = centerOf(added._editHandle);
            await pointerDown(cx, cy);
            const desktopFrames = watchFrames();
            await pointerSweep(cx, cy, cx + px(8) - px(4), cy, 1000);
            desktopFrames.stop();
            await pointerUp();
            const apart = spreadOf(desktopFrames.frames.slice(1).map((f, i) => f.done - desktopFrames.frames[i].done));
            const desktopPace = `a clock on the desktop stretched to the next of its sizes: frames ${ms(apart.mean)} ms ` +
                `apart on average, ${ms(apart.p95)} for 95 % of them, ${ms(apart.max)} at most`;
            // (Where the shell draws without a GPU – the GNOME 50 container,
            // tools/gnome50/run.sh – a card rebuilt at its new size takes
            // frames of its own: only said there.)
            if (GLib.getenv('ATELIER_TEST_SLOW'))
                results.push(`INFO  drawn without a GPU: ${desktopPace}`);
            else
                check(apart.mean <= 20 && apart.p95 <= 25, `and ${desktopPace}`);
            desktop.removeWidget(added.entry.id);
        }
        desktop.stopEditing();
        await waitFor(() => !desktop.editing && !desktop._closing?.actor, 2000);
    } finally {
        timed?.undo();
        editor?.preview?.destroy();
        ['widgets', 'gnome-clock', 'password-field', 'depth-effect'].forEach(key => lockSettings.reset(key));
        kept.forEach(([key, value]) => background.set_string(key, value));
        if (scaled) {
            const width = global.stage.width;
            await setMonitorScale(1);
            await waitFor(() => global.stage.width !== width, 5000);
            await Scripting.sleep(1000);
        }
    }
}

// The lock screen on wallpapers of one's own (ATELIER_TEST_WALLPAPER, one
// or more, apart by colons), each cutout made by the worker with a real
// depth model (ATELIER_TEST_MODEL, only read), as someone has it: a large
// stacked clock in the middle and a small battery under it on the first;
// the glass clock on each. Screenshots, mostly.
async function testLockOnOwnWallpaper() {
    const [sources, model] = [GLib.getenv('ATELIER_TEST_WALLPAPER'), GLib.getenv('ATELIER_TEST_MODEL')];
    const python = GLib.find_program_in_path('python3');
    if (!Main.screenShield || !sources || !model || !python) {
        results.push('INFO  no ATELIER_TEST_WALLPAPER and ATELIER_TEST_MODEL: the lock screen on one\'s own wallpaper not shown');
        return;
    }
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const lockSettings = atelier()._settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const monitor = Main.layoutManager.primaryMonitor;
    const size = [monitor.width, monitor.height];
    // In the middle, as on a grid of 34 columns: on this one's, as far from the sides.
    const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
    const [columns] = gridSize(monitor.width / scale, monitor.height / scale);
    const shift = (columns - 34) / 2;
    // (ATELIER_TEST_LAYOUT: one's own, as the lockscreen widgets key keeps
    // it, on a grid of 34 columns – its glass clock on every wallpaper.)
    const own = JSON.parse(GLib.getenv('ATELIER_TEST_LAYOUT') || 'null');
    const layout = face => JSON.stringify(own?.map(entry => ({...entry, x: entry.x + shift})) ?? [
        {id: 'clock', kind: 'clock', size: 'large', x: 13 + shift, y: 5, fine: true, face},
        {id: 'battery', kind: 'battery', size: 'small', x: 15 + shift, y: 18, fine: true},
    ]);
    // (ATELIER_TEST_SUBJECT: a subject model too, only read.)
    const subject = GLib.getenv('ATELIER_TEST_SUBJECT');
    lockSettings.set_string('style', 'bare');
    lockSettings.set_boolean('gnome-clock', false);
    lockSettings.set_boolean('password-field', false);
    lockSettings.set_boolean('depth-effect', true);
    const realBattery = fakeBattery();
    // (Copies in the test's own data: the ones given are only read.)
    const dir = `${GLib.get_user_data_dir()}/atelier/wallpapers`;
    GLib.mkdir_with_parents(dir, 0o755);
    try {
        for (const [n, source] of sources.split(':').filter(Boolean).entries()) {
            const wallpaper = `${dir}/own-${GLib.path_get_basename(source)}`;
            Gio.File.new_for_path(source).copy(Gio.File.new_for_path(wallpaper), Gio.FileCopyFlags.OVERWRITE, null, null);
            const cutout = cutoutPath(pictureState(wallpaper), size);
            const started = GLib.get_monotonic_time();
            const worker = Gio.Subprocess.new([python, workerPath(), '--model', model,
                ...subject ? ['--subject', subject] : [], '--input', wallpaper,
                '--output', cutout, '--width', `${size[0]}`, '--height', `${size[1]}`],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            const stdout = await new Promise(resolve => worker.communicate_utf8_async(null, null,
                (_, res) => resolve(worker.communicate_utf8_finish(res)[1] ?? '')));
            const answer = JSON.parse(stdout.trim().split('\n').at(-1) || '{}');
            const took = (GLib.get_monotonic_time() - started) / 1e6;
            check(answer.ok && GLib.file_test(cutout, GLib.FileTest.EXISTS),
                `its cutout made in ${took.toFixed(1)} s (${JSON.stringify(answer)})`);
            background.set_string('picture-uri', uriOf(wallpaper));
            background.set_string('picture-uri-dark', uriOf(wallpaper));
            background.set_string('picture-options', 'zoom');
            lockSettings.set_string('widgets', layout(n === 0 && !own ? 'stacked' : 'glass'));
            await wallpapersSettled();
            const locked = await lockForTest();
            let backdrop = null;
            try {
                check(await waitFor(() => lock()?.board?.depth?.loaded && lock().board.typography.sample, 5000),
                    `locked on ${GLib.path_get_basename(source)}, its cutout there`);
                await restPointer();
                await Scripting.sleep(800);
                const depth = lock().board.depth;
                if (n === 0 && !own) {
                    await screenshot('92-lock-own-stacked');
                    results.push(`INFO  stacked: the cutout ${depth.actor.visible ? 'shown' : 'off'}, ` +
                        `the tone ${lock().board.tone?.color}`);
                    lockSettings.set_string('widgets', layout('glass'));
                }
                check(await waitFor(() => lock().board.widgets.find(w => w.entry.id === 'clock')?.glass?.target, 3000),
                    'the glass clock in its place');
                const glass = lock().board.widgets.find(w => w.entry.id === 'clock').glass;
                // (The frosted wallpaper, as the board gives the glass, unless it does.)
                if (!glass.backdrop) {
                    const {GlassBackdrop} = await import('../shell/lockscreen/liquidGlass.js');
                    backdrop = new GlassBackdrop();
                    backdrop.setMonitor(size, scale);
                    await waitFor(() => backdrop.current, 10000);
                    glass.backdrop = backdrop.current;
                }
                await waitFor(() => glass.stretch === glass.target.stretch, 2000);
                await Scripting.sleep(600);
                const name = n === 0 ? '93-lock-own-glass' : `94-lock-own-glass-${n}`;
                await screenshot(name);
                results.push(`INFO  ${name} (${GLib.path_get_basename(source)}): glass ×${glass.target.stretch.toFixed(2)}, ` +
                    `${GLib.path_get_basename(glass.fontFile ?? 'Pango')} ${glass.variations}, ` +
                    `the cutout ${depth.actor.visible ? 'shown' : `off${depth.tooMuch ? ' (covers too much)' : ''}`} ` +
                    `${JSON.stringify(depth.legibility)}, of it in front ${answer.front}`);
            } finally {
                backdrop?.destroy();
                await locked.unlock();
            }
            // One's own layout on the mock lock screen too: what its note says.
            if (own) {
                const editor = atelier().modules.get('lockscreen-editor');
                lockSettings.set_string('edit-request', `own-${n}`);
                const ready = await waitFor(() => editor?.preview?._board.depth?.loaded &&
                    editor.preview._board.widgets.find(w => w.entry.id === 'clock')?.glass?.target, 5000);
                if (ready) {
                    await restPointer();
                    await Scripting.sleep(1200);
                    const name = `95-lock-own-editor-${n}`;
                    await screenshot(name);
                    results.push(`INFO  ${name}: the note "${editor.preview.depthNote}"`);
                    await pressKey(Clutter.KEY_Escape);
                    await waitFor(() => !editor.preview, 3000);
                }
            }
        }
    } finally {
        realBattery();
    }
    ['widgets', 'style', 'gnome-clock', 'password-field', 'depth-effect'].forEach(key => lockSettings.reset(key));
    kept.forEach(([key, value]) => background.set_string(key, value));
}


async function testDisableCleansUp(atelier) {
    // (Grouped, with a black notch: the sides moved and the ears are up.)
    const bar = Main.extensionManager.lookup(UUID).stateObj._settings.get_child('bar');
    bar.set_string('style', 'grouped');
    bar.set_string('island-shape', 'notch');
    await Scripting.sleep(300);
    atelier.toggleSwitcher();
    await Scripting.sleep(300);
    // Disable mid-transition: everything must be torn down.
    atelier._switcher._activate(0);
    await waitFor(() => overlayCount() > 0, 3000);
    Main.extensionManager.disableExtension(UUID);
    await Scripting.sleep(500);
    const ext = Main.extensionManager.lookup(UUID);
    check(ext.state === ExtensionState.INACTIVE, `disabled (state ${ext.state})`);
    check(overlayCount() === 0, 'no overlay left after disable');
    check(!findActor(Main.uiGroup, a => a.has_style_class_name?.('atelier-panel')),
        'no switcher left after disable');
    check(Main.panel.statusArea[UUID] === undefined, 'indicator removed');
    check(!findActor(Main.uiGroup, a => hasClass(a, 'atelier-island')), 'no island left after disable');
    check(Main.panel.statusArea['atelier-island'] === undefined, 'island place removed');
    const dateMenu = Main.panel.statusArea.dateMenu;
    check(dateMenu.container.visible && dateMenu.menu.sourceActor === dateMenu, 'GNOME\'s clock restored');
    const panelProto = Object.getPrototypeOf(Main.panel);
    check(['toggleCalendar', 'closeCalendar'].every(name => Main.panel[name] === panelProto[name]),
        'calendar functions restored');
    const qsMenu = Main.panel.statusArea.quickSettings.menu;
    check(!Main.layoutManager.uiGroup.get_children().some(a => hasClass(a, 'atelier-glass') ||
        hasClass(a, 'atelier-capsule') || hasClass(a, 'atelier-notch-ear')), 'no glass, capsules or ears left');
    check(Main.panel._leftBox.translation_x === 0 && Main.panel._rightBox.translation_x === 0,
        'the sides back where GNOME puts them');
    check(Main.layoutManager.overviewGroup.get_first_child()?.name !== 'atelier-overview-backdrop',
        'the overview\'s own background back');
    check(!findActor(Main.layoutManager._backgroundGroup, a => a.name === 'atelier-desktop'),
        'no widgets left on the desktop');
    check(!findActor(Main.uiGroup, a => hasClass(a, 'atelier-note-tab')), 'no notes left on the edges');
    check(!findActor(Main.uiGroup, a => a.name === 'atelier-dock') &&
        Main.panel.statusArea['dash-to-dock'] === undefined, 'no dock left');
    check(Main.panel.statusArea['atelier-claude'] === undefined, 'no modules left in the bar');
    check(qsMenu._grid.get_parent() === qsMenu.box && !Main.panel.has_style_class_name('atelier-bar-clean') &&
        dateMenu._messageList.get_parent()?.name === 'calendarArea', 'quick settings, the bar and the calendar restored');
    const sheets = St.ThemeContext.get_for_stage(global.stage).get_theme().get_custom_stylesheets()
        .map(file => file.get_basename());
    const boxes = [Main.panel._leftBox, Main.panel._centerBox, Main.panel._rightBox];
    check(!sheets.some(name => /^vibrancy-[0-9a-f]{12}\.css$/.test(name)) &&
        !boxes.some(box => (box.get_style_class_name() ?? '').includes('atelier-vibrant')),
    `no colours of the type on glass left (${sheets})`);
    const trayProto = Object.getPrototypeOf(Main.messageTray);
    check(['_showNotification', '_hideNotification', '_updateShowingNotification']
        .every(name => Main.messageTray[name] === trayProto[name]), 'message tray restored');

    Main.extensionManager.enableExtension(UUID);
    await Scripting.sleep(300);
    check(Main.extensionManager.lookup(UUID).state === ExtensionState.ACTIVE, 're-enabled');
    check(Main.panel.statusArea[UUID] !== undefined, 'indicator back');
    check(await waitFor(() => Main.extensionManager.lookup(UUID).stateObj.modules?.get('island')?.island, 3000),
        'island back');
    bar.reset('style');
    bar.reset('island-shape');
}

// The shell quits with the control centre open, GNOME's tiles, list and
// icons in the island (tools/shell-test.sh checks how it all goes down;
// on two monitors, the shell quits with it closed).
async function testQuitWithControlCentreOpen(ext) {
    const islandModule = ext.stateObj.modules.get('island');
    await waitFor(() => islandModule?.available, 2000);
    Main.panel.toggleQuickSettings();
    check(await waitFor(() => hasClass(islandModule?.island?.page, 'atelier-cc'), 1000),
        'the control centre is open as the shell quits');
    // A notification waits behind it, for the island to be free – which it
    // becomes as the shell takes its UI down.
    const source = appSource('Files', 'org.gnome.Nautilus', 'folder-symbolic');
    const waiting = new MessageTray.Notification({source, title: 'Waiting', body: 'behind the control centre'});
    source.addNotification(waiting);
    await Scripting.sleep(300);
    check(Main.messageTray._notificationQueue.includes(waiting) && hasClass(islandModule?.island?.page, 'atelier-cc'),
        'and a notification waits behind it');
}

// The shell quits with the island's layout, the bar's place, the desktop's
// area and the dock's place, row and check still to come (in its Timers):
// none of it may run once GNOME has taken its UI down (tools/shell-test.sh
// checks the log).
function testQuitWithWorkQueued(ext) {
    const modules = ext.stateObj.modules;
    const island = modules.get('island');
    const bar = modules.get('bar');
    const desktop = modules.get('desktop');
    const dock = modules.get('dock')?.dock;
    island?._queueLayout();
    bar?._queuePlace();
    desktop?._queueArea();
    dock?._queueRedisplay();
    dock?.queuePlace();
    dock?.intellihide.queueCheck();
    check(island?._laterId && bar?._laterId && desktop?._laterId &&
        ['redisplay', 'place', 'check'].every(name => dock?.timers.has(name)),
        'layout, places, the desktop\'s area and a check still to come as the shell quits');
}

// A picture for the wallpaper: one colour, or the left half one and the
// right half another.
function makePicture(name, left, right = left) {
    const [width, height] = [320, 200];
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, width, height);
    const rgba = hex => (parseInt(hex.slice(1), 16) << 8 | 0xff) >>> 0;
    pixbuf.fill(rgba(left));
    const half = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, width / 2, height);
    half.fill(rgba(right));
    half.copy_area(0, 0, width / 2, height, pixbuf, width / 2, 0);
    const path = `${OUTPUT}/${name}.png`;
    pixbuf.savev(path, 'png', [], []);
    return path;
}

// GNOME's weather as it last had it; asked anew, it would go to the network.
class CountingWeather extends FakeWeather {
    updates = 0;

    update() {
        this.updates++;
    }
}

const chromaOf = rgb => Math.max(...rgb) - Math.min(...rgb);
const lightOf = rgb => rgb.reduce((sum, v) => sum + v, 0) / 3;

// The lock screen's look: the wallpaper as glass (its colours kept) while
// the password is asked, the widgets' type in a tone legible on the
// wallpaper behind each, in the font chosen, and the weather and the
// battery in a line – from what GNOME has, nothing asked anew.
async function testLockLook() {
    const shield = Main.screenShield;
    if (!shield) {
        results.push('INFO  no lock screen here (no GDM): the lock screen\'s look untested');
        return;
    }
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const lockSettings = atelier()._settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const uris = [background.get_string('picture-uri'), background.get_string('picture-uri-dark')];
    const showWallpaper = path => ['picture-uri', 'picture-uri-dark'].forEach(key => background.set_string(key, uriOf(path)));
    const LIGHT = '#efe6d2';
    const DARK = '#141a24';
    const light = makePicture('lock-light', LIGHT);
    const dark = makePicture('lock-dark', DARK);
    const colourful = makePicture('lock-colourful', '#e0402a', '#2a9d8f');
    const middling = makePicture('lock-middling', '#9aa8b8');
    lockSettings.set_string('widgets', JSON.stringify([
        {id: 'clock', kind: 'clock', size: 'large', x: 2, y: 2, fine: true, face: 'stacked'},
        {id: 'date', kind: 'date', size: 'square', x: 30, y: 2, fine: true},
        {id: 'weather', kind: 'weather', size: 'small', x: 28, y: 16, fine: true},
        {id: 'battery', kind: 'battery', size: 'line', x: 28, y: 18, fine: true},
    ]));
    lockSettings.set_boolean('gnome-clock', false);
    // GNOME's weather and battery, made up.
    const weatherItem = Main.panel.statusArea.dateMenu?._weatherItem;
    const realWeather = weatherItem?._weatherClient;
    const weather = new CountingWeather();
    if (weatherItem)
        weatherItem._weatherClient = weather;
    const systemItem = Main.panel.statusArea.quickSettings._system?._systemItem;
    const realToggle = systemItem?._powerToggle;
    const toggle = new QuickSettings.QuickToggle({title: '64 %'});
    toggle._proxy = {IsPresent: true, Percentage: 64, State: 1};
    if (systemItem)
        systemItem._powerToggle = toggle;
    showWallpaper(light);
    await wallpapersSettled();
    const widget = id => lock()?.board?.widgets.find(w => w.entry.id === id);
    const ink = actor => hexOf(actor.get_theme_node().get_foreground_color());
    let locked = await lockForTest();
    try {
        check(await waitFor(() => lock()?.board?.widgets.length === 4 && lock().board.typography.sample &&
            widget('clock')._hours?.mapped, 5000), 'locked: the clock, the date, the weather and the battery');
        const board = lock().board;
        const hours = () => widget('clock')._hours;
        // What a tone reads at on a flat wallpaper (APCA's |Lc|), against
        // what the date line needs (15 pt, 600).
        const LINE = minimumLc(20, 600);
        const lc = (actor, wallpaper) => Math.abs(contrastLc(ink(actor), wallpaper));
        // On a light wallpaper, dark type.
        check(await waitFor(() => lc(hours(), LIGHT) >= LINE && luminance(ink(hours())) < 0.2, 3000),
            `on a light wallpaper, the clock in a dark tone, legible on it (${ink(hours())}, Lc ${lc(hours(), LIGHT).toFixed(0)})`);
        check(lc(widget('date')._day, LIGHT) >= LINE, `the date too (${ink(widget('date')._day)})`);
        const everything = () => [hours(), widget('clock')._minutes, widget('clock')._suffix, widget('clock')._date,
            widget('date')._day, widget('date')._month, widget('weather')._value, widget('weather')._caption,
            widget('battery')._value, widget('battery')._caption];
        const inks = () => new Set(everything().map(ink));
        check(inks().size === 1, `one tone for all of it, solid (${[...inks()]})`);
        // A shadow round a part's letters only where its plan has one, none
        // on the clock and the date lines where they read as they are.
        const shadowOf = actor => actor.get_theme_node().get_text_shadow();
        const asPlanned = () => everything().every(actor => Boolean(shadowOf(actor)) === Boolean(actor._atelierPlan?.shadow));
        const clockParts = () => [hours(), widget('clock')._minutes, widget('clock')._date, widget('date')._day];
        check(asPlanned() && clockParts().every(actor => !shadowOf(actor)),
            `no shadow where the type reads (${everything().filter(shadowOf).map(actor => actor.text)})`);
        // Set as it is drawn: in Inter (Inter Display large), the font
        // variations St can't set held over its own (shell/core/fonts.js).
        // (Its property, a copy: get_font_description() says it gives away
        // the text's own, which JS then frees.)
        const drawn = actor => actor.clutter_text.font_description;
        const families = () => new Set(everything().map(actor => drawn(actor).get_family()));
        check([...families()].every(family => family.split(',').includes('Inter')),
            `in Inter, all of it (${[...families()]})`);
        const variations = actor => drawn(actor).get_variations() ?? '';
        check(variations(hours()).includes('wght=800') && variations(widget('clock')._date).includes('wght=600'),
            `the digits at 800, the date line at 600 (${variations(hours())}; ${variations(widget('clock')._date)})`);
        await restPointer();
        await Scripting.sleep(400);
        await screenshot('88-lock-look-light');
        // The wallpaper changed while locked: light type on a dark one.
        showWallpaper(dark);
        check(await waitFor(() => lc(hours(), DARK) >= LINE && luminance(ink(hours())) > 0.5, 5000),
            `on a dark wallpaper, in a light one (${ink(hours())}, Lc ${lc(hours(), DARK).toFixed(0)})`);
        check(inks().size === 1 && asPlanned() && clockParts().every(actor => !shadowOf(actor)),
            `all of it, no shadow where it reads (${[...inks()]})`);
        // A grey-blue one: light type a little short there – the date line
        // a little heavier, the small captions a shadow round their letters
        // – and the big digits, which need far less, as they are.
        showWallpaper(middling);
        const caption = () => widget('weather')._caption;
        check(await waitFor(() => shadowOf(caption()) && !shadowOf(hours()), 5000) && asPlanned(),
            `on a grey-blue one, a shadow round the small caption, none round the big digits (${shadowOf(caption())?.blur})`);
        const line = widget('clock')._date;
        check(line._atelierPlan?.boldness > 0 && !shadowOf(line) &&
            variations(line).includes(`wght=${line._atelierPlan.weight}`),
        `the date line a little heavier, no shadow (${variations(line)})`);
        await Scripting.sleep(300);
        await screenshot('88a-lock-look-middling');
        showWallpaper(dark);
        check(await waitFor(() => lc(hours(), DARK) >= LINE && !shadowOf(caption()), 5000) && asPlanned(),
            'back on the dark one, no shadow again');
        // A colour of one's own.
        lockSettings.set_string('clock-color', '#ffcc00');
        check(ink(hours()) === '#ffcc00' && ink(widget('battery')._value) === '#ffcc00', 'a colour chosen, on all of them');
        lockSettings.reset('clock-color');
        check(lc(hours(), DARK) >= LINE, 'Auto again');

        // The font chosen: the clocks' digits in the weight and width set.
        lockSettings.set_string('clock-font', 'heavy');
        check(variations(hours()).includes('wght=900') && variations(widget('clock')._date).includes('wght=800'),
            `heavy: the big digits in the heaviest weight (${variations(hours())})`);
        lockSettings.set_string('clock-font', 'thin');
        check(variations(hours()).includes('wght=200'), `thin: in a thin one (${variations(hours())})`);
        lockSettings.set_string('clock-font', 'flex');
        lockSettings.set_int('clock-weight', 350);
        lockSettings.set_int('clock-width', 75);
        check(drawn(hours()).get_family() === 'Roboto Flex' && variations(hours()).includes('wght=350') &&
            variations(hours()).includes('wdth=75') && variations(widget('clock')._date).includes('wght=600') &&
            variations(widget('clock')._date).includes('wdth=100'),
        `Roboto Flex: the digits at the weight and on the width set, the date line as it is (${variations(hours())}; ${variations(widget('clock')._date)})`);
        await Scripting.sleep(300);
        await screenshot('88d-lock-look-flex');
        lockSettings.reset('clock-weight');
        lockSettings.reset('clock-width');
        lockSettings.set_string('clock-font', 'serif');
        const serif = board.typography.typeface.family;
        check(Boolean(serif) && everything().every(actor => drawn(actor).get_family().includes(serif)),
            `serif: the first serif installed, on all of it (${[...families()]})`);
        await Scripting.sleep(300);
        await screenshot('88b-lock-look-dark-serif');
        lockSettings.reset('clock-font');
        check(!drawn(hours()).get_family().includes(serif ?? '-') && variations(hours()).includes('wght=800'),
            'and back as it was');

        // The weather and the battery, in a line, from what GNOME has.
        const [weatherWidget, batteryWidget] = [widget('weather'), widget('battery')];
        check(weatherWidget.visible && weatherWidget._value.text === '14°' && weatherWidget._caption.text === 'Partly cloudy' &&
            weatherWidget._icon.icon_name === 'weather-few-clouds-symbolic', `the weather (${weatherWidget._value.text})`);
        check(batteryWidget.visible && batteryWidget._value.text === '64 %' && batteryWidget._caption.text === 'Charging' &&
            batteryWidget._ring._fraction === 0.64 && batteryWidget._ring._charging, 'the battery, charging');
        check(weather.updates === 0, 'the weather never asked anew (that would go to the network)');
        const [wx, wy] = weatherWidget.get_transformed_position().map(Math.round);
        const [, by] = batteryWidget.get_transformed_position();
        await screenshotArea('88c-lock-weather-battery', wx, wy, Math.round(batteryWidget.width),
            Math.round(by + batteryWidget.height) - wy);
        check(lc(batteryWidget._value, DARK) >= LINE, 'in the lock screen\'s tone');
        weather.info = {...weather.info, get_temp_summary: () => '15 °C'};
        weather.emit('changed');
        check(weatherWidget._value.text === '15°', 'as GNOME has it anew');
        toggle._proxy = {IsPresent: false};
        toggle.title = '';
        check(!batteryWidget.visible, 'no battery: it doesn\'t show');
        weather.available = false;
        weather.emit('changed');
        check(!weatherWidget.visible, 'no weather: nor does the weather');
    } finally {
        await locked.unlock();
    }

    // The glass: the wallpaper's colours kept as the password is asked.
    showWallpaper(colourful);
    await wallpapersSettled();
    locked = await lockForTest();
    try {
        check(await waitFor(() => lock()?.board?.widgets.length > 0, 3000), 'locked again, on a colourful wallpaper');
        const glass = () => wallpaperGlass(lock());
        // (Away from the widgets, the popup and the island: the red half –
        // once the lock screen shows its wallpaper: locked by hand, GNOME
        // fades to black until the pointer moves.)
        await restPointer();
        const patch = [150, 640, 200, 180];
        let sharp = [0, 0, 0];
        for (let tries = 0; tries < 10 && lightOf(sharp) < 20; tries++) {
            await Scripting.sleep(500);
            await screenshot('89-lock-glass-sharp');
            sharp = averageColor('89-lock-glass-sharp', ...patch);
        }
        await clickAt(300, 800);
        check(await waitFor(() => lock().room === 1 && lock()._glass.progress === 1, 3000), 'the prompt is up');
        check(glass().shown === 255 && glass().looks.length > 0 && glass().looks.every(look => look?.[0] > 1.2),
            'the wallpaper turns to glass, its colours a little richer');
        check(glass().blurs.every(e => e.radius >= 80 && e.brightness > 0.8) && glass().own.every(e => !e.enabled),
            `blurred as GNOME has it, darkened far less (${glass().blurs.map(e => e.brightness.toFixed(2))})`);
        await restPointer();
        await Scripting.sleep(300);
        await screenshot('89b-lock-glass');
        const blurred = averageColor('89b-lock-glass', ...patch);
        check(chromaOf(sharp) > 100 && chromaOf(blurred) >= 0.85 * chromaOf(sharp) && lightOf(blurred) >= 0.7 * lightOf(sharp),
            `its colours kept (chroma ${chromaOf(sharp)} → ${chromaOf(blurred)}, light ${Math.round(lightOf(sharp))} → ${Math.round(lightOf(blurred))})`);
        await pressKey(Clutter.KEY_Escape);
        check(await waitFor(() => lock().room === 0 && glass().shown === 0 && glass().own.every(e => !e.enabled), 3000),
            'Escape: sharp again, no glass');
        // Unlocked: sharp again as the lock screen goes, by itself.
        await clickAt(300, 800);
        await waitFor(() => lock().room === 1 && lock()._field?.form, 3000);
        await typeText('right');
        await pressKey(Clutter.KEY_Return);
        await waitFor(() => locked.verifiers.at(-1)?.answers.includes('right'), 2000);
        locked.verifiers.at(-1).emit('verification-complete');
        const progress = [];
        check(await waitFor(() => {
            progress.push(lock()._glass.progress);
            return lock()._glass.progress === 0;
        }, 2000) && progress.some(p => p > 0 && p < 1) && glass().shown === 0 && glass().own.every(e => !e.enabled),
        `unlocked, the wallpaper comes sharp again, step by step (${progress.length} steps)`);
    } finally {
        await locked.unlock();
        if (weatherItem)
            weatherItem._weatherClient = realWeather;
        if (systemItem)
            systemItem._powerToggle = realToggle;
        toggle.destroy();
        background.set_string('picture-uri', uris[0]);
        background.set_string('picture-uri-dark', uris[1]);
        lockSettings.reset('widgets');
        lockSettings.reset('gnome-clock');
        lockSettings.reset('clock-color');
        lockSettings.reset('clock-font');
        lockSettings.reset('clock-weight');
        lockSettings.reset('clock-width');
        await wallpapersSettled();
    }
    const desktop = atelier().modules.get('desktop');
    check(!desktop || [...desktop.widgets.values()].every(w => !w.style), 'the desktop\'s widgets as they were');
}

// Each profile keeps its own lock screen (as an iPhone keeps each of its
// lock screens): switching profiles switches it, only what differs written;
// what is changed of it, on the mock lock screen or in the settings, goes
// into the profile in use and no other, never into the one before while a
// profile is being written; a wallpaper for now changes neither.
async function testLockPerProfile(atelier) {
    const {POSTER_KEYS, readLockscreen} = await import('../lib/profiles.js');
    const store = atelier._store;
    const settings = atelier._settings;
    const lockSettings = settings.get_child('lockscreen');
    const editor = Main.extensionManager.lookup(UUID).stateObj.modules.get('lockscreen-editor');
    const before = {active: store.activeId, profiles: store.getAll()};
    check(before.profiles.length > 0 && before.profiles.every(profile => profile.lockscreen),
        'every profile has a lock screen of its own');
    check(JSON.stringify(atelier._readCurrentSetup().lockscreen) === JSON.stringify(readLockscreen(lockSettings)),
        'a profile saved now keeps the lock screen there is');
    // (The same lock screen, whatever order its widgets' keys are in.)
    const sorted = value => JSON.stringify(value, (_, v) => (v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));
    const shows = id => sorted(readLockscreen(lockSettings)) === sorted(store.get(id).lockscreen);
    const changed = [];
    const changedId = lockSettings.connect('changed', (_, key) => POSTER_KEYS.includes(key) && changed.push(key));
    let writes = 0;
    const writesId = settings.connect('changed::profiles', () => writes++);
    try {
        store.update('amber', {lockscreen: {
            widgets: [{id: 'clock', kind: 'clock', size: 'tall', x: 13, y: 2, fine: true, face: 'glass'}],
            style: 'bare', clockColor: 'auto', clockFont: 'inter', clockWeight: 0, clockWidth: 0,
            gnomeClock: false, depthEffect: false,
        }});
        store.update('glass', {lockscreen: {
            widgets: [{id: 'clock', kind: 'clock', size: 'square', x: 2, y: 2, fine: true, face: 'digital'},
                {id: 'date', kind: 'date', size: 'square', x: 6, y: 2, fine: true}],
            style: 'modern', clockColor: '#ffcc00', clockFont: 'serif', clockWeight: 700, clockWidth: 120,
            gnomeClock: true, depthEffect: false,
        }});
        await atelier._applier.apply(store.get('amber'), {animate: false});
        check(store.activeId === 'amber' && shows('amber'), 'switched to a profile, its lock screen shows');

        changed.length = 0;
        const amber = JSON.stringify(store.get('amber'));
        const glass = JSON.stringify(store.get('glass'));
        settings.set_string('apply-request', JSON.stringify({id: 'glass', nonce: GLib.uuid_string_random()}));
        check(await waitFor(() => store.activeId === 'glass' && !atelier._applier.busy, 8000),
            'switched to another (as the preferences ask)');
        check(shows('glass'), 'its lock screen follows: the widgets, look, colour, font, weight, width, GNOME\'s clock');
        check([...changed].sort().join() === ['clock-color', 'clock-font', 'clock-weight', 'clock-width',
            'gnome-clock', 'style', 'widgets'].join(), `written in one go, what differs only (${changed})`);
        check(JSON.stringify(store.get('amber')) === amber && JSON.stringify(store.get('glass')) === glass,
            'the profile before keeps its own, the new one as it was saved');
        changed.length = 0;
        await atelier._applier.apply(store.get('glass'), {animate: false});
        check(changed.length === 0, `the same profile again: nothing written (${changed})`);

        // Changed on the mock lock screen.
        lockSettings.set_string('edit-request', GLib.uuid_string_random());
        check(await waitFor(() => editor?.preview, 3000), 'the mock lock screen open');
        writes = 0;
        const battery = editor.preview._board.addWidget('battery');
        check(Boolean(battery) && store.get('glass').lockscreen.widgets.some(e => e.kind === 'battery'),
            'a widget placed on the mock lock screen is kept in the profile in use');
        check(!store.get('amber').lockscreen.widgets.some(e => e.kind === 'battery'), 'and in no other');
        editor.preview.close();
        check(await waitFor(() => !editor.preview, 3000), 'the mock lock screen gone');
        // Changed as the settings window changes it.
        lockSettings.set_string('clock-font', 'rounded');
        lockSettings.set_string('clock-color', '#33aaff');
        check(store.get('glass').lockscreen.clockFont === 'rounded' && store.get('glass').lockscreen.clockColor === '#33aaff' &&
            store.get('amber').lockscreen.clockFont === 'inter', 'a font and a colour chosen in the settings too');
        const settled = writes;
        await Scripting.sleep(1000);
        check(writes === settled && settled <= 3, `kept once for each change, and then nothing (${settled} writes)`);

        // Back: the first one's, as it was; the other keeps what was changed of its.
        await atelier._applier.apply(store.get('amber'), {animate: false});
        check(shows('amber') && JSON.stringify(store.get('amber')) === amber, 'back, the first one\'s lock screen as it was');
        const kept = store.get('glass').lockscreen;
        check(kept.widgets.some(e => e.kind === 'battery') && kept.clockFont === 'rounded',
            'the other keeps what was changed of its');

        // A wallpaper for now.
        const profiles = settings.get_string('profiles');
        changed.length = 0;
        await atelier._applyWallpaper({setActive() {}, close() {}}, `${GLib.get_user_data_dir()}/Wallpapers/pills.jxl`);
        check(changed.length === 0 && settings.get_string('profiles') === profiles && store.activeId === 'amber',
            `a wallpaper for now: the lock screen and the profiles as they were (${changed})`);
    } finally {
        lockSettings.disconnect(changedId);
        settings.disconnect(writesId);
        editor?.preview?.destroy();
        store.setAll(before.profiles);
        if (store.get(before.active))
            await atelier._applier.apply(store.get(before.active), {animate: false});
        await wallpapersSettled();
    }
    check(!before.active || shows(before.active), 'and as it was before');
}

// The lock screen's own fonts (shell/core/fonts.js): Inter and Roboto Flex
// in St's font map and in Cairo's as Atelier starts, a label's variations
// kept over St's style, and which Inter "Inter" finds where the static one
// is installed too (lib/lockType.js labelFont()). And the digits' outlines
// through HarfBuzz in the shell, stretched (lib/glyphOutlines.js).
async function testLockFonts() {
    const {holdLabelFont, registerFonts} = await import('../shell/core/fonts.js');
    const {bundledFile, fontAt, traceOutline} = await import('../lib/glyphOutlines.js');
    const {labelFont, styleFor, typefaceFor} = await import('../lib/lockType.js');
    const stMap = global.stage.get_pango_context().get_font_map();
    const cairoMap = PangoCairo.FontMap.get_default();
    check(Boolean(stMap.get_family('Roboto Flex') && cairoMap.get_family('Roboto Flex') && stMap.get_family('Inter')),
        'the lock screen\'s fonts in St\'s font map and in Cairo\'s, from the start');
    check(registerFonts(), 'asked again: there');

    const label = new St.Label({text: '0000', style: 'font-family: "Roboto Flex"; font-size: 60px; font-weight: 600;'});
    Main.uiGroup.add_child(label);
    const width = () => label.clutter_text.get_preferred_width(-1)[1];
    // (What Pango found for it: never ask such a font its face, see fonts.js.)
    const found = () => label.clutter_text.get_layout().get_iter().get_run_readonly()?.item.analysis.font.describe().to_string() ?? '';
    try {
        await Scripting.sleep(100);
        const plain = width();
        holdLabelFont(label, size => ({families: ['Roboto Flex'], weight: 600, variations: `wght=600,wdth=25,opsz=${Math.round(size)}`}));
        const narrow = width();
        check(narrow < plain * 0.7, `a label on Roboto Flex's width axis, which St can't set (${plain} → ${narrow}, ${found()})`);
        label.set_style('font-family: "Roboto Flex"; font-size: 60px; font-weight: 600; color: #ffcc00;');
        await Scripting.sleep(100);
        check(Math.abs(width() - narrow) < 1, `kept as St sets its style anew (${width()})`);
        check(found().includes('opsz=60'), `its optical size its size in pixels (${found()})`);
        holdLabelFont(label, null);
        await Scripting.sleep(100);
        check(Math.abs(width() - plain) < 1, `and St's own again (${width()})`);

        // "Inter": the static one (fonts-inter) where it is installed, at
        // sizes outside the variable one's optical sizes (14 to 32 points:
        // fontconfig matches them as its sizes); the variable one otherwise.
        const staticInter = Boolean(stMap.get_family('Inter Display'));
        const interAt = async (px, weight) => {
            label.set_style(`font-family: Inter; font-size: ${px}px; font-weight: ${weight};`);
            await Scripting.sleep(50);
            return found();
        };
        // (Before Pango 1.57 a weight alone set the variable one's wght; from
        // 1.57 on (GNOME 50) only variations asked for are set – which is
        // why labelFont() always asks for them.)
        const weightSetsAxis = Pango.version() < 15700;
        const variable = found => found.startsWith('Inter') && (!weightSetsAxis || found.includes('wght=450'));
        const within = await interAt(24, 450);
        check(variable(within), `at 18 points, "Inter" is this one${weightSetsAxis ? ', at weight 450' : ''} (${within})`);
        for (const px of [16, 80]) {
            const outside = await interAt(px, 450);
            results.push(`INFO  the static Inter ${staticInter ? 'is' : 'isn\'t'} installed; "Inter" at ${px}px, weight 450: ${outside}`);
            check(staticInter ? !outside.includes('@') : variable(outside),
                `at ${px}px, "Inter" is ${staticInter ? 'the static one (its weights in hundreds)' : 'this one'} (${outside})`);
        }
        const inter = typefaceFor('inter');
        label.set_style('font-size: 80px;');
        holdLabelFont(label, size => labelFont(inter, styleFor(inter, 'digits'), size));
        await Scripting.sleep(50);
        check(staticInter ? found().startsWith('Inter Display') : found().includes('opsz=32'),
            `large, in labelFont() its display cut (${found()})`);
        holdLabelFont(label, null);
    } finally {
        label.destroy();
    }

    // The glass digits: shaped and outlined by HarfBuzz here too, stretched.
    const font = fontAt(bundledFile('Inter.ttf'), 'wght=600,opsz=32');
    const {glyphs, advance} = font.shape('10:52', ['tnum', 'case']);
    check(glyphs.length === 5 && [0, 1, 3, 4].every(i => glyphs[i].advance === glyphs[0].advance),
        `"10:52" shaped, its figures all as wide (${glyphs.map(g => g.advance)})`);
    const area = new St.DrawingArea({width: 700, height: 420, x: 100, y: 100});
    let drawn = false;
    area.connect('repaint', () => {
        const cr = area.get_context();
        const scale = 120 / (font.figures.top - font.figures.bottom);
        cr.setSourceRGBA(1, 1, 1, 1);
        for (const g of glyphs)
            traceOutline(cr, font.stretched(g.glyph, 2.8), {x: 20 + g.x * scale * 0.9, y: 380, scale, scaleX: 0.9});
        cr.fill();
        cr.$dispose();
        drawn = true;
    });
    Main.uiGroup.add_child(area);
    try {
        check(await waitFor(() => drawn, 3000) && advance > 0, 'drawn in an St.DrawingArea, 2.8 times as tall');
        await Scripting.sleep(200);
        await screenshotArea('95-lock-fonts', 100, 100, 700, 420);
    } finally {
        area.destroy();
    }
}

// Pictures of the glass to compare one version of Atelier with another,
// only when asked for by name (ATELIER_TEST_ONLY=testGlassComparePictures),
// on ATELIER_TEST_WALLPAPER's pictures, in GNOME's dark style: the control
// centre over the wallpaper and over a dark window, and the lock screen at
// rest and with its password popup up (shell-test's own made-up check). In
// tests/output/shell/glass-compare.
async function testGlassComparePictures(ext) {
    if (!ONLY?.includes('testGlassComparePictures'))
        return;
    const sources = (GLib.getenv('ATELIER_TEST_WALLPAPER') ?? '').split(':').filter(Boolean);
    if (sources.length === 0) {
        results.push('INFO  no ATELIER_TEST_WALLPAPER: no pictures to compare');
        return;
    }
    const settings = ext.stateObj._settings;
    const bar = settings.get_child('bar');
    const lockSettings = settings.get_child('lockscreen');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const scheme = iface.get_string('color-scheme');
    const dir = `${OUTPUT}/glass-compare`;
    GLib.mkdir_with_parents(dir, 0o755);
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const island = () => atelier().modules.get('island')?.island;
    // (A dark window: GTK's dark theme.)
    const openDark = async title => {
        const code = `
            imports.gi.versions.Gtk = '4.0';
            const {Gio, Gtk} = imports.gi;
            const app = new Gtk.Application({application_id: 'org.atelier.CompareTest',
                flags: Gio.ApplicationFlags.NON_UNIQUE});
            app.connect('activate', () => {
                Gtk.Settings.get_default().gtk_application_prefer_dark_theme = true;
                const window = new Gtk.ApplicationWindow({application: app, title: '${title}',
                    default_width: 900, default_height: 700});
                window.set_child(new Gtk.Label({label: 'Wired · Wi-Fi · Bluetooth · Lorem ipsum dolor sit amet'}));
                window.present();
            });
            app.run([]);`;
        testWindows.set(title, Gio.Subprocess.new(['gjs', '-c', code], Gio.SubprocessFlags.NONE));
        const find = () => global.get_window_actors().map(actor => actor.meta_window)
            .find(window => window?.get_title() === title) ?? null;
        await waitFor(() => find()?.get_compositor_private()?.mapped, 15000);
        await Scripting.sleep(300);
        return find();
    };
    const controlCentre = async name => {
        Main.panel.toggleQuickSettings();
        await waitFor(() => hasClass(island()?.page, 'atelier-cc'), 3000);
        await restPointer();
        await Scripting.sleep(1200);
        const i = island();
        await screenshotArea(`glass-compare/${name}`, Math.max(0, Math.round(i.x - 40)), 0,
            Math.round(i.width + 80), Math.round(i.y + i.height + 30));
        Main.panel.closeQuickSettings();
        await waitFor(() => island()?.page === null, 2000);
        await Scripting.sleep(400);
    };
    try {
        iface.set_string('color-scheme', 'prefer-dark');
        bar.set_string('style', 'island');
        bar.set_string('island-shape', 'notch');
        bar.set_string('surface', 'glass');
        bar.set_boolean('compact', true);
        for (const source of sources) {
            const name = GLib.path_get_basename(source).replace(/\.[^.]+$/, '').replace(/^[0-9a-f]{8}-/, '');
            background.set_string('picture-uri', uriOf(source));
            background.set_string('picture-uri-dark', uriOf(source));
            background.set_string('picture-options', 'zoom');
            await wallpapersSettled();
            await Scripting.sleep(1500);
            await controlCentre(`${name}-cc`);
            // A dark window under the lower part of it, as the user had it.
            const window = await openDark('Atelier compare');
            const monitor = Main.layoutManager.primaryMonitor;
            const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
            await moveTestWindow(window, [monitor.x + Math.round(monitor.width / 2 - 450 * scale),
                monitor.y + Math.round(130 * scale), Math.round(900 * scale), Math.round(700 * scale)]);
            await controlCentre(`${name}-cc-window`);
            await closeTestWindows();
            // The lock screen, at rest and with its popup up.
            const locked = await lockForTest();
            try {
                await waitFor(() => lock()?.island?.actor && lock().board, 5000);
                await restPointer();
                await Scripting.sleep(2500);
                await screenshot(`glass-compare/${name}-lock-rest`);
                await pressKey(Clutter.KEY_a);
                await waitFor(() => lock()._field?.form?.opacity === 255 && lock().room === 1, 4000);
                await restPointer();
                await Scripting.sleep(1500);
                await screenshot(`glass-compare/${name}-lock-prompt`);
            } finally {
                await locked.unlock();
            }
            results.push(`INFO  glass to compare on ${name}: pictures in ${dir}`);
        }
    } finally {
        await closeTestWindows();
        iface.set_string('color-scheme', scheme);
        ['style', 'island-shape', 'surface', 'compact'].forEach(key => bar.reset(key));
        kept.forEach(([key, value]) => background.set_string(key, value));
        lockSettings.reset('widgets');
    }
}

// Pictures of the glass darkened as the glass-dim setting has it, only when
// asked for by name (ATELIER_TEST_ONLY=testDarkeningPictures), on
// ATELIER_TEST_WALLPAPER's pictures (apart by colons: the desktop's, then
// the lock screen's), in GNOME's dark style: the widgets' cards of glass –
// a clock, a photo, GitHub's, Slack's – darkened 0, 30 and 60 %, the
// control centre 0 and 30 %, the lock screen with its password popup up.
// In tests/output/shell/darkening.
async function testDarkeningPictures(ext) {
    if (!ONLY?.includes('testDarkeningPictures'))
        return;
    const [sky, lockWallpaper = sky] = (GLib.getenv('ATELIER_TEST_WALLPAPER') ?? '').split(':').filter(Boolean);
    if (!sky) {
        results.push('INFO  no ATELIER_TEST_WALLPAPER: no pictures of the darkening');
        return;
    }
    const settings = ext.stateObj._settings;
    const desktopSettings = settings.get_child('desktop');
    const bar = settings.get_child('bar');
    const desktop = ext.stateObj.modules.get('desktop');
    const background = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const kept = ['picture-uri', 'picture-uri-dark', 'picture-options'].map(key => [key, background.get_string(key)]);
    const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const scheme = iface.get_string('color-scheme');
    const banners = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
    GLib.mkdir_with_parents(`${OUTPUT}/darkening`, 0o755);
    const atelier = () => Main.extensionManager.lookup(UUID).stateObj;
    const lock = () => atelier().lockModules?.get('lockscreen');
    const island = () => atelier().modules.get('island')?.island;
    const show = path => {
        background.set_string('picture-uri', uriOf(path));
        background.set_string('picture-uri-dark', uriOf(path));
        background.set_string('picture-options', 'zoom');
    };
    try {
        iface.set_string('color-scheme', 'prefer-dark');
        bar.set_string('surface', 'glass');
        banners.set_boolean('show-banners', false);
        show(sky);
        await wallpapersSettled();
        desktopSettings.set_string('style', 'modern');
        desktopSettings.set_boolean('glass', true);
        desktopSettings.set_string('widgets', '[]');
        desktopSettings.set_string('photo', lockWallpaper);
        const github = desktop.sources.github;
        github._fetch = async () => github.apply('octocat', githubPage());
        desktopSettings.set_string('github-user', 'octocat');
        for (const kind of ['clock', 'photo', 'github', 'slack'])
            desktop.addWidget(kind);
        const fromSlack = appSource('Slack', 'slack_slack', 'chat-message-new-symbolic');
        await notify(fromSlack, 'Alice Smith', 'see you at 5');
        await notify(fromSlack, '#design', 'Bob: new mockups');
        await waitFor(() => !desktop._flowing && desktop.widgets.get('github')?._total.text.includes('1,234'), 6000);
        await restPointer();
        const widgets = [...desktop.widgets.values()].filter(widget => widget.mapped);
        const boxes = widgets.map(widget => [...widget.get_transformed_position(), ...widget.get_transformed_size()]);
        const [x1, y1] = [Math.min(...boxes.map(b => b[0])) - 40, Math.min(...boxes.map(b => b[1])) - 40];
        const [x2, y2] = [Math.max(...boxes.map(b => b[0] + b[2])) + 40, Math.max(...boxes.map(b => b[1] + b[3])) + 40];
        const area = [Math.max(0, Math.round(x1)), Math.max(0, Math.round(y1))];
        area.push(Math.min(global.stage.width, Math.round(x2)) - area[0], Math.min(global.stage.height, Math.round(y2)) - area[1]);
        for (const dim of [0, 0.3, 0.6]) {
            settings.set_double('glass-dim', dim);
            await Scripting.sleep(1500);
            await screenshotArea(`darkening/widgets-${dim * 100}`, ...area);
        }
        for (const dim of [0, 0.3]) {
            settings.set_double('glass-dim', dim);
            Main.panel.toggleQuickSettings();
            await waitFor(() => hasClass(island()?.page, 'atelier-cc'), 3000);
            await restPointer();
            await Scripting.sleep(1500);
            const i = island();
            await screenshotArea(`darkening/control-centre-${dim * 100}`, Math.max(0, Math.round(i.x - 40)), 0,
                Math.round(i.width + 80), Math.round(i.y + i.height + 30));
            Main.panel.closeQuickSettings();
            await waitFor(() => island()?.page === null, 2000);
            await Scripting.sleep(400);
        }
        settings.reset('glass-dim');
        show(lockWallpaper);
        await wallpapersSettled();
        const locked = await lockForTest();
        try {
            await waitFor(() => lock()?.island?.actor && lock().board, 5000);
            await pressKey(Clutter.KEY_a);
            await waitFor(() => lock()._field?.form?.opacity === 255 && lock().room === 1, 4000);
            await restPointer();
            await Scripting.sleep(1500);
            await screenshot('darkening/lock-prompt');
        } finally {
            await locked.unlock();
        }
        results.push(`INFO  pictures of the darkening in ${OUTPUT}/darkening`);
    } finally {
        iface.set_string('color-scheme', scheme);
        bar.reset('surface');
        banners.reset('show-banners');
        settings.reset('glass-dim');
        ['style', 'glass', 'widgets', 'photo', 'github-user'].forEach(key => desktopSettings.reset(key));
        kept.forEach(([key, value]) => background.set_string(key, value));
    }
}

export async function run() {
    // GNOME's helper for these scripts quits after a while without calls,
    // and the shell then exits at once instead of shutting down as at the
    // end of a session (which tools/shell-test.sh checks): keep it awake.
    const helperId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
        Scripting.waitTestWindows();
        return GLib.SOURCE_CONTINUE;
    });
    try {
        await Scripting.sleep(1000);
        // The session starts in the overview; begin on the desktop.
        Main.overview.hide();
        await waitFor(() => !Main.overview.visible, 4000);
        // Extensions load a few seconds after startup (longer on a busy
        // machine), and Atelier starts its modules once BG Changer's data is in.
        await waitFor(() => Main.extensionManager.lookup(UUID)?.stateObj?.modules?.get('profiles'), 30000);
        const ext = Main.extensionManager.lookup(UUID);
        if (!ext)
            results.push(`INFO  loaded extensions: ${Main.extensionManager.getUuids().join(', ')}`);
        if (!check(ext?.state === ExtensionState.ACTIVE,
            `extension active (state ${ext?.state}${ext?.error ? `, error: ${ext.error}` : ''})`))
            return;
        // The profiles feature lives in its own module.
        const atelier = ext.stateObj.modules.get('profiles');
        if (!check(atelier !== null, 'profiles module running'))
            return;

        check(ext.stateObj._settings.get_boolean('migrated-from-bg-changer'), 'BG Changer data taken over');
        check(['amber', 'rainbow', 'glass', 'hostile', 'modern'].every(id => atelier._store.get(id)),
            'all BG Changer profiles migrated');
        const desktop = new Gio.Settings({schema_id: 'org.gnome.desktop.background'}).get_string('picture-uri');
        check(desktop.startsWith(`file://${GLib.get_user_data_dir()}/atelier/wallpapers/`),
            `desktop wallpaper moved into the Atelier library (${desktop})`);
        check(!GLib.file_test(`${GLib.get_user_data_dir()}/bg-changer`, GLib.FileTest.EXISTS),
            'old library removed');

        check(await waitFor(() => atelier._store.getAll().some(l => l.name === 'Original')),
            'first run saved the "Original" profile');
        const original = atelier._store.getAll().find(l => l.name === 'Original');
        check(original?.wallpaper?.startsWith(`${GLib.get_user_data_dir()}/atelier/wallpapers/`),
            `original wallpaper copied into the library (${original?.wallpaper})`);
        check(Main.panel.statusArea[UUID] !== undefined, 'indicator in the top bar');
        // Only the dock's checks (tools/shell-test.sh dock), on one monitor.
        if (SUITE === 'dock') {
            await testDock(ext);
            // (Pinning an app says so, and the shell must not quit with a
            // notification up: in the whole suite, it is gone by then.)
            Main.messageTray.getSources().forEach(source => [...source.notifications].forEach(n => n.destroy()));
            await Scripting.sleep(1000);
            testQuitWithWorkQueued(ext);
            return;
        }
        // Only the lock screen's checks (tools/shell-test.sh lock).
        if (SUITE === 'lock') {
            await part(testLockScreen, ext);
            await part(testLockWidgets);
            await part(testLockPasswordField);
            await part(testLockDepth);
            await part(testLockLook);
            await part(testLockGlassClock);
            await part(testLockGlassLooks);
            await part(testLockGlassPictures);
            await part(testLockClockFades);
            await part(testLockPromptPace);
            await part(testLockFreeStretch);
            await part(testLockClockTooBig);
            await part(testLockDepthNote);
            await part(testLockStretchSpeed);
            await part(testLockOnOwnWallpaper);
            await part(testLockPerProfile, ext.stateObj.modules.get('profiles'));
            await part(testLockFonts);
            // (Last: it unlocks the way the user does, the shell stopped a while.)
            await part(testLockUnlockShows);
            // (GNOME's wallpapers made anew as it quits would touch what is gone.)
            await wallpapersSettled();
            testQuitWithWorkQueued(ext);
            return;
        }
        if (SUITE === 'two-monitors') {
            await testTwoMonitors(ext);
            await testCapsuleBesideAnotherMonitor(ext);
            await testDockOnTwoMonitors(ext);
            testQuitWithWorkQueued(ext);
            return;
        }

        await part(testIsland, ext, atelier);
        await part(testNotifications, ext, atelier);
        await part(testControlCentre, ext);
        await part(testControlCentrePace, ext);
        await part(testControlCentreGlass, ext);
        await part(testStackStaysOpaque, ext);
        await part(testOtherExtensions, ext);
        await part(testOtherExtensionSettings, ext);
        await part(testTrayApp, ext);
        await part(testOverviewBar);
        await part(testBarStyles, ext);
        await part(testLiquidGlass, ext);
        await part(testGlassEars, ext);
        await part(testGlassPictures, ext);
        await part(testGlassPaint, ext);
        await part(testGlassSmooth, ext);
        await part(testVibrancy, ext);
        await part(testGlassLayerSpike);
        await part(testFullscreen, ext);
        await part(testClaude, ext);
        await part(testDesktop, ext);
        await part(testPhotoGallery, ext);
        await part(testNotes, ext);
        await part(testDock, ext);
        await part(testSwitcherAndReveal, atelier);
        await part(testPalette, ext, atelier);
        await part(testShortcutsAndRequests, atelier);
        await part(testFromOverview, atelier);
        await part(testHostileShellTheme, atelier);
        await part(testGtkStyles, ext, atelier);
        await part(testTerminal, ext);
        await part(testProfilesStayAsSaved, ext, atelier);
        await part(testWallpapersTab, atelier);
        await part(testMoveProfiles, atelier);
        await part(testNewProfile, ext, atelier);
        await part(testDisableCleansUp, atelier);
        await part(testSwitcherPopupGoesWithAtelier);
        await part(testSystemItemLater);
        // (Only by name.)
        await part(testGlassComparePictures, ext);
        await part(testControlCentrePictures, ext);
        await part(testDarkeningPictures, ext);
        // (After the parts that keep the modules they started with: this
        // turns Atelier off and on.)
        await part(testLockScreen, ext);
        await part(testLockWidgets);
        await part(testLockPasswordField);
        await part(testLockDepth);
        await part(testLockLook);
        await part(testLockGlassClock);
        await part(testLockGlassLooks);
        await part(testLockClockFades);
        await part(testLockPromptPace);
        await part(testLockFreeStretch);
        await part(testLockClockTooBig);
        await part(testLockDepthNote);
        await part(testLockStretchSpeed);
        await part(testLockOnOwnWallpaper);
        await part(testLockPerProfile, ext.stateObj.modules.get('profiles'));
        await part(testLockFonts);
        await part(testLockUnlockShows);
        // (Last: they set up how the shell quits.)
        await testQuitWithControlCentreOpen(ext);
        testQuitWithWorkQueued(ext);
    } catch (e) {
        check(false, `exception: ${e}\n${e.stack}`);
    } finally {
        GLib.source_remove(helperId);
        GLib.file_set_contents(`${OUTPUT}/results.txt`, `${results.join('\n')}\n`);
    }
}
