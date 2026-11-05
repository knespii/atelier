// Decodes a picture in a process of its own (gjs -m; lib/pictureDecode.js
// runs it) and writes it to standard output: a line of JSON – its width,
// height, channels, rowstride and whether it has alpha – then its pixels.
// GdkPixbuf decodes on the thread that feeds its loader, and some formats
// all at once at the end (JPEG XL, SVG…): in the shell, that stopped all of
// it for a tenth of a second or more.
//
// Arguments: PATH WIDTH HEIGHT – at most that large, its aspect kept (0 0:
// as large as it is) – and it comes turned as its camera says.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import System from 'system';

const [path, width = '0', height = '0'] = System.programArgs;
try {
    let pixbuf = Number(width) > 0 && Number(height) > 0
        ? GdkPixbuf.Pixbuf.new_from_file_at_scale(path, Number(width), Number(height), true)
        : GdkPixbuf.Pixbuf.new_from_file(path);
    pixbuf = pixbuf.apply_embedded_orientation() ?? pixbuf;
    const header = JSON.stringify({
        width: pixbuf.get_width(),
        height: pixbuf.get_height(),
        channels: pixbuf.get_n_channels(),
        rowstride: pixbuf.get_rowstride(),
        alpha: pixbuf.get_has_alpha(),
    });
    const out = new Gio.UnixOutputStream({fd: 1, close_fd: false});
    out.write_all(new TextEncoder().encode(`${header}\n`), null);
    out.write_all(pixbuf.read_pixel_bytes().get_data(), null);
    out.flush(null);
} catch (e) {
    printerr(e.message);
    System.exit(1);
}
