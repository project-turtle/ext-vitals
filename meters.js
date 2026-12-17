// System Vitals: what the top bar shows, drawn with Cairo so it stays
// compact and crisp:
//  - MeterBlock: stacked "C P U" letters and a capsule that fills up, then
//    a dot if any;
//  - GaugeBlock: an arc with a needle, "CPU" under its pivot;
//  - ValueBlock: "CPU" over "7% 40°";
//  - RateBlock: "↑66Kb" over "↓754Kb", the numbers lined up;
//  - StackBlock: "PWR" over "12W", "CPU°C" over "40°", "LOAD" over "1.58";
//  - EmptyBlock: a + in a circle, when nothing is chosen.
//
// Every block takes a model callback that returns what to draw now; the
// extension calls update() on each sample. Colors follow the theme's
// foreground (white on the top bar). The shell draws the bar's shadow under
// the whole indicator (it shouldn't draw one itself).

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';

// GNOME palette.
export const Colors = {
    blue: [0.6, 0.76, 0.95], // #99c1f1
    yellow: [0.97, 0.83, 0.18], // #f8d42e
    red: [0.93, 0.27, 0.27], // #ed4545
    green: [0.34, 0.89, 0.54], // #57e389
};

// Where a fill turns yellow and red, as fractions of full.
export const Levels = {
    // CPU and GPU usage.
    usage: {yellow: 0.6, red: 0.85},
    // Memory and swap in use (not counting cache): a desktop with a
    // browser open often sits past half.
    memory: {yellow: 0.75, red: 0.9},
    // Load per core: red once there are as many tasks as cores.
    load: {yellow: 0.7, red: 1},
};

/**
 * @param {number} fraction - 0..1
 * @param {{yellow: number, red: number}} [levels] - where it turns yellow
 *   and red
 * @returns {number[]|null} the color of a high level, null below that
 */
export function alertColor(fraction, levels = Levels.usage) {
    if (fraction >= levels.red)
        return Colors.red;
    if (fraction >= levels.yellow)
        return Colors.yellow;
    return null;
}

/**
 * @param {number} fraction - 0..1
 * @param {{yellow: number, red: number}} [levels]
 * @returns {number[]} the fill color for a level
 */
export function levelColor(fraction, levels) {
    return alertColor(fraction, levels) ?? Colors.blue;
}

function font(actor, factor, bold) {
    const desc = actor.get_theme_node().get_font().copy();
    const size = desc.get_size();
    if (desc.get_size_is_absolute())
        desc.set_absolute_size(size * factor);
    else
        desc.set_size(Math.round(size * factor));
    desc.set_weight(bold ? Pango.Weight.BOLD : Pango.Weight.NORMAL);
    return desc;
}

function roundedRect(cr, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

const clamp = v => Math.min(1, Math.max(0, v ?? 0));

const VitalsBlock = GObject.registerClass(
class VitalsBlock extends St.DrawingArea {
    constructor(model) {
        super({
            style_class: 'vitals-block',
            y_expand: true,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._model = model;
        this._layouts = new Map();
        this._shape = null;
        this.connect('notify::mapped', () => this.update());
    }

    vfunc_style_changed() {
        super.vfunc_style_changed();
        this._layouts.clear();
        this._shape = null;
        this.update();
    }

    // A Pango layout of the given relative size (cached per key).
    _text(key, factor, bold, text) {
        let layout = this._layouts.get(key);
        if (!layout) {
            layout = this.create_pango_layout('');
            layout.set_font_description(font(this, factor, bold));
            this._layouts.set(key, layout);
        }
        layout.set_text(text, -1);
        return layout;
    }

    // [ink, logical] extents of a text, in pixels.
    _extents(key, factor, bold, text) {
        return this._text(key, factor, bold, text).get_pixel_extents();
    }

    // The ink box of a digit: lines are placed by it, so they sit the same
    // whatever the text.
    _digit(factor) {
        return this._extents(`digit${factor}`, factor, true, '8')[0];
    }

    /** New data: repaints (and resizes when the shape changed). */
    update() {
        if (!this.mapped)
            return;
        this._data = this._model();
        const shape = JSON.stringify(this.shapeOf(this._data));
        if (shape !== this._shape) {
            this._shape = shape;
            this.width = Math.ceil(this.measure(this._data));
        }
        this.queue_repaint();
    }

    // What the width depends on.
    shapeOf(_data) {
        return null;
    }

    measure(_data) {
        return 0;
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [w, h] = this.get_surface_size();
        const fg = this.get_theme_node().get_foreground_color();
        const fgRgb = [fg.red / 255, fg.green / 255, fg.blue / 255];
        const data = this._data ?? this._model();
        this.draw(cr, w, h, data, (rgb, alpha = 1) =>
            cr.setSourceRGBA(...(rgb ?? fgRgb), (rgb ? 1 : fg.alpha / 255) * alpha));
        cr.$dispose();
    }

    // eslint-disable-next-line no-unused-vars
    draw(cr, w, h, data, source) {
    }

    // Draws a text with its ink's left edge at x and a digit's top at top.
    _show(cr, layout, x, top, digit) {
        const [ink] = layout.get_pixel_extents();
        cr.moveTo(x - ink.x, top - digit.y);
        PangoCairo.show_layout(cr, layout);
    }
});

// --- Meters: "CPU" + capsules, or a needle gauge ---

const LETTER_SIZE = 0.5;
const LETTER_GAP = 1;
const DOT = 6;
const GAP = 4;
const CAPSULE = {width: 10, line: 1.5, inset: 2.5, maxHeight: 22};
const SLIM = {width: 4, gap: 2};

/**
 * A capsule meter: the label's letters stacked ("C" over "P" over "U"),
 * bars, then the dot. model() returns {label, labelSize (relative, 0.5 by
 * default), bars: [{value, slim, width, color}], gap, dot: rgb|null,
 * colors: boolean, levels: where fills turn yellow and red (usage's by
 * default)}.
 */
export const MeterBlock = GObject.registerClass(
class MeterBlock extends VitalsBlock {
    shapeOf(data) {
        return [data.label, data.labelSize, !!data.dot, data.gap,
            data.bars.map(b => (b.slim ? b.width ?? SLIM.width : 'w'))];
    }

    _letters(label, size = LETTER_SIZE) {
        return [...label].map((ch, i) => ({
            key: `l${i}@${size}`,
            ch,
            ink: this._extents(`l${i}@${size}`, size, true, ch)[0],
        }));
    }

    _lettersWidth(label, size) {
        return Math.max(0, ...this._letters(label, size).map(l => l.ink.width));
    }

    _drawLetters(cr, h, label, size, source) {
        const letters = this._letters(label, size);
        const width = this._lettersWidth(label, size);
        const textH = letters.reduce((sum, l) => sum + l.ink.height, 0) +
            LETTER_GAP * Math.max(0, letters.length - 1);
        let y = (h - textH) / 2;
        source(null);
        for (const l of letters) {
            const layout = this._text(l.key, size ?? LETTER_SIZE, true, l.ch);
            cr.moveTo((width - l.ink.width) / 2 - l.ink.x, y - l.ink.y);
            PangoCairo.show_layout(cr, layout);
            y += l.ink.height + LETTER_GAP;
        }
        return width;
    }

    _bars(data, x) {
        return data.bars.map((bar, i) => {
            const width = bar.width ?? (bar.slim ? SLIM.width : CAPSULE.width);
            const at = x + (i === 0 ? 0 : data.gap ?? SLIM.gap);
            x = at + width;
            return {...bar, x: at, width};
        });
    }

    measure(data) {
        const bars = this._bars(data, this._lettersWidth(data.label, data.labelSize) + 3);
        return (bars.at(-1)?.x + bars.at(-1)?.width || 0) + (data.dot ? GAP + DOT : 0);
    }

    draw(cr, w, h, data, source) {
        const bars = this._bars(data, this._drawLetters(cr, h, data.label, data.labelSize, source) + 3);
        const capH = Math.min(h - 6, CAPSULE.maxHeight);
        const top = Math.round((h - capH) / 2);
        for (const bar of bars) {
            const value = clamp(bar.value);
            const color = data.colors ? bar.color ?? levelColor(value, data.levels) : null;
            if (bar.slim) {
                // A track with a pill filling it from the bottom.
                source(null, 0.3);
                roundedRect(cr, bar.x, top, bar.width, capH, bar.width / 2);
                cr.fill();
                if (value > 0.005) {
                    const fh = bar.width + value * (capH - bar.width);
                    source(color);
                    roundedRect(cr, bar.x, top + capH - fh, bar.width, fh, bar.width / 2);
                    cr.fill();
                }
                continue;
            }
            // An outlined capsule with a pill inside.
            const {line, inset} = CAPSULE;
            source(null);
            cr.setLineWidth(line);
            roundedRect(cr, bar.x + line / 2, top + line / 2, bar.width - line, capH - line,
                (bar.width - line) / 2);
            cr.stroke();
            if (value > 0.005) {
                const iw = bar.width - 2 * inset;
                const ih = capH - 2 * inset;
                const fh = iw + value * (ih - iw);
                source(color);
                roundedRect(cr, bar.x + inset, top + inset + ih - fh, iw, fh, iw / 2);
                cr.fill();
            }
        }
        if (data.dot) {
            const last = bars.at(-1);
            source(data.dot);
            cr.arc((last ? last.x + last.width : 0) + GAP + DOT / 2, h / 2, DOT / 2, 0, 2 * Math.PI);
            cr.fill();
        }
    }
});

const GAUGE = {radius: 11, line: 3, below: 0.3, hub: 2.4, dotHub: 3.2, labelGap: 1.5};

/**
 * A needle gauge: an arc filled up to the value with a needle pointing at
 * it, and the label right under the needle's pivot. A dot (memory
 * pressure) is the pivot. model() returns {label, labelSize (relative,
 * 0.5 by default), value, dot, colors, color: a fixed fill (else by
 * level), levels: where the fill turns yellow and red (usage's by
 * default)}.
 */
export const GaugeBlock = GObject.registerClass(
class GaugeBlock extends VitalsBlock {
    shapeOf(data) {
        return [data.label, data.labelSize];
    }

    measure(data) {
        // (The arc's round ends stick out by half its line each side.)
        const size = data.labelSize ?? LETTER_SIZE;
        const label = this._extents(`c${size}`, size, true, data.label)[0].width;
        return Math.max(2 * GAUGE.radius + 2 * GAUGE.line, label + 2);
    }

    draw(cr, w, h, data, source) {
        const {radius: r, line, below, labelGap} = GAUGE;
        const value = clamp(data.value);
        const size = data.labelSize ?? LETTER_SIZE;
        const label = this._text(`c${size}`, size, true, data.label);
        const [ink] = label.get_pixel_extents();
        const hub = data.dot ? GAUGE.dotHub : GAUGE.hub;
        // From the arc's top to the label's bottom, centered.
        const total = line / 2 + r + GAUGE.dotHub + labelGap + ink.height;
        const cx = w / 2;
        const cy = (h - total) / 2 + line / 2 + r;

        // From a bit below the left, over the top, to a bit below the right.
        const start = Math.PI - below;
        const sweep = Math.PI + 2 * below;
        cr.setLineWidth(line);
        cr.setLineCap(1); // ROUND
        source(null, 0.3);
        cr.arc(cx, cy, r, start, start + sweep);
        cr.stroke();
        const angle = start + sweep * value;
        if (value > 0.005) {
            source(data.colors ? data.color ?? levelColor(value, data.levels) : null);
            cr.arc(cx, cy, r, start, angle);
            cr.stroke();
        }

        // The needle, its pivot (the dot, if any), and the label under it.
        source(null);
        cr.setLineWidth(1.6);
        cr.moveTo(cx, cy);
        cr.lineTo(cx + Math.cos(angle) * (r - 1), cy + Math.sin(angle) * (r - 1));
        cr.stroke();
        source(data.dot);
        cr.arc(cx, cy, hub, 0, 2 * Math.PI);
        cr.fill();
        source(null);
        cr.moveTo(cx - ink.width / 2 - ink.x, cy + GAUGE.dotHub + labelGap - ink.y);
        PangoCairo.show_layout(cr, label);
    }
});

// --- "CPU" over "7% 40°" ---

const CAPTION_SIZE = 0.5;
const VALUE_SIZE = 1.0;
const CAPTION_GAP = 2.5;

/**
 * A caption over a value. model() returns {caption, value, template (the
 * widest value), color: rgb|null, dot: rgb|null, dotFirst, temp,
 * tempTemplate}.
 */
export const ValueBlock = GObject.registerClass(
class ValueBlock extends VitalsBlock {
    shapeOf(data) {
        return [data.caption, data.template, !!data.dot, data.temp?.length, data.tempTemplate];
    }

    _parts(data) {
        const valueW = Math.max(...[data.template, data.value].map(t =>
            this._extents('v', VALUE_SIZE, true, t)[0].width));
        const tempW = data.temp ? Math.max(...[data.temp, data.tempTemplate ?? '188°'].map(t =>
            this._extents('t', VALUE_SIZE, true, t)[0].width)) : 0;
        const space = this._digit(VALUE_SIZE).width * 0.6;
        // The caption is centered over the value (and temperature); the dot
        // hangs to the left of the number.
        const mainW = valueW + (data.temp ? space + tempW : 0);
        const captionW = this._extents('c', CAPTION_SIZE, true, data.caption)[0].width;
        const dotW = data.dot ? DOT + space : 0;
        const width = dotW + Math.max(mainW, captionW) + 1;
        return {valueW, space, mainW, dotW, width};
    }

    measure(data) {
        return this._parts(data).width;
    }

    draw(cr, w, h, data, source) {
        const {valueW, space, mainW, dotW} = this._parts(data);
        const captionDigit = this._digit(CAPTION_SIZE);
        const digit = this._digit(VALUE_SIZE);
        const top = (h - (captionDigit.height + CAPTION_GAP + digit.height)) / 2;
        const center = dotW + (w - dotW) / 2;
        const caption = this._text('c', CAPTION_SIZE, true, data.caption);
        source(null, 0.85);
        this._show(cr, caption, center - caption.get_pixel_extents()[0].width / 2, top, captionDigit);

        const lineTop = top + captionDigit.height + CAPTION_GAP;
        const x = center - mainW / 2;
        // The value ends at its slot's right edge (steady while it changes).
        const value = this._text('v', VALUE_SIZE, true, data.value);
        const valueX = x + valueW - value.get_pixel_extents()[0].width;
        if (data.dot) {
            source(data.dot);
            cr.arc(valueX - space - DOT / 2, lineTop + digit.height / 2, DOT / 2, 0, 2 * Math.PI);
            cr.fill();
        }
        source(data.color);
        this._show(cr, value, valueX, lineTop, digit);
        if (data.temp) {
            source(null);
            this._show(cr, this._text('t', VALUE_SIZE, true, data.temp),
                x + valueW + space, lineTop, digit);
        }
    }
});

// --- Two lines of rates: "↑66Kb" over "↓754Kb" ---

const RATE_SIZE = 0.78;
const LINE_GAP = 3;

/**
 * model() returns {lines: [{prefix, text}, …], template: the widest text,
 * prefixGap}. The texts line up after the widest prefix.
 */
export const RateBlock = GObject.registerClass(
class RateBlock extends VitalsBlock {
    shapeOf(data) {
        return [data.template, data.lines.map(l => l.prefix)];
    }

    _prefixWidth(data) {
        return Math.max(...data.lines.map((l, i) =>
            this._extents(`p${i}`, RATE_SIZE, true, l.prefix)[0].width)) + (data.prefixGap ?? 1);
    }

    measure(data) {
        const text = Math.max(...[data.template, ...data.lines.map(l => l.text)].map(t =>
            this._extents('m', RATE_SIZE, true, t)[0].width));
        return this._prefixWidth(data) + text + 1;
    }

    draw(cr, w, h, data, source) {
        const digit = this._digit(RATE_SIZE);
        const total = digit.height * data.lines.length + LINE_GAP * (data.lines.length - 1);
        const top = (h - total) / 2;
        const textX = this._prefixWidth(data);
        source(null);
        data.lines.forEach(({prefix, text}, i) => {
            const y = top + i * (digit.height + LINE_GAP);
            const p = this._text(`p${i}`, RATE_SIZE, true, prefix);
            // Prefixes centered in their column.
            const pw = p.get_pixel_extents()[0].width;
            this._show(cr, p, (textX - (data.prefixGap ?? 1) - pw) / 2, y, digit);
            this._show(cr, this._text(`r${i}`, RATE_SIZE, true, text), textX, y, digit);
        });
    }
});

// --- "PWR" over "12W" ---

/**
 * model() returns {caption, value, template: the widest value, color: of
 * the value (null: the foreground)}.
 */
export const StackBlock = GObject.registerClass(
class StackBlock extends VitalsBlock {
    shapeOf(data) {
        return [data.caption, data.template];
    }

    measure(data) {
        const caption = this._extents('c', CAPTION_SIZE, true, data.caption)[0].width;
        const value = Math.max(...[data.template, data.value].map(t =>
            this._extents('v', VALUE_SIZE, true, t)[0].width));
        return Math.max(caption, value) + 1;
    }

    draw(cr, w, h, data, source) {
        const captionDigit = this._digit(CAPTION_SIZE);
        const digit = this._digit(VALUE_SIZE);
        const top = (h - (captionDigit.height + CAPTION_GAP + digit.height)) / 2;
        const caption = this._text('c', CAPTION_SIZE, true, data.caption);
        const value = this._text('v', VALUE_SIZE, true, data.value);
        source(null, 0.85);
        this._show(cr, caption, (w - caption.get_pixel_extents()[0].width) / 2, top, captionDigit);
        source(data.color ?? null);
        this._show(cr, value, (w - value.get_pixel_extents()[0].width) / 2,
            top + captionDigit.height + CAPTION_GAP, digit);
    }
});

// --- Nothing chosen: a + in a circle (the extension's icon) ---

export const EmptyBlock = GObject.registerClass(
class EmptyBlock extends VitalsBlock {
    constructor() {
        super(() => ({}));
    }

    shapeOf() {
        return 'empty';
    }

    measure() {
        return 18;
    }

    draw(cr, w, h, _data, source) {
        const r = 7.5;
        const cx = w / 2, cy = h / 2;
        source(null);
        cr.setLineWidth(1.5);
        cr.arc(cx, cy, r, 0, 2 * Math.PI);
        cr.stroke();
        cr.setLineWidth(2);
        cr.setLineCap(1); // ROUND
        cr.moveTo(cx - 3.5, cy);
        cr.lineTo(cx + 3.5, cy);
        cr.moveTo(cx, cy - 3.5);
        cr.lineTo(cx, cy + 3.5);
        cr.stroke();
    }
});

/**
 * A row of mini bars (per-core usage in the menu).
 */
export const CoreGraph = GObject.registerClass(
class CoreGraph extends St.DrawingArea {
    constructor(getValues, getColors) {
        super({style_class: 'vitals-core-graph', x_expand: true, height: 32});
        this._getValues = getValues;
        this._getColors = getColors;
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [w, h] = this.get_surface_size();
        const fg = this.get_theme_node().get_foreground_color();
        const fgRgb = [fg.red / 255, fg.green / 255, fg.blue / 255];
        const values = this._getValues();
        const colors = this._getColors();
        const n = Math.max(1, values.length);
        const gap = n > 24 ? 1 : 2;
        const bw = Math.max(2, (w - gap * (n - 1)) / n);
        values.forEach((v, i) => {
            const x = i * (bw + gap);
            cr.setSourceRGBA(...fgRgb, 0.15);
            roundedRect(cr, x, 0, bw, h, Math.min(3, bw / 2));
            cr.fill();
            const fh = clamp(v) * h;
            if (fh > 0.5) {
                cr.setSourceRGBA(...(colors ? levelColor(v) : fgRgb), 1);
                roundedRect(cr, x, h - fh, bw, fh, Math.min(3, bw / 2));
                cr.fill();
            }
        });
        cr.$dispose();
    }
});
