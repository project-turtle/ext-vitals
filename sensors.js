// System Vitals: reads the system's sensors from /proc and /sys.
//
// Sensors finds what this machine has once (discover(): hwmon chips, GPUs,
// batteries, RAPL, network and disk devices), then sample() reads it all
// asynchronously (no file read ever blocks the shell) and returns a plain
// snapshot. Rates (CPU, network, disk, RAPL watts) are deltas between two
// samples. sample({cpuFreq: true}) also reads every core's clock speed,
// sample({linkSpeed: true}) the network's link speed, and sample({detail:
// true}) also reads what only the menu shows (every hwmon sensor, both of
// those, uptime, Wi-Fi, free space).
//
// Devices that are runtime-suspended (a hybrid laptop's idle dGPU) are
// never read: reading their sensors could wake them up.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'query_filesystem_info_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');
Gio._promisify(Gio.DBusConnection.prototype, 'call');

const NM = 'org.freedesktop.NetworkManager';

const decoder = new TextDecoder();

async function readText(path) {
    try {
        const [bytes] = await Gio.File.new_for_path(path).load_contents_async(null);
        return decoder.decode(bytes);
    } catch {
        return null;
    }
}

async function readNumber(path) {
    const text = await readText(path);
    if (text === null)
        return null;
    const n = Number(text.trim());
    return Number.isFinite(n) ? n : null;
}

function readSync(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes).trim() : null;
    } catch {
        return null;
    }
}

function exists(path) {
    return GLib.file_test(path, GLib.FileTest.EXISTS);
}

function listDir(path) {
    const names = [];
    try {
        const e = Gio.File.new_for_path(path).enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = e.next_file(null)))
            names.push(info.get_name());
        e.close(null);
    } catch {
        // Not there: nothing to list.
    }
    return names.sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
}

// hwmon chips by what they measure.
const CPU_CHIPS = ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'cpu-thermal', 'soc_thermal'];
const GPU_CHIPS = ['amdgpu', 'radeon', 'nouveau', 'i915', 'xe'];
const DISK_CHIPS = ['nvme', 'drivetemp'];
// The CPU temperature to show, by chip.
const CPU_MAIN_LABELS = ['Package id 0', 'Tctl', 'Tdie'];

const GPU_VENDORS = {'0x1002': 'AMD', '0x10de': 'NVIDIA', '0x8086': 'Intel'};

// Whole disks only (no partitions, loop, zram or device-mapper).
const DISK_RE = /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;

/**
 * @param {string} uevent - a power_supply uevent file
 * @returns {object} its POWER_SUPPLY_* keys (lowercase, without the prefix)
 */
function parseUevent(uevent) {
    const out = {};
    for (const line of (uevent ?? '').split('\n')) {
        const m = /^POWER_SUPPLY_([A-Z0-9_]+)=(.*)$/.exec(line);
        if (m)
            out[m[1].toLowerCase()] = m[2];
    }
    return out;
}

export class Sensors {
    constructor() {
        this._prev = null;
        this._busy = false;
        this.discover();
    }

    // --- What this machine has ---

    discover() {
        this.cpuCount = (readSync('/proc/stat') ?? '').split('\n')
            .filter(l => /^cpu\d+ /.test(l)).length;
        const cpufreq = listDir('/sys/devices/system/cpu')
            .filter(n => /^cpu\d+$/.test(n))
            .map(n => `/sys/devices/system/cpu/${n}/cpufreq`);
        this._freqFiles = cpufreq.map(dir => `${dir}/scaling_cur_freq`).filter(exists);
        this.hasCpuFreq = this._freqFiles.length > 0;
        // The fastest any core goes (boost included), in MHz: a full bar.
        const maxFreqs = cpufreq.map(dir => Number(readSync(`${dir}/cpuinfo_max_freq`)))
            .filter(f => f > 0);
        this.cpuMaxMhz = maxFreqs.length ? Math.max(...maxFreqs) / 1000 : null;
        this.hasPressure = exists('/proc/pressure/memory');
        // The fastest disk's interface, in bytes/s.
        const diskRates = listDir('/sys/block').filter(n => DISK_RE.test(n))
            .map(diskInterfaceRate).filter(r => r > 0);
        this.diskMaxRate = diskRates.length ? Math.max(...diskRates) : null;
        // Physical network interfaces (from /proc/net/dev at each sample),
        // and NetworkManager's object of each Wi-Fi one.
        this._netNames = [];
        this._nmDevices = new Map();
        this._discoverHwmon();
        this._discoverGpus();
        this._discoverPower();
    }

    _discoverHwmon() {
        this.chips = [];
        for (const name of listDir('/sys/class/hwmon')) {
            const dir = `/sys/class/hwmon/${name}`;
            const chip = readSync(`${dir}/name`) ?? name;
            const files = listDir(dir);
            const label = (prefix, n) =>
                readSync(`${dir}/${prefix}${n}_label`) ?? `${prefix === 'in' ? 'Voltage' : prefix === 'fan' ? 'Fan' : 'Temp'} ${n}`;
            const kind = CPU_CHIPS.includes(chip) ? 'cpu'
                : GPU_CHIPS.includes(chip) ? 'gpu'
                    : DISK_CHIPS.includes(chip) ? 'disk' : 'other';
            const sensors = [];
            for (const file of files) {
                const m = /^(temp|fan|in)(\d+)_input$/.exec(file);
                if (!m)
                    continue;
                sensors.push({
                    type: m[1] === 'temp' ? 'temp' : m[1] === 'fan' ? 'fan' : 'voltage',
                    path: `${dir}/${file}`,
                    label: label(m[1], m[2]),
                });
            }
            if (sensors.length === 0)
                continue;
            const runtime = `${dir}/device/power/runtime_status`;
            this.chips.push({
                id: name,
                chip,
                kind,
                sensors,
                runtimeStatus: exists(runtime) ? runtime : null,
            });
        }
        // The CPU temperature: the package sensor of a CPU chip, else its
        // first one, else the x86 package thermal zone.
        this._cpuTemp = null;
        for (const chip of this.chips.filter(c => c.kind === 'cpu')) {
            const temps = chip.sensors.filter(s => s.type === 'temp');
            const main = temps.find(s => CPU_MAIN_LABELS.includes(s.label)) ?? temps[0];
            if (main) {
                this._cpuTemp = main.path;
                break;
            }
        }
        if (!this._cpuTemp) {
            for (const zone of listDir('/sys/class/thermal').filter(n => n.startsWith('thermal_zone'))) {
                const type = readSync(`/sys/class/thermal/${zone}/type`);
                if (type === 'x86_pkg_temp' || (type === 'acpitz' && !this._cpuTemp))
                    this._cpuTemp = `/sys/class/thermal/${zone}/temp`;
            }
        }
        this.hasTemperature = !!this._cpuTemp;
    }

    _discoverGpus() {
        this.gpus = [];
        for (const card of listDir('/sys/class/drm').filter(n => /^card\d+$/.test(n))) {
            const dev = `/sys/class/drm/${card}/device`;
            const vendorId = readSync(`${dev}/vendor`);
            const vendor = GPU_VENDORS[vendorId] ?? 'GPU';
            const runtime = exists(`${dev}/power/runtime_status`) ? `${dev}/power/runtime_status` : null;
            const hwmon = listDir(`${dev}/hwmon`)[0];
            const hwmonDir = hwmon ? `${dev}/hwmon/${hwmon}` : null;
            if (exists(`${dev}/gpu_busy_percent`)) {
                const power = hwmonDir && ['power1_average', 'power1_input']
                    .map(f => `${hwmonDir}/${f}`).find(exists);
                this.gpus.push({
                    source: 'sysfs',
                    name: `${vendor} GPU`,
                    busy: `${dev}/gpu_busy_percent`,
                    vramUsed: exists(`${dev}/mem_info_vram_used`) ? `${dev}/mem_info_vram_used` : null,
                    vramTotal: Number(readSync(`${dev}/mem_info_vram_total`) ?? 0),
                    temp: hwmonDir && exists(`${hwmonDir}/temp1_input`) ? `${hwmonDir}/temp1_input` : null,
                    power: power ?? null,
                    clock: findGpuClock(dev, hwmonDir),
                    // Its clock levels: the top one is read while it's
                    // awake (reading them could wake it).
                    levels: exists(`${dev}/pp_dpm_sclk`) ? `${dev}/pp_dpm_sclk` : null,
                    maxMhz: null,
                    runtimeStatus: runtime,
                });
            } else if (vendorId === '0x10de' && GLib.find_program_in_path('nvidia-smi')) {
                this.gpus.push({
                    source: 'nvidia-smi',
                    name: 'NVIDIA GPU',
                    maxMhz: null,
                    runtimeStatus: runtime,
                    vramTotal: 0,
                });
            }
        }
        // The one with the most video memory is "the" GPU (a discrete one
        // over an integrated one).
        this.gpus.sort((a, b) => b.vramTotal - a.vramTotal);
        this.hasGpu = this.gpus.length > 0;
        this.hasGpuFreq = this.hasGpu &&
            (!!this.gpus[0].clock || this.gpus[0].source === 'nvidia-smi');
    }

    _discoverPower() {
        this.batteries = [];
        this._mains = [];
        for (const name of listDir('/sys/class/power_supply')) {
            const dir = `/sys/class/power_supply/${name}`;
            const type = readSync(`${dir}/type`);
            // scope=Device: a mouse's or headset's battery.
            if (type === 'Battery' && readSync(`${dir}/scope`) !== 'Device')
                this.batteries.push({name, uevent: `${dir}/uevent`});
            else if (type === 'Mains')
                this._mains.push(`${dir}/online`);
        }
        // RAPL: CPU package energy counters (often readable by root only).
        this._rapl = [];
        for (const name of listDir('/sys/class/powercap').filter(n => /^intel-rapl:\d+$/.test(n))) {
            const dir = `/sys/class/powercap/${name}`;
            if (readSync(`${dir}/energy_uj`) === null)
                continue;
            this._rapl.push({
                energy: `${dir}/energy_uj`,
                range: Number(readSync(`${dir}/max_energy_range_uj`) ?? 0),
            });
        }
        this.hasBattery = this.batteries.length > 0;
        this.hasRapl = this._rapl.length > 0;
        this.hasPower = this.hasBattery || this.hasRapl || this.gpus.some(g => g.power);
    }

    // --- Samples ---

    /**
     * @param {object} [params]
     * @param {boolean} [params.detail] - also read what only the menu shows
     * @param {boolean} [params.cpuFreq] - also read the cores' clock speeds
     * @param {boolean} [params.linkSpeed] - also read the network's link
     *   speed (both always read with detail)
     * @returns {Promise<object|null>} a snapshot (null while one is read)
     */
    async sample({detail = false, cpuFreq = false, linkSpeed = false} = {}) {
        if (this._busy)
            return null;
        this._busy = true;
        try {
            return await this._sample(detail, cpuFreq || detail, linkSpeed || detail);
        } finally {
            this._busy = false;
        }
    }

    async _sample(detail, withFreq, withLink) {
        const now = GLib.get_monotonic_time() / 1e6;
        const [stat, meminfo, pressure, netdev, diskstats, battery, gpu, rapl, cpuTemp, loadavg,
            freqs, link, extra] =
            await Promise.all([
                readText('/proc/stat'),
                readText('/proc/meminfo'),
                this.hasPressure ? readText('/proc/pressure/memory') : null,
                readText('/proc/net/dev'),
                readText('/proc/diskstats'),
                this._readBattery(),
                this.hasGpu ? this._readGpu(this.gpus[0]) : null,
                this._readRapl(),
                this._cpuTemp ? readNumber(this._cpuTemp) : null,
                readText('/proc/loadavg'),
                withFreq && this.hasCpuFreq ? Promise.all(this._freqFiles.map(readNumber)) : null,
                withLink ? this._readLinkMbps() : null,
                detail ? this._readDetail() : null,
            ]);

        const counters = {
            time: now,
            cpu: parseStat(stat),
            net: this._parseNet(netdev),
            disk: parseDisks(diskstats),
            rapl,
        };
        const prev = this._prev;
        this._prev = counters;
        const dt = prev ? Math.max(0.001, now - prev.time) : 0;
        const rate = (a, b) => prev && a !== null && b !== null ? Math.max(0, (a - b) / dt) : 0;

        // CPU usage from the jiffies since the last sample.
        const usage = (cur, old) => {
            if (!cur || !old)
                return 0;
            const total = cur.total - old.total;
            return total > 0 ? Math.min(1, Math.max(0, 1 - (cur.idle - old.idle) / total)) : 0;
        };
        const cpu = {
            total: usage(counters.cpu.all, prev?.cpu.all),
            cores: counters.cpu.cores.map((c, i) => usage(c, prev?.cpu.cores[i])),
            temp: cpuTemp !== null ? cpuTemp / 1000 : null,
        };

        const mem = parseMeminfo(meminfo);
        mem.pressure = parsePressure(pressure);

        const net = {
            down: rate(counters.net.rx, prev?.net.rx),
            up: rate(counters.net.tx, prev?.net.tx),
            totalDown: counters.net.rx,
            totalUp: counters.net.tx,
        };
        const disk = {
            read: rate(counters.disk.read, prev?.disk.read),
            write: rate(counters.disk.write, prev?.disk.write),
        };

        // RAPL counters wrap around at max_energy_range_uj.
        let cpuWatts = null;
        if (rapl && prev?.rapl) {
            cpuWatts = 0;
            rapl.forEach((uj, i) => {
                let d = uj - prev.rapl[i];
                if (d < 0)
                    d += this._rapl[i].range;
                cpuWatts += d / 1e6 / dt;
            });
        }

        // Load average, then "running/all" processes.
        const load = (loadavg ?? '').trim().split(/\s+/);
        const [running, total] = (load[3] ?? '0/0').split('/').map(Number);

        // Clock speeds only when read (the last ones stay in the snapshot).
        const mhz = (freqs ?? []).filter(f => f !== null).map(f => f / 1000);
        const cpuFreq = freqs ? {
            cpuFreq: mhz.length ? {avg: mhz.reduce((a, b) => a + b, 0) / mhz.length, max: Math.max(...mhz)} : null,
        } : {};

        return {
            cpu,
            mem,
            net,
            disk,
            gpu,
            power: {battery, cpuWatts, gpuWatts: gpu?.watts ?? null},
            load: load.length >= 3 ? load.slice(0, 3).map(Number) : null,
            processes: Number.isFinite(total) ? {running, total} : null,
            ...cpuFreq,
            // Mbit/s, or null when unknown (only when read).
            ...(withLink ? {linkMbps: link} : {}),
            ...extra,
        };
    }

    _parseNet(text) {
        // Physical interfaces only (no lo, bridges, VPN tunnels, veths):
        // their traffic already goes through a physical one.
        let rx = 0, tx = 0;
        const names = [];
        for (const line of (text ?? '').split('\n').slice(2)) {
            const m = /^\s*([^:]+):\s*(.*)$/.exec(line);
            if (!m || !exists(`/sys/class/net/${m[1]}/device`))
                continue;
            names.push(m[1]);
            const f = m[2].trim().split(/\s+/).map(Number);
            rx += f[0];
            tx += f[8];
        }
        this._netNames = names;
        return {rx, tx};
    }

    /**
     * The fastest link of the physical interfaces that are connected:
     * wired from sysfs, Wi-Fi from NetworkManager (its bitrate now).
     *
     * @returns {Promise<number|null>} Mbit/s
     */
    async _readLinkMbps() {
        const speeds = await Promise.all(this._netNames.map(name =>
            (exists(`/sys/class/net/${name}/wireless`)
                ? this._readWifiMbps(name)
                // -1 or an error when it's down.
                : readNumber(`/sys/class/net/${name}/speed`))));
        const known = speeds.filter(v => v > 0);
        return known.length ? Math.max(...known) : null;
    }

    async _readWifiMbps(iface) {
        const now = GLib.get_monotonic_time() / 1e6;
        let device = this._nmDevices.get(iface);
        // NetworkManager isn't there (or doesn't have it): asked again
        // in a minute.
        if (device?.failed && now - device.failed < 60)
            return null;
        try {
            const bus = Gio.DBus.system;
            if (!device?.path) {
                const [path] = (await bus.call(NM, '/org/freedesktop/NetworkManager', NM,
                    'GetDeviceByIpIface', new GLib.Variant('(s)', [iface]),
                    new GLib.VariantType('(o)'), Gio.DBusCallFlags.NONE, 1000, null)).deepUnpack();
                device = {path};
                this._nmDevices.set(iface, device);
            }
            const [kbits] = (await bus.call(NM, device.path, 'org.freedesktop.DBus.Properties',
                'Get', new GLib.Variant('(ss)', [`${NM}.Device.Wireless`, 'Bitrate']),
                new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, 1000, null)).recursiveUnpack();
            return kbits > 0 ? kbits / 1000 : null;
        } catch {
            this._nmDevices.set(iface, {failed: now});
            return null;
        }
    }

    async _readBattery() {
        if (!this.hasBattery)
            return null;
        const all = (await Promise.all(this.batteries.map(b => readText(b.uevent))))
            .map(parseUevent);
        const online = (await Promise.all(this._mains.map(readNumber))).some(v => v === 1);
        // Several batteries add up (ThinkPads with two).
        let now = 0, full = 0, design = 0, watts = 0, cycles = null;
        let status = 'Unknown';
        for (const u of all) {
            const uv = Number(u.voltage_now ?? u.voltage_min_design ?? 0) / 1e6;
            // energy_* in µWh, or charge_* in µAh (× voltage).
            const wh = key => u[`energy_${key}`] !== undefined
                ? Number(u[`energy_${key}`]) / 1e6
                : Number(u[`charge_${key}`] ?? 0) / 1e6 * uv;
            now += wh('now');
            full += wh('full');
            design += wh('full_design');
            if (u.power_now !== undefined)
                watts += Math.abs(Number(u.power_now)) / 1e6;
            else if (u.current_now !== undefined)
                watts += Math.abs(Number(u.current_now)) / 1e6 * uv;
            if (u.cycle_count !== undefined && Number(u.cycle_count) > 0)
                cycles = Math.max(cycles ?? 0, Number(u.cycle_count));
            if (u.status && (status === 'Unknown' || u.status === 'Discharging' || u.status === 'Charging'))
                status = u.status;
        }
        const percent = full > 0 ? now / full
            : Number(all[0].capacity ?? 0) / 100;
        let secondsLeft = null;
        if (watts > 0.05 && status === 'Discharging')
            secondsLeft = now / watts * 3600;
        else if (watts > 0.05 && status === 'Charging')
            secondsLeft = Math.max(0, full - now) / watts * 3600;
        return {
            percent: Math.min(1, Math.max(0, percent)),
            status,
            charging: status === 'Charging',
            onAc: online || status === 'Charging' || status === 'Full',
            watts,
            secondsLeft,
            health: design > 0 ? full / design : null,
            cycles,
            energyNow: now,
            energyFull: full,
        };
    }

    async _readGpu(gpu) {
        if (gpu.runtimeStatus && (await readText(gpu.runtimeStatus))?.trim() === 'suspended')
            return {name: gpu.name, busy: 0, suspended: true, vramUsed: null, vramTotal: gpu.vramTotal || null, temp: null, watts: null, mhz: null, maxMhz: gpu.maxMhz};
        if (gpu.source === 'nvidia-smi')
            return this._readNvidia(gpu);
        if (gpu.levels) {
            gpu.maxMhz = topLevel(await readText(gpu.levels));
            gpu.levels = null;
        }
        const [busy, vramUsed, temp, power, mhz] = await Promise.all([
            readNumber(gpu.busy),
            gpu.vramUsed ? readNumber(gpu.vramUsed) : null,
            gpu.temp ? readNumber(gpu.temp) : null,
            gpu.power ? readNumber(gpu.power) : null,
            readGpuClock(gpu.clock),
        ]);
        return {
            name: gpu.name,
            busy: busy !== null ? busy / 100 : 0,
            vramUsed,
            vramTotal: gpu.vramTotal || null,
            temp: temp !== null ? temp / 1000 : null,
            watts: power !== null ? power / 1e6 : null,
            mhz,
            maxMhz: gpuMaxMhz(gpu, mhz),
            suspended: false,
        };
    }

    async _readNvidia(gpu) {
        try {
            const proc = Gio.Subprocess.new(['nvidia-smi',
                '--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,clocks.gr,clocks.max.gr',
                '--format=csv,noheader,nounits'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            const [out] = await proc.communicate_utf8_async(null, null);
            const f = out.split('\n')[0].split(',').map(s => Number(s.trim()));
            const num = v => Number.isFinite(v) ? v : null;
            return {
                name: gpu.name,
                busy: (num(f[0]) ?? 0) / 100,
                vramUsed: num(f[1]) !== null ? f[1] * 1024 * 1024 : null,
                vramTotal: num(f[2]) !== null ? f[2] * 1024 * 1024 : null,
                temp: num(f[3]),
                watts: num(f[4]),
                mhz: num(f[5]),
                maxMhz: gpuMaxMhz(gpu, num(f[6]) ?? num(f[5])),
                suspended: false,
            };
        } catch {
            return null;
        }
    }

    async _readRapl() {
        if (!this.hasRapl)
            return null;
        const values = await Promise.all(this._rapl.map(r => readNumber(r.energy)));
        return values.some(v => v === null) ? null : values;
    }

    // What only the menu shows.
    async _readDetail() {
        const awake = await Promise.all(this.chips.map(async chip =>
            !chip.runtimeStatus || (await readText(chip.runtimeStatus))?.trim() !== 'suspended'));
        const chips = this.chips.filter((_c, i) => awake[i]);
        const [readings, uptime, wireless, fs] = await Promise.all([
            Promise.all(chips.map(chip => Promise.all(chip.sensors.map(s => readNumber(s.path))))),
            readText('/proc/uptime'),
            readText('/proc/net/wireless'),
            Gio.File.new_for_path('/').query_filesystem_info_async(
                'filesystem::size,filesystem::free', GLib.PRIORITY_DEFAULT, null).catch(() => null),
        ]);

        const sensors = [];
        chips.forEach((chip, i) => {
            chip.sensors.forEach((s, j) => {
                const raw = readings[i][j];
                if (raw === null)
                    return;
                // temp in m°C, fan in RPM, in* in mV.
                const value = s.type === 'temp' ? raw / 1000 : s.type === 'voltage' ? raw / 1000 : raw;
                if (s.type === 'temp' && (value <= -40 || value >= 200))
                    return;
                sensors.push({key: s.path, type: s.type, chip: chip.chip, kind: chip.kind, label: s.label, value});
            });
        });

        let wifi = null;
        for (const line of (wireless ?? '').split('\n').slice(2)) {
            const m = /^\s*([^:]+):\s*\S+\s+([\d.]+)/.exec(line);
            if (m)
                wifi = {iface: m[1], quality: Math.min(1, Number(m[2]) / 70)};
        }

        return {
            sensors,
            uptime: uptime ? Number(uptime.split(' ')[0]) : null,
            wifi,
            rootFs: fs ? {
                size: fs.get_attribute_uint64('filesystem::size'),
                free: fs.get_attribute_uint64('filesystem::free'),
            } : null,
        };
    }
}

/**
 * Where a GPU reports its shader clock: amdgpu's hwmon "sclk" (in Hz), else
 * the active level of pp_dpm_sclk ("1: 1629Mhz *").
 *
 * @param {string} dev - the card's device directory
 * @param {string|null} hwmonDir - its hwmon directory
 * @returns {{path: string, type: string}|null}
 */
function findGpuClock(dev, hwmonDir) {
    if (hwmonDir) {
        for (const file of listDir(hwmonDir)) {
            const m = /^freq(\d+)_label$/.exec(file);
            if (m && readSync(`${hwmonDir}/${file}`) === 'sclk' &&
                exists(`${hwmonDir}/freq${m[1]}_input`))
                return {path: `${hwmonDir}/freq${m[1]}_input`, type: 'hz'};
        }
    }
    return exists(`${dev}/pp_dpm_sclk`) ? {path: `${dev}/pp_dpm_sclk`, type: 'dpm'} : null;
}

/**
 * @param {{path: string, type: string}|null} clock - from findGpuClock()
 * @returns {Promise<number|null>} the clock in MHz
 */
async function readGpuClock(clock) {
    if (!clock)
        return null;
    if (clock.type === 'hz') {
        const hz = await readNumber(clock.path);
        return hz !== null ? hz / 1e6 : null;
    }
    const m = /(\d+)\s*Mhz\s*\*/i.exec(await readText(clock.path) ?? '');
    return m ? Number(m[1]) : null;
}

/**
 * How fast a disk's interface goes: NVMe from its PCIe link (8 GT/s and up
 * encode 128 bits in 130, slower ones 8 in 10), SATA from its ATA link
 * ("6.0 Gbps", 8 bits in 10).
 *
 * @param {string} name - 'nvme0n1', 'sda'
 * @returns {number|null} bytes/s
 */
function diskInterfaceRate(name) {
    if (name.startsWith('nvme')) {
        const pci = `/sys/block/${name}/device/device`;
        const gts = parseFloat(readSync(`${pci}/current_link_speed`) ?? '');
        const width = Number(readSync(`${pci}/current_link_width`));
        if (!(gts > 0 && width > 0))
            return null;
        return gts * 1e9 * width * (gts >= 8 ? 128 / 130 : 8 / 10) / 8;
    }
    let target = null;
    try {
        target = GLib.file_read_link(`/sys/block/${name}`);
    } catch {
        return null;
    }
    const ata = /\/ata(\d+)\//.exec(target);
    const gbps = ata ? parseFloat(readSync(`/sys/class/ata_link/link${ata[1]}/sata_spd`) ?? '') : NaN;
    return gbps > 0 ? gbps * 1e9 * 8 / 10 / 8 : null;
}

/**
 * @param {string|null} text - pp_dpm_sclk ("0: 500Mhz\n1: 2120Mhz *")
 * @returns {number|null} its fastest level, in MHz
 */
function topLevel(text) {
    const levels = [...(text ?? '').matchAll(/(\d+)\s*Mhz/gi)].map(m => Number(m[1]));
    return levels.length ? Math.max(...levels) : null;
}

/**
 * A GPU's fastest clock: what it reports, else the fastest seen so far.
 *
 * @param {object} gpu - from _discoverGpus() (keeps it)
 * @param {number|null} mhz - a clock it reports now
 * @returns {number|null}
 */
function gpuMaxMhz(gpu, mhz) {
    gpu.maxMhz = Math.max(gpu.maxMhz ?? 0, mhz ?? 0) || null;
    return gpu.maxMhz;
}

function parseStat(text) {
    const out = {all: null, cores: []};
    for (const line of (text ?? '').split('\n')) {
        const m = /^cpu(\d*)\s+(.*)$/.exec(line);
        if (!m)
            continue;
        // user nice system idle iowait irq softirq steal (guest is in user).
        const f = m[2].split(/\s+/).slice(0, 8).map(Number);
        const v = {total: f.reduce((a, b) => a + b, 0), idle: f[3] + f[4]};
        if (m[1] === '')
            out.all = v;
        else
            out.cores[Number(m[1])] = v;
    }
    return out;
}

function parseDisks(text) {
    let read = 0, write = 0;
    for (const line of (text ?? '').split('\n')) {
        const f = line.trim().split(/\s+/);
        if (f.length < 10 || !DISK_RE.test(f[2]))
            continue;
        // Sectors are always 512 bytes here.
        read += Number(f[5]) * 512;
        write += Number(f[9]) * 512;
    }
    return {read, write};
}

function parseMeminfo(text) {
    const kb = {};
    for (const line of (text ?? '').split('\n')) {
        const m = /^(\w+):\s+(\d+)/.exec(line);
        if (m)
            kb[m[1]] = Number(m[2]) * 1024;
    }
    const total = kb.MemTotal ?? 0;
    const available = kb.MemAvailable ?? kb.MemFree ?? 0;
    const swapTotal = kb.SwapTotal ?? 0;
    return {
        total,
        available,
        used: Math.max(0, total - available),
        free: kb.MemFree ?? 0,
        cached: (kb.Cached ?? 0) + (kb.Buffers ?? 0) + (kb.SReclaimable ?? 0),
        swapTotal,
        swapUsed: Math.max(0, swapTotal - (kb.SwapFree ?? 0)),
    };
}

function parsePressure(text) {
    if (!text)
        return null;
    const avg = kind => {
        const m = new RegExp(`^${kind} avg10=([\\d.]+)`, 'm').exec(text);
        return m ? Number(m[1]) : 0;
    };
    return {some: avg('some'), full: avg('full')};
}
