// Pictures decoded in a process of their own (lib/pictureWorker.js), handed
// back as GdkPixbufs. GdkPixbuf's async loading only reads asynchronously:
// it decodes in the reads' callbacks, on the main thread – a piece at a
// time for JPEG or PNG, but all at once at the end where its loader can't
// take a picture in pieces (JPEG XL, SVG…): one of GNOME's own wallpapers
// stopped the shell some 120 ms each time it was decoded so. Where there is
// no gjs to run the worker, or it fails, the picture is decoded the old way.
// Shared by the shell and the preferences: only GLib/Gio/GdkPixbuf may be
// used here.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.File.prototype, 'read_async');
Gio._promisify(Gio.InputStream.prototype, 'close_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_async');

const WORKER = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('pictureWorker.js').get_path();
// Workers at once at most: a folder of wallpapers thumbnailed goes a few
// at a time, not all of them at once.
const RUNNING_MOST = 2;
const NEWLINE = 10;

let gjs; // (undefined: not looked for yet; null: none)
let warned = false;
let running = 0;
const waiting = [];

// A turn to run a worker (a running one hands its turn over as it ends).
function turn() {
    if (running < RUNNING_MOST) {
        running++;
        return Promise.resolve();
    }
    return new Promise(resolve => waiting.push(resolve));
}

function endTurn() {
    const next = waiting.shift();
    if (next)
        next();
    else
        running--;
}

/**
 * A picture, decoded elsewhere.
 *
 * @param {string} path
 * @param {number} width - at most so wide, its aspect kept (0: as large as it is)
 * @param {number} height - at most so high
 * @param {Gio.Cancellable} [cancellable]
 * @returns {Promise<GdkPixbuf.Pixbuf>} turned as its camera says
 */
export async function decodeAtScale(path, width, height, cancellable = null) {
    if (gjs === undefined)
        gjs = GLib.find_program_in_path('gjs');
    if (!gjs)
        return decodeHere(path, width, height, cancellable);
    try {
        return await decodeElsewhere(path, width, height, cancellable);
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            throw e;
        // (A picture that can't be read fails here too, as it did.)
        const pixbuf = await decodeHere(path, width, height, cancellable);
        if (!warned)
            console.warn(`Atelier: pictures are decoded in the shell, the worker failed: ${e.message}`);
        warned = true;
        return pixbuf;
    }
}

async function decodeElsewhere(path, width, height, cancellable) {
    await turn();
    try {
        const size = [width, height].map(v => `${Math.max(0, Math.round(v))}`);
        const process = Gio.Subprocess.new([gjs, '-m', WORKER, path, ...size],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        let stdout, stderr;
        try {
            [stdout, stderr] = await process.communicate_async(null, cancellable);
        } catch (e) {
            process.force_exit();
            throw e;
        }
        if (!process.get_successful()) {
            const said = stderr ? new TextDecoder().decode(stderr.get_data()).trim() : '';
            throw new Error(said || `the picture worker failed on ${path}`);
        }
        return pixbufOf(stdout);
    } finally {
        endTurn();
    }
}

// What the worker wrote: a line of JSON, then the pixels.
function pixbufOf(bytes) {
    const data = bytes?.get_data() ?? new Uint8Array();
    const end = data.indexOf(NEWLINE);
    if (end < 0)
        throw new Error('the picture worker wrote no picture');
    const {width, height, channels, rowstride, alpha} = JSON.parse(new TextDecoder().decode(data.subarray(0, end)));
    const pixels = data.subarray(end + 1);
    if (!(width > 0 && height > 0) || pixels.length < (height - 1) * rowstride + width * channels)
        throw new Error('the picture worker wrote too little');
    return GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(pixels), GdkPixbuf.Colorspace.RGB, alpha, 8,
        width, height, rowstride);
}

// The old way: GdkPixbuf's async loading, decoded here.
async function decodeHere(path, width, height, cancellable) {
    const stream = await Gio.File.new_for_path(path).read_async(GLib.PRIORITY_DEFAULT, cancellable);
    try {
        const pixbuf = await new Promise((resolve, reject) => {
            const done = (_, res) => {
                try {
                    resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
                } catch (e) {
                    reject(e);
                }
            };
            if (width > 0 && height > 0)
                GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, width, height, true, cancellable, done);
            else
                GdkPixbuf.Pixbuf.new_from_stream_async(stream, cancellable, done);
        });
        return pixbuf.apply_embedded_orientation() ?? pixbuf;
    } finally {
        stream.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
    }
}

/**
 * For the tests: the worker's gjs, or null for none (undefined: as found).
 *
 * @param {string|null|undefined} path
 * @param {object} [options]
 * @param {boolean} [options.warn] - say so once, should the worker fail
 */
export function useGjsForTests(path, {warn = true} = {}) {
    gjs = path;
    warned = !warn;
}
