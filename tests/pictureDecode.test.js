import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';

import {decodeAtScale, useGjsForTests} from '../lib/pictureDecode.js';
import {assert, assertEqual, freshDir} from './util.js';

function picture(width, height, alpha, colorAt) {
    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, alpha, 8, width, height);
    const channels = pixbuf.get_n_channels();
    const rowstride = pixbuf.get_rowstride();
    const pixels = new Uint8Array(rowstride * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++)
            pixels.set(colorAt(x, y).slice(0, channels), y * rowstride + x * channels);
    }
    return GdkPixbuf.Pixbuf.new_from_bytes(new GLib.Bytes(pixels), GdkPixbuf.Colorspace.RGB, alpha, 8,
        width, height, rowstride);
}

function save(pixbuf, name, type = 'png') {
    const path = GLib.build_filenamev([freshDir('decode'), name]);
    pixbuf.savev(path, type, [], []);
    return path;
}

function bytesOf(pixbuf) {
    return [...pixbuf.read_pixel_bytes().get_data()];
}

// (Decoded the old way, here: no gjs to run the worker.)
async function decodedHere(...args) {
    useGjsForTests(null);
    try {
        return await decodeAtScale(...args);
    } finally {
        useGjsForTests(undefined);
    }
}

export async function testDecodedElsewhereAsHere() {
    const path = save(picture(300, 200, false, (x, y) => [x % 256, y, (x + y) % 256]), 'gradient.png');
    const elsewhere = await decodeAtScale(path, 120, 120);
    const here = await decodedHere(path, 120, 120);
    assertEqual([elsewhere.get_width(), elsewhere.get_height()], [120, 80], 'at most so large, its aspect kept');
    assertEqual([elsewhere.get_n_channels(), elsewhere.get_has_alpha()], [3, false]);
    assert(JSON.stringify(bytesOf(elsewhere)) === JSON.stringify(bytesOf(here)), 'the same pixels as decoded here');

    const whole = await decodeAtScale(path, 0, 0);
    assertEqual([whole.get_width(), whole.get_height()], [300, 200], 'as large as it is');
}

export async function testAlphaKept() {
    const path = save(picture(40, 30, true, x => [200, 40, 10, x < 20 ? 255 : 0]), 'half.png');
    const pixbuf = await decodeAtScale(path, 0, 0);
    assertEqual([pixbuf.get_has_alpha(), pixbuf.get_n_channels()], [true, 4]);
    const pixels = pixbuf.read_pixel_bytes().get_data();
    const rowstride = pixbuf.get_rowstride();
    assertEqual([pixels[3], pixels[rowstride - 1]], [255, 0], 'see-through where it was');
}

// A JPEG that says its camera was turned (EXIF orientation 6: to be shown
// turned a quarter clockwise).
function turnedJpeg() {
    const source = picture(40, 20, false, x => (x < 20 ? [230, 20, 20] : [20, 20, 230]));
    const [, jpeg] = source.save_to_bufferv('jpeg', ['quality'], ['95']);
    const exif = [
        0xff, 0xe1, 0x00, 0x22, // APP1, 34 bytes long
        0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
        0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, // little-endian TIFF, IFD at 8
        0x01, 0x00, // one entry
        0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, // orientation, SHORT, 6
        0x00, 0x00, 0x00, 0x00, // no next IFD
    ];
    const bytes = new Uint8Array(jpeg.length + exif.length);
    bytes.set(jpeg.subarray(0, 2));
    bytes.set(exif, 2);
    bytes.set(jpeg.subarray(2), 2 + exif.length);
    const path = GLib.build_filenamev([freshDir('decode'), 'turned.jpg']);
    GLib.file_set_contents(path, bytes);
    return path;
}

export async function testTurnedAsItsCameraSays() {
    const path = turnedJpeg();
    for (const [how, decode] of [['elsewhere', decodeAtScale], ['here', decodedHere]]) {
        const pixbuf = await decode(path, 0, 0);
        assertEqual([pixbuf.get_width(), pixbuf.get_height()], [20, 40], `turned (${how})`);
        const pixels = pixbuf.read_pixel_bytes().get_data();
        const at = (x, y) => [...pixels.subarray(y * pixbuf.get_rowstride() + x * 3, y * pixbuf.get_rowstride() + x * 3 + 3)];
        const [top, bottom] = [at(10, 5), at(10, 34)];
        assert(top[0] > top[2] && bottom[2] > bottom[0], `red on top, blue below (${how}: ${top} / ${bottom})`);
    }
}

export async function testWorkerFailingTheOldWay() {
    const path = save(picture(64, 48, false, () => [200, 10, 30]), 'red.png');
    useGjsForTests(GLib.find_program_in_path('false'), {warn: false});
    try {
        const pixbuf = await decodeAtScale(path, 32, 32);
        assertEqual([pixbuf.get_width(), pixbuf.get_height()], [32, 24], 'decoded here after all');
    } finally {
        useGjsForTests(undefined);
    }
}

export async function testWithoutGjsTheOldWay() {
    const path = save(picture(64, 64, false, () => [10, 200, 30]), 'green.png');
    const pixbuf = await decodedHere(path, 32, 32);
    assertEqual([pixbuf.get_width(), pixbuf.get_height()], [32, 32]);
}

export async function testBrokenPictureFails() {
    const path = GLib.build_filenamev([freshDir('decode'), 'broken.png']);
    GLib.file_set_contents(path, 'not a picture at all');
    let failed = false;
    try {
        await decodeAtScale(path, 32, 32);
    } catch {
        failed = true;
    }
    assert(failed, 'a picture that can\'t be read fails, as it did');
}

export async function testManyAtOnce() {
    const path = save(picture(200, 100, false, (x, y) => [x, y, 128]), 'many.png');
    const pixbufs = await Promise.all(Array.from({length: 5}, () => decodeAtScale(path, 50, 50)));
    assertEqual(pixbufs.map(p => p.get_width()), [50, 50, 50, 50, 50], 'all of them, a few at a time');
}
