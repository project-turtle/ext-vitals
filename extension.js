// System Vitals: a Turtle Extension showing CPU, GPU, memory, network,
// power, temperature and disk activity in the top bar, with every sensor
// in its menu (like the Vitals GNOME extension).
//
// The top bar part is one custom indicator (createIndicatorActor) made of
// the shell's shared meters (ctx.meters, extension API 1.1); the numbers
// come from /proc and /sys
// (sensors.js), read asynchronously every couple of seconds. What only the
// menu shows is read while the menu is open.
//
// Try it: turtle-ext link . in this folder.

import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Format from './format.js';
import {Sensors} from './sensors.js';

// What the top bar can show, in order, and the styles each comes in (the
// first one by default unless said otherwise; all but Power and Network
// are off until chosen with "off").
const METRICS = [
    {key: 'cpu', name: 'CPU', styles: ['bar', 'cores', 'value', 'gauge']},
    {key: 'cpuFreq', name: 'CPU Frequency', styles: ['bar', 'value', 'gauge'], style: 'value', off: true},
    {key: 'cpuTemp', name: 'CPU Temperature', styles: ['bar', 'value', 'gauge'], style: 'value'},
    {key: 'load', name: 'System Load', styles: ['bar', 'value', 'gauge'], style: 'value', off: true},
    {key: 'gpu', name: 'GPU', styles: ['bar', 'value', 'gauge']},
    {key: 'gpuFreq', name: 'GPU Frequency', styles: ['bar', 'value', 'gauge'], style: 'value', off: true},
    {key: 'gpuTemp', name: 'GPU Temperature', styles: ['bar', 'value', 'gauge'], style: 'value'},
    {key: 'memory', name: 'Memory', styles: ['bar', 'value', 'gauge']},
    {key: 'power', name: 'Power', styles: ['on']},
    {key: 'network', name: 'Network', styles: ['bar', 'value', 'gauge'], style: 'value'},
    {key: 'disk', name: 'Disk Activity', styles: ['bar', 'value', 'gauge'], style: 'value', off: true},
];
const METRIC = Object.fromEntries(METRICS.map(m => [m.key, m]));

// Readings that sit together in the top bar (usage, clock speed,
// temperature): only the first one shown says "CPU" or "GPU".
const GROUP_OF = {cpuFreq: 'cpu', cpuTemp: 'cpu', gpuFreq: 'gpu', gpuTemp: 'gpu'};

const CHOICE_LABELS = {
    off: 'Off',
    on: 'On',
    bar: 'Bar',
    cores: 'Cores',
    value: 'Value',
    gauge: 'Gauge',
};

const DEFAULTS = {
    show: Object.fromEntries(METRICS.map(m => [m.key, !m.off])),
    style: Object.fromEntries(METRICS.map(m => [m.key, m.style ?? m.styles[0]])),
    colors: true,
    // Usage as a value with one decimal ("7.0%").
    precise: false,
    swapBar: true,
    pressureDot: true,
    netUnits: 'bits', // 'bytes'
    tempUnit: 'c', // 'f'
    interval: 2,
};

const INTERVALS = [1, 2, 5];

// Temperatures fill a bar or gauge from 30 °C (empty) to 100 °C (full),
// turning yellow at 65 °C and red at 85 °C.
const TEMP_EMPTY = 30;
const TEMP_FULL = 100;
const tempFraction = celsius => Math.max(0, (celsius - TEMP_EMPTY) / (TEMP_FULL - TEMP_EMPTY));
const TEMP_LEVELS = {warning: tempFraction(65), critical: tempFraction(85)};

// Rates fill a bar or gauge up to the link's speed (the fastest disk's
// interface), else these, in bytes/s: 1 Gbit/s, 600 MB/s (SATA).
const NET_FULL = 125e6;
const RATE_LABEL_SIZE = 0.78;
const DISK_FULL = 600e6;

/**
 * Where a rate sits on a speed test's dial: in a straight line up to `low`,
 * then the same distance for each tenfold, up to `full`.
 *
 * @param {number} rate
 * @param {number} low - 1 Mbit/s, 1 MB/s
 * @param {number} full
 * @returns {number} 0..1
 */
function rateFraction(rate, low, full) {
    if (!(rate > 0))
        return 0;
    const decades = Math.max(1, Math.log10(full / low));
    const at = rate <= low ? 0.5 * rate / low : 0.5 + Math.log10(rate / low);
    return Math.min(1, at / (decades + 0.5));
}

/**
 * The saved settings, with what's missing from the defaults. Up to 1.2,
 * one style was shared by CPU, GPU and memory ('precise' was a style) and
 * "Per Core" was a CPU setting.
 *
 * @param {object} saved
 * @returns {object}
 */
function loadSettings(saved) {
    const settings = {
        ...DEFAULTS,
        ...saved,
        show: {...DEFAULTS.show, ...saved.show},
        style: {...DEFAULTS.style},
    };
    if (typeof saved.style === 'object')
        Object.assign(settings.style, saved.style);
    else if (typeof saved.style === 'string') {
        for (const key of ['cpu', 'gpu', 'memory'])
            settings.style[key] = saved.style === 'precise' ? 'value' : saved.style;
        settings.precise = saved.style === 'precise';
        if (saved.cpuMode === 'cores' && saved.style !== 'value' && saved.style !== 'precise')
            settings.style.cpu = 'cores';
    }
    delete settings.cpuMode;
    // A style this version doesn't have: the default.
    for (const m of METRICS) {
        if (!m.styles.includes(settings.style[m.key]))
            settings.style[m.key] = DEFAULTS.style[m.key];
    }
    return settings;
}

// Memory pressure (PSI, % of the last 10 s some/all tasks waited for
// memory) → the dot's color.
function pressureColor(pressure) {
    if (!pressure)
        return null;
    if (pressure.some < 5)
        return 'green';
    if (pressure.some < 20 && pressure.full < 5)
        return 'yellow';
    return 'red';
}

function pressureText(pressure) {
    if (!pressure)
        return '—';
    const state = pressure.some < 5 ? 'Low' : pressure.some < 20 && pressure.full < 5 ? 'Moderate' : 'High';
    return `${state} (${pressure.some.toFixed(1)}% / ${pressure.full.toFixed(1)}%)`;
}

// hwmon chip names people know.
const CHIP_NAMES = {
    coretemp: 'CPU', k10temp: 'CPU', zenpower: 'CPU', cpu_thermal: 'CPU',
    amdgpu: 'GPU', radeon: 'GPU', nouveau: 'GPU', i915: 'GPU', xe: 'GPU',
    nvme: 'NVMe', drivetemp: 'Disk', acpitz: 'ACPI', iwlwifi_1: 'Wi-Fi',
    thinkpad: 'ThinkPad', dell_smm: 'Dell', asus: 'ASUS', BAT0: 'Battery',
};

export default class VitalsExtension {
    enable(ctx) {
        this._ctx = ctx;
        ctx.loadStylesheet('stylesheet.css');
        this._settings = loadSettings(ctx.store.get('settings', {}));
        this._sensors = new Sensors();
        this._snapshot = null;
        this._bars = new Set();
        this._rows = new Map();
        this._settingItems = new Map();

        this._control = ctx.registerControl({
            id: 'vitals',
            name: 'System Vitals',
            icon: 'icons/vitals-symbolic.svg',
            hasMenu: true,
            placement: 'panel',
            createIndicatorActor: () => this._createBar(),
            buildMenu: menu => this._buildMenu(menu),
            getContextSettings: () => this._contextSettings(),
        });

        this._startTimer();
        // Rates need two samples: a second one right away.
        this._refresh();
        ctx.addTimeout(400, () => this._refresh());
    }

    disable() {
        // The control, the timers and the stylesheet go by themselves.
        this._bars.clear();
        this._rows.clear();
        this._settingItems.clear();
        this._summary = null;
        this._ctx = null;
        this._control = null;
        this._sensors = null;
    }

    // --- Sampling ---

    _startTimer() {
        if (this._timer)
            this._ctx.removeTimeout(this._timer);
        this._timer = this._ctx.addInterval(this._settings.interval * 1000, () => {
            this._refresh();
        });
    }

    async _refresh() {
        const sensors = this._sensors;
        if (!sensors)
            return;
        const detail = !!this._summary?.mapped || !this._snapshot?.sensors;
        const {show, style} = this._settings;
        const cpuFreq = show.cpuFreq && this._available('cpuFreq');
        // The link's speed is how full network bars and gauges are.
        const linkSpeed = show.network && style.network !== 'value';
        const snapshot = await sensors.sample({detail, cpuFreq, linkSpeed});
        if (!snapshot || sensors !== this._sensors)
            return;
        // Keep the menu-only values between detailed samples.
        this._snapshot = {...this._snapshot, ...snapshot};
        this._sync();
    }

    _sync() {
        const s = this._snapshot;
        if (!s || !this._control)
            return;
        // A swap gauge comes and goes with swap.
        if (this._hasSwap() !== this._barSwap) {
            for (const bar of this._bars)
                this._fillBar(bar);
        }
        for (const bar of this._bars)
            this._blocks(bar).forEach(block => block.update());
        const mem = s.mem.total ? s.mem.used / s.mem.total : 0;
        this._control.subtitle = `CPU ${Format.percent(s.cpu.total)} · RAM ${Format.percent(mem)}`;
        if (this._summary?.mapped)
            this._syncMenu();
    }

    // --- The top bar ---

    _available(key) {
        const sensors = this._sensors;
        switch (key) {
        case 'gpu':
            return sensors.hasGpu;
        case 'cpuTemp':
            return sensors.hasTemperature;
        case 'cpuFreq':
            return sensors.hasCpuFreq;
        case 'gpuFreq':
            return sensors.hasGpuFreq;
        case 'gpuTemp':
            return sensors.hasGpu &&
                (!!sensors.gpus[0].temp || sensors.gpus[0].source === 'nvidia-smi');
        case 'power':
            return sensors.hasPower;
        default:
            return true;
        }
    }

    _createBar() {
        const bar = this._ctx.meters.createRow();
        this._fillBar(bar);
        this._bars.add(bar);
        bar.connect('destroy', () => this._bars.delete(bar));
        return bar;
    }

    _fillBar(bar) {
        bar.destroy_all_children();
        const {show, style, swapBar} = this._settings;
        const shown = this._metrics().map(m => m.key).filter(key => show[key]);
        const groupOf = key => GROUP_OF[key] ?? key;
        // As a gauge, RAM has a swap gauge of its own close after it.
        this._barSwap = this._hasSwap();
        for (const key of shown) {
            // A group's readings sit close together: usage, clock speed,
            // temperature (whichever are shown); the first says "CPU".
            const members = shown.filter(k => groupOf(k) === groupOf(key));
            if (members[0] !== key)
                continue;
            // A temperature as a value right after a usage as a value
            // joins it ("CPU" over "7% 40°").
            const joined = members.length === 2 && members[1] === `${key}Temp` &&
                style[key] === 'value' && style[members[1]] === 'value';
            const block = this._makeBlock(key, {withTemp: joined});
            const partners = (joined ? [] : members.slice(1))
                .map(k => this._makeBlock(k, {prefix: false}));
            if (key === 'memory' && style.memory === 'gauge' && swapBar && this._barSwap)
                partners.push(this._swapBlock());
            bar.add_child(partners.length ? this._pair(block, ...partners) : block);
        }
        // Nothing chosen: a sign, so the control can still be found.
        if (bar.get_n_children() === 0)
            bar.add_child(this._meter('empty', () => ({})));
    }

    // A shared meter (ctx.meters) in a style, its data from model().
    _meter(style, model) {
        return this._ctx.meters.create({style, model});
    }

    // Two blocks that belong together, closer than the rest.
    _pair(...blocks) {
        return this._ctx.meters.createRow(blocks, {tight: true});
    }

    // Every block of a bar (some sit in pairs).
    _blocks(bar) {
        return bar.get_children().flatMap(child =>
            child.has_style_class_name('turtle-meter-group') ? child.get_children() : [child]);
    }

    _hasSwap() {
        return this._snapshot?.mem.swapTotal > 0;
    }

    /**
     * A usage meter (CPU, GPU, memory) in its style.
     *
     * @param {string} key - its metric ('cpu')
     * @param {object} params
     * @param {string} params.label - 'CPU'
     * @param {Function} params.fraction - () → 0..1
     * @param {Function} [params.bars] - () → {bars, gap} of the bar
     *   styles, one bar of fraction() by default
     * @param {Function} [params.temp] - () → °C or null, shown after the
     *   value (value style only)
     * @param {Function} [params.dot] - () → a color or null
     * @param {object} [params.levels] - where it turns yellow and red
     * @returns {Clutter.Actor}
     */
    _usageBlock(key, {label, fraction, bars, temp, dot, levels = 'usage'}) {
        const settings = this._settings;
        const common = () => ({
            label,
            dot: dot?.() ?? null,
            colors: settings.colors,
            levels,
        });
        switch (settings.style[key]) {
        case 'value': {
            const text = p => `${p.toFixed(settings.precise ? 1 : 0)}%`;
            // White until it's high: then yellow or red.
            const usage = () => ({
                text: text(fraction() * 100),
                template: text(100).replace(/\d/g, '8'),
                color: settings.colors ? this._ctx.meters.alertColor(fraction(), levels) : null,
            });
            return this._meter('value', () => ({
                ...common(),
                text: temp
                    ? [usage(), {text: this._tempText(temp()), template: this._tempTemplate()}]
                    : [usage()],
            }));
        }
        case 'gauge':
            return this._meter('gauge', () => ({...common(), value: fraction()}));
        default:
            return this._meter('bar', () => ({
                ...common(),
                ...(bars?.() ?? {bars: [{value: fraction()}]}),
            }));
        }
    }

    /**
     * A reading (temperature, clock speed, load) in its style: "CPU°C"
     * over "40°", a bar or a gauge.
     *
     * @param {string} key - its metric ('cpuTemp')
     * @param {object} params
     * @param {Function} params.letters - () → the bar's label ('°C')
     * @param {Function} params.caption - () → the value's and gauge's
     *   label ('CPU°C')
     * @param {Function} params.text - () → the value ('40°')
     * @param {Function} params.template - () → the widest value
     * @param {Function} params.fraction - () → 0..1, how full
     * @param {object} [params.levels] - where fills turn yellow and red;
     *   none stays blue (clock speeds: fast isn't bad)
     * @param {boolean} [params.colorText] - so does the value
     * @returns {Clutter.Actor}
     */
    _readingBlock(key, {letters, caption, text, template, fraction, levels = null, colorText = false}) {
        const settings = this._settings;
        const fill = levels ? null : 'blue';
        switch (settings.style[key]) {
        case 'bar':
            return this._meter('bar', () => ({
                label: letters(),
                bars: [{value: fraction(), color: fill}],
                dot: null,
                colors: settings.colors,
                levels,
            }));
        case 'gauge':
            return this._meter('gauge', () => ({
                label: caption(),
                value: fraction(),
                color: fill,
                dot: null,
                colors: settings.colors,
                levels,
            }));
        default:
            return this._meter('value', () => ({
                label: caption(),
                text: text(),
                template: template(),
                align: 'center',
                textColor: settings.colors && colorText ? this._ctx.meters.alertColor(fraction(), levels) : null,
            }));
        }
    }

    _tempText(celsius) {
        return Format.temp(celsius, this._settings.tempUnit, {short: true});
    }

    _tempTemplate() {
        return this._settings.tempUnit === 'f' ? '188°' : '88°';
    }

    // "CPU GHz" ("GHz" after its usage) over "3.7", or how close to the
    // fastest it goes.
    _freqBlock(key, label, mhz, maxMhz) {
        return this._readingBlock(key, {
            letters: () => 'GHZ',
            caption: () => (label ? `${label} GHz` : 'GHz'),
            text: () => Format.ghzShort(mhz()),
            template: () => '8.8',
            fraction: () => (maxMhz() ? (mhz() ?? 0) / maxMhz() : 0),
        });
    }

    // "CPU°C" ("°C" after its usage or clock speed) over "40°", or how
    // far it is from 30 °C to 100 °C.
    _tempBlock(key, label, celsius) {
        const unit = () => (this._settings.tempUnit === 'f' ? 'F' : 'C');
        return this._readingBlock(key, {
            letters: () => `°${unit()}`,
            caption: () => `${label ?? ''}°${unit()}`,
            text: () => this._tempText(celsius()),
            template: () => this._tempTemplate(),
            fraction: () => tempFraction(celsius() ?? TEMP_EMPTY),
            levels: TEMP_LEVELS,
        });
    }

    /**
     * @param {string} key - a metric
     * @param {object} [params]
     * @param {boolean} [params.withTemp] - its temperature joins it
     * @param {boolean} [params.prefix] - says "CPU" or "GPU" (false after
     *   another reading of its group)
     * @returns {Clutter.Actor}
     */
    _makeBlock(key, {withTemp = false, prefix = true} = {}) {
        const device = prefix ? GROUP_OF[key]?.toUpperCase() ?? null : null;
        const snap = () => this._snapshot;
        const cpuTemp = () => snap()?.cpu.temp ?? null;
        const gpuTemp = () => snap()?.gpu?.temp ?? null;
        const settings = this._settings;
        const units = () => settings.netUnits;
        switch (key) {
        case 'cpu': {
            const total = () => snap()?.cpu.total ?? 0;
            return this._usageBlock('cpu', {
                label: 'CPU',
                fraction: total,
                bars: () => {
                    const cores = snap()?.cpu.cores ?? [];
                    if (settings.style.cpu !== 'cores' || cores.length < 2)
                        return {bars: [{value: total()}]};
                    const many = cores.length > 8;
                    return {
                        gap: many ? 1.5 : 2,
                        bars: cores.map(value => ({value, slim: true, width: many ? 3 : 4})),
                    };
                },
                temp: withTemp ? cpuTemp : null,
            });
        }
        case 'gpu':
            return this._usageBlock('gpu', {
                label: 'GPU',
                fraction: () => snap()?.gpu?.busy ?? 0,
                temp: withTemp ? gpuTemp : null,
            });
        case 'cpuTemp':
            return this._tempBlock(key, device, cpuTemp);
        case 'gpuTemp':
            return this._tempBlock(key, device, gpuTemp);
        case 'cpuFreq':
            return this._freqBlock(key, device, () => snap()?.cpuFreq?.avg ?? null,
                () => this._sensors.cpuMaxMhz);
        case 'gpuFreq':
            return this._freqBlock(key, device, () => snap()?.gpu?.mhz ?? null,
                () => snap()?.gpu?.maxMhz ?? null);
        case 'load': {
            // The 1-minute load average; full when every core is busy.
            const load = () => snap()?.load?.[0] ?? null;
            return this._readingBlock(key, {
                letters: () => 'LOAD',
                caption: () => 'LOAD',
                text: () => Format.load(load()),
                template: () => Format.load(load()).replace(/\d/g, '8'),
                fraction: () => (load() ?? 0) / Math.max(1, this._sensors.cpuCount),
                levels: 'load',
                colorText: true,
            });
        }
        case 'memory': {
            const mem = () => snap()?.mem;
            const used = () => (mem()?.total ? mem().used / mem().total : 0);
            return this._usageBlock('memory', {
                label: 'RAM',
                fraction: used,
                bars: () => {
                    const bars = [{value: used()}];
                    if (settings.swapBar && mem()?.swapTotal > 0)
                        bars.push({value: mem().swapUsed / mem().swapTotal, slim: true});
                    return {bars};
                },
                dot: () => (settings.pressureDot && this._sensors.hasPressure
                    ? pressureColor(mem()?.pressure) ?? 'green' : null),
                levels: 'memory',
            });
        }
        case 'network': {
            const net = () => snap()?.net;
            const full = () => (snap()?.linkMbps ? snap().linkMbps * 125e3 : NET_FULL);
            return this._ratesBlock(key, [
                {prefix: '↑', rate: () => net()?.up ?? 0},
                {prefix: '↓', rate: () => net()?.down ?? 0},
            ], {units, low: 125e3, full, prefixGap: 1});
        }
        case 'disk': {
            const disk = () => snap()?.disk;
            return this._ratesBlock(key, [
                {prefix: 'R', rate: () => disk()?.read ?? 0},
                {prefix: 'W', rate: () => disk()?.write ?? 0},
            ], {units: () => 'bytes', low: 1e6, full: () => this._sensors.diskMaxRate ?? DISK_FULL, prefixGap: 3});
        }
        case 'power':
            return this._meter('value', () => this._powerModel());
        }
        return this._meter('empty', () => ({}));
    }

    /**
     * Two rates (up and down, read and write) in their style: "↑66Kb"
     * over "↓754Kb", or a bar or gauge each, filled like a speed test's
     * dial (rateFraction()).
     *
     * @param {string} key - its metric ('network')
     * @param {{prefix: string, rate: Function}[]} lines - rate: () → bytes/s
     * @param {object} params
     * @param {Function} params.units - () → 'bits' or 'bytes'
     * @param {number} params.low - where the dial turns tenfold, bytes/s
     * @param {Function} params.full - () → a full dial, bytes/s
     * @param {number} params.prefixGap
     * @returns {Clutter.Actor}
     */
    _ratesBlock(key, lines, {units, low, full, prefixGap}) {
        const settings = this._settings;
        const style = settings.style[key];
        if (style === 'bar' || style === 'gauge') {
            // Fast isn't bad: blue, not yellow or red.
            const model = line => ({
                label: line.prefix,
                // As big as the lines style's prefixes.
                labelSize: RATE_LABEL_SIZE,
                dot: null,
                colors: settings.colors,
                ...(style === 'bar'
                    ? {bars: [{value: rateFraction(line.rate(), low, full()), color: 'blue'}]}
                    : {value: rateFraction(line.rate(), low, full()), color: 'blue'}),
            });
            return this._pair(...lines.map(line => this._meter(style, () => model(line))));
        }
        return this._meter('lines', () => ({
            lines: lines.map(line => ({prefix: line.prefix, text: Format.rateShort(line.rate(), units())})),
            template: units() === 'bits' ? '888Mb' : '888MB',
            prefixGap,
        }));
    }

    // The swap gauge (gauge style; the bars style has a slim bar instead).
    _swapBlock() {
        return this._meter('gauge', () => {
            const mem = this._snapshot?.mem;
            return {
                label: 'SWAP',
                value: mem?.swapTotal ? mem.swapUsed / mem.swapTotal : 0,
                dot: null,
                colors: this._settings.colors,
                levels: 'memory',
            };
        });
    }

    // The power drawn: the battery's rate when it has one, else the CPU
    // package (RAPL) plus the GPU.
    _powerModel() {
        const power = this._snapshot?.power;
        const battery = power?.battery;
        const model = (value, caption = 'PWR') => ({
            label: caption,
            text: value === null ? '—' : Format.wattsShort(value),
            template: '88.8W',
            align: 'center',
        });
        if (battery && battery.watts > 0.05)
            return model(battery.watts, battery.charging ? 'CHG' : 'PWR');
        const parts = [power?.cpuWatts, power?.gpuWatts].filter(w => w !== null && w !== undefined);
        if (parts.length)
            return model(parts.reduce((a, b) => a + b, 0));
        return model(battery ? 0 : null);
    }

    // --- Settings ---

    /**
     * Shows a metric in a style, or hides it ('off'; its style stays).
     *
     * @param {string} key - 'cpu'
     * @param {string} choice - 'off' or one of its styles
     */
    _setMetric(key, choice) {
        const settings = this._settings;
        settings.show = {...settings.show, [key]: choice !== 'off'};
        if (choice !== 'off')
            settings.style = {...settings.style, [key]: choice};
        this._changed(`metric.${key}`);
    }

    _setOption(key, value) {
        this._settings[key] = value;
        this._changed(key);
    }

    // What the menu shows for a setting: 'off' or a style for a metric.
    _choice(key) {
        if (!key.startsWith('metric.'))
            return this._settings[key];
        const metric = key.slice(7);
        return this._settings.show[metric] ? this._settings.style[metric] : 'off';
    }

    _changed(key) {
        this._ctx.store.set('settings', this._settings);
        if (key === 'interval')
            this._startTimer();
        for (const bar of this._bars)
            this._fillBar(bar);
        this._sync();
        // The other place showing this setting follows.
        this._settingItems.get(key)?.(this._choice(key));
        this._control.notifyContextSettingsChanged();
        if (['tempUnit', 'colors', 'netUnits'].includes(key))
            this._syncMenu();
        // Clock and link speeds are read now (not at the next update).
        if (key === 'metric.cpuFreq' || key === 'metric.network')
            this._refresh();
    }

    // What can be shown in the top bar (on this machine).
    _metrics() {
        return METRICS.filter(m => this._available(m.key));
    }

    // Right-click: what shows (its style is in the menu's Top Bar).
    _contextSettings() {
        return [
            {type: 'separator', label: 'Show in Top Bar'},
            ...this._metrics().map(m => ({
                type: 'toggle',
                label: m.name,
                value: this._settings.show[m.key],
                onChange: on => this._setMetric(m.key, on ? this._settings.style[m.key] : 'off'),
            })),
        ];
    }

    // --- The menu ---

    _buildMenu(menu) {
        this._rows.clear();
        this._settingItems.clear();

        // At the top: every core's usage (its being on screen also means
        // the menu is open: menu-only values are read then).
        const summary = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'vitals-summary',
            x_expand: true,
        });
        this._summaryLabel = new St.Label({style_class: 'vitals-summary-label'});
        this._coreGraph = this._ctx.meters.createGraph({
            levels: 'usage',
            model: () => ({values: this._snapshot?.cpu.cores ?? [], colors: this._settings.colors}),
        });
        summary.add_child(this._summaryLabel);
        summary.add_child(this._coreGraph);
        menu.addWidget(summary);
        this._summary = summary;
        summary.connect('notify::mapped', () => {
            if (summary.mapped) {
                this._syncMenu();
                this._refresh();
            }
        });
        summary.connect('destroy', () => {
            if (this._summary === summary)
                this._summary = null;
        });

        const sensors = this._sensors;
        const row = (builder, key, label) => this._row(builder, key, label);

        menu.addSubMenu('Processor', b => {
            row(b, 'cpu.usage', 'Usage');
            row(b, 'cpu.freq', 'Frequency');
            row(b, 'cpu.maxFreq', 'Fastest Core');
            if (sensors.hasTemperature)
                row(b, 'cpu.temp', 'Temperature');
            row(b, 'cpu.load', 'Load (1, 5, 15 min)');
            row(b, 'cpu.cores', 'Cores');
        }, {icon: 'computer-symbolic'});

        menu.addSubMenu('Memory', b => {
            row(b, 'mem.usage', 'Usage');
            row(b, 'mem.used', 'Used');
            row(b, 'mem.available', 'Available');
            row(b, 'mem.cached', 'Cached');
            row(b, 'mem.total', 'Total');
            row(b, 'mem.swap', 'Swap');
            if (sensors.hasPressure)
                row(b, 'mem.pressure', 'Pressure (some / full)');
        }, {icon: 'drive-multidisk-symbolic'});

        if (sensors.hasGpu) {
            menu.addSubMenu('Graphics', b => {
                row(b, 'gpu.name', 'Device');
                row(b, 'gpu.usage', 'Usage');
                if (sensors.hasGpuFreq)
                    row(b, 'gpu.freq', 'Frequency');
                row(b, 'gpu.vram', 'Video Memory');
                row(b, 'gpu.temp', 'Temperature');
                row(b, 'gpu.power', 'Power');
            }, {icon: 'video-display-symbolic'});
        }

        menu.addSubMenu('Network', b => {
            row(b, 'net.down', 'Download');
            row(b, 'net.up', 'Upload');
            row(b, 'net.totalDown', 'Received');
            row(b, 'net.totalUp', 'Sent');
            row(b, 'net.link', 'Link Speed');
            row(b, 'net.wifi', 'Wi-Fi Signal');
        }, {icon: 'network-transmit-receive-symbolic'});

        menu.addSubMenu('Storage', b => {
            row(b, 'disk.read', 'Read');
            row(b, 'disk.write', 'Write');
            row(b, 'disk.free', 'Free on /');
            row(b, 'disk.size', 'Size of /');
        }, {icon: 'drive-harddisk-symbolic'});

        if (sensors.hasPower) {
            menu.addSubMenu('Power', b => {
                if (sensors.hasBattery) {
                    row(b, 'bat.level', 'Battery');
                    row(b, 'bat.status', 'State');
                    row(b, 'bat.rate', 'Rate');
                    row(b, 'bat.time', 'Time Left');
                    row(b, 'bat.energy', 'Energy');
                    row(b, 'bat.health', 'Health');
                    row(b, 'bat.cycles', 'Cycles');
                }
                if (sensors.hasRapl)
                    row(b, 'pwr.cpu', 'CPU Package');
                if (sensors.gpus.some(g => g.power) || sensors.gpus.some(g => g.source === 'nvidia-smi'))
                    row(b, 'pwr.gpu', 'GPU');
            }, {icon: 'battery-level-80-symbolic'});
        }

        const chips = sensors.chips;
        if (chips.length) {
            menu.addSubMenu('Sensors', b => {
                for (const type of ['temp', 'fan', 'voltage']) {
                    const list = this._sensorList(type);
                    if (!list.length)
                        continue;
                    b.addSeparator({temp: 'Temperatures', fan: 'Fans', voltage: 'Voltages'}[type]);
                    list.forEach(({key, label}) => row(b, `sensor:${key}`, label));
                }
            }, {icon: 'power-profile-performance-symbolic'});
        }

        menu.addSubMenu('System', b => {
            row(b, 'sys.uptime', 'Uptime');
            row(b, 'sys.processes', 'Processes (running / all)');
            row(b, 'sys.load', 'Load Average');
        }, {icon: 'system-run-symbolic'});

        menu.addSubMenu('Top Bar', b => this._buildSettings(b),
            {icon: 'preferences-system-symbolic'});

        const monitor = Shell.AppSystem.get_default().lookup_app('org.gnome.SystemMonitor.desktop');
        if (monitor)
            menu.setFooterAction('System Monitor', () => monitor.activate());

        this._syncMenu();
    }

    // Every hwmon sensor of a type, named after its chip ("CPU Tctl",
    // "NVMe 2 Composite").
    _sensorList(type) {
        const counts = new Map();
        const out = [];
        for (const chip of this._sensors.chips) {
            const sensors = chip.sensors.filter(s => s.type === type);
            if (!sensors.length)
                continue;
            const base = CHIP_NAMES[chip.chip] ?? (/phy\d/.test(chip.chip) ? 'Wi-Fi' : chip.chip);
            const n = (counts.get(base) ?? 0) + 1;
            counts.set(base, n);
            const name = n > 1 ? `${base} ${n}` : base;
            for (const s of sensors)
                out.push({key: s.path, label: `${name} ${s.label}`});
        }
        return out;
    }

    _row(builder, key, label) {
        const box = new St.BoxLayout({style_class: 'vitals-row', x_expand: true});
        box.add_child(new St.Label({
            text: label,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const value = new St.Label({
            text: '—',
            style_class: 'vitals-row-value',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(value);
        builder.addWidget(box);
        this._rows.set(key, value);
    }

    // Every metric, Off or one of its styles, then what's common to them.
    _buildSettings(b) {
        const choices = (key, label, options) => {
            const sync = this._choiceRow(b, label, options, this._choice(key), v =>
                (key.startsWith('metric.') ? this._setMetric(key.slice(7), v) : this._setOption(key, v)));
            this._settingItems.set(key, sync);
        };
        for (const m of this._metrics()) {
            choices(`metric.${m.key}`, m.name, ['off', ...m.styles].map(value =>
                ({value, label: CHOICE_LABELS[value]})));
        }
        b.addSeparator();
        choices('tempUnit', 'Temperature', [
            {value: 'c', label: '°C'},
            {value: 'f', label: '°F'},
        ]);
        choices('netUnits', 'Network Units', [
            {value: 'bits', label: 'Bits (Kb/s)'},
            {value: 'bytes', label: 'Bytes (KB/s)'},
        ]);
        choices('interval', 'Update Every', INTERVALS.map(sec => ({value: sec, label: `${sec} s`})));
        const toggle = (key, label) => {
            const item = b.addToggle(label, this._settings[key], on => this._setOption(key, on));
            this._settingItems.set(key, v => item.setToggleState(v));
        };
        toggle('colors', 'Colors');
        toggle('precise', 'Usage With a Decimal');
        toggle('swapBar', 'Swap Next to Memory');
        if (this._sensors.hasPressure)
            toggle('pressureDot', 'Memory Pressure Dot');
    }

    /**
     * A row: a label, then buttons of which one is chosen.
     *
     * @param {object} b - the MenuBuilder
     * @param {string} label
     * @param {{value: *, label: string}[]} options
     * @param {*} active
     * @param {Function} onChange - (value)
     * @returns {Function} (value) → shows it chosen
     */
    _choiceRow(b, label, options, active, onChange) {
        // The label over the buttons, which share the menu's width.
        const row = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'vitals-choice-row',
            x_expand: true,
        });
        row.add_child(new St.Label({text: label}));
        const box = new St.BoxLayout({style_class: 'vitals-choices', x_expand: true});
        row.add_child(box);
        let current;
        const buttons = options.map(({value, label: text}) => {
            const button = new St.Button({
                label: text,
                style_class: 'button flat vitals-choice',
                can_focus: true,
                x_expand: true,
            });
            button.connect('clicked', () => {
                if (value !== current)
                    onChange(value);
            });
            box.add_child(button);
            return {button, value};
        });
        const sync = value => {
            current = value;
            for (const {button, value: v} of buttons)
                button.checked = v === value;
        };
        sync(active);
        b.addWidget(row);
        return sync;
    }

    _syncMenu() {
        const s = this._snapshot;
        if (!s || !this._rows.size)
            return;
        const unit = this._settings.tempUnit;
        const units = this._settings.netUnits;
        const {cpu, mem, net, disk, gpu, power} = s;
        const battery = power.battery;
        const values = {
            'cpu.usage': Format.percent(cpu.total),
            'cpu.freq': s.cpuFreq ? Format.mhz(s.cpuFreq.avg) : '—',
            'cpu.maxFreq': s.cpuFreq ? Format.mhz(s.cpuFreq.max) : '—',
            'cpu.temp': Format.temp(cpu.temp, unit),
            'cpu.load': s.load ? s.load.map(l => l.toFixed(2)).join(', ') : '—',
            'cpu.cores': String(cpu.cores.length),
            'mem.usage': Format.percent(mem.total ? mem.used / mem.total : 0),
            'mem.used': Format.bytes(mem.used),
            'mem.available': Format.bytes(mem.available),
            'mem.cached': Format.bytes(mem.cached),
            'mem.total': Format.bytes(mem.total),
            'mem.swap': mem.swapTotal
                ? `${Format.bytes(mem.swapUsed)} of ${Format.bytes(mem.swapTotal)}` : 'None',
            'mem.pressure': pressureText(mem.pressure),
            'gpu.name': gpu ? `${gpu.name}${gpu.suspended ? ' (asleep)' : ''}` : '—',
            'gpu.usage': gpu ? Format.percent(gpu.busy) : '—',
            'gpu.freq': gpu?.mhz !== null && gpu?.mhz !== undefined ? Format.mhz(gpu.mhz) : '—',
            'gpu.vram': gpu?.vramUsed !== null && gpu?.vramTotal
                ? `${Format.bytes(gpu.vramUsed)} of ${Format.bytes(gpu.vramTotal)}` : '—',
            'gpu.temp': Format.temp(gpu?.temp, unit),
            'gpu.power': Format.wattsLong(gpu?.watts),
            'net.down': Format.rateLong(net.down, units),
            'net.up': Format.rateLong(net.up, units),
            'net.totalDown': Format.bytes(net.totalDown),
            'net.totalUp': Format.bytes(net.totalUp),
            'net.link': s.linkMbps ? Format.rateLong(s.linkMbps * 125e3, units) : '—',
            'net.wifi': s.wifi ? `${Format.percent(s.wifi.quality)} (${s.wifi.iface})` : '—',
            'disk.read': Format.rateLong(disk.read, 'bytes'),
            'disk.write': Format.rateLong(disk.write, 'bytes'),
            'disk.free': s.rootFs ? Format.bytes(s.rootFs.free) : '—',
            'disk.size': s.rootFs ? Format.bytes(s.rootFs.size) : '—',
            'bat.level': battery ? Format.percent(battery.percent) : '—',
            'bat.status': battery?.status ?? '—',
            'bat.rate': Format.wattsLong(battery?.watts),
            'bat.time': battery?.charging
                ? `${Format.duration(battery.secondsLeft)} to full`
                : Format.duration(battery?.secondsLeft),
            'bat.energy': battery
                ? `${battery.energyNow.toFixed(1)} of ${battery.energyFull.toFixed(1)} Wh` : '—',
            'bat.health': battery?.health ? Format.percent(battery.health) : '—',
            'bat.cycles': battery?.cycles ? String(battery.cycles) : '—',
            'pwr.cpu': Format.wattsLong(power.cpuWatts),
            'pwr.gpu': Format.wattsLong(power.gpuWatts),
            'sys.uptime': Format.duration(s.uptime),
            'sys.processes': s.processes ? `${s.processes.running} / ${s.processes.total}` : '—',
            'sys.load': s.load ? s.load[0].toFixed(2) : '—',
        };
        for (const sensor of s.sensors ?? []) {
            values[`sensor:${sensor.key}`] = sensor.type === 'temp'
                ? Format.temp(sensor.value, unit)
                : sensor.type === 'fan' ? `${Math.round(sensor.value)} RPM`
                    : `${sensor.value.toFixed(2)} V`;
        }
        for (const [key, label] of this._rows)
            label.text = values[key] ?? '—';

        // (The header already says CPU and RAM usage.)
        const parts = [`${cpu.cores.length} Cores`];
        if (s.cpuFreq)
            parts.push(Format.mhz(s.cpuFreq.avg));
        if (cpu.temp !== null)
            parts.push(Format.temp(cpu.temp, unit));
        this._summaryLabel.text = parts.join('  ·  ');
        this._coreGraph.update();
    }
}
