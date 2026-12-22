# System Vitals

System Vitals puts small live meters for CPU, memory, temperature and network in the
[Turtle Shell](https://github.com/project-turtle/turtle-shell) top bar. Click it for a
menu with every reading your computer reports: each CPU core, memory pressure, GPU load,
battery health, fan speeds and disk space.

![The System Vitals menu](docs/menu.png)

## Install

In Turtle Shell, open Settings → Extensions, click **+**, choose **GitHub Repository…**
and enter `project-turtle/ext-vitals`. You can also run this in a terminal:

```sh
turtle-ext install github:project-turtle/ext-vitals
```

Turtle Shell checks for a new release once a day and installs it for you.

Version 1.4 and later need a Turtle Shell with extension API 1.1. An older Turtle Shell
keeps version 1.3.1.

## The top bar

The first time it runs, System Vitals adds itself to the right side of the top bar.
Each reading has its own style. Open **Top Bar** in its menu and pick **Off** or a style
for each one. The menu stays open while you change them. Right-click System Vitals to
turn readings on and off quickly. A reading you turn back on keeps its style.

| Reading | What it shows | Styles |
|---|---|---|
| CPU | How busy the processor is | Bar (the default), Cores (one bar per core), Value, Gauge |
| CPU Frequency | The processor's average clock speed across cores (off at first) | Value, Bar, Gauge |
| CPU Temperature | The processor temperature | Value (the default), Bar, Gauge |
| System Load | The 1-minute load average (off at first) | Value, Bar, Gauge |
| GPU | How busy the graphics card is (AMD and NVIDIA) | Bar, Value, Gauge |
| GPU Frequency | The graphics card's clock speed, AMD and NVIDIA (off at first) | Value, Bar, Gauge |
| GPU Temperature | The graphics card temperature | Value, Bar, Gauge |
| Memory | Memory in use, with swap next to it and a colored dot for memory pressure | Bar, Value, Gauge |
| Power | PWR: the battery's draw (CHG while charging), or the processor plus graphics card on a desktop | On |
| Network | ↑ ↓: upload and download speed | Value (the default), Bar, Gauge |
| Disk Activity | R W: disk reads and writes per second (off at first) | Value, Bar, Gauge |

| Style | Example |
|---|---|
| Bar | ![Bars](docs/bars.png) |
| Value | ![Value](docs/value.png) |
| Gauge | ![Gauge](docs/gauge.png) |

A processor's or graphics card's readings sit together in this order: usage, clock speed,
temperature. Only the first one shown says CPU or GPU, so "CPU 7%" is followed by
"GHz 3.5" and "°C 48°". When the usage and temperature are both values and the clock
speed is off, they share one caption, like "CPU" over "7% 40°".

How full a bar or gauge is:

- Usage: the percentage.
- Temperature: from 30 °C to 100 °C.
- Clock speed: up to the fastest the processor or graphics card goes.
- Load: up to one task per core, so 16 on a 16-core processor fills it.
- Network and disk speed: like a speed test's dial. The first part goes up to 1 Mbit/s
  (1 MB/s for disks), then each tenfold faster takes the same space. A full dial is the
  connection's link speed: wired from the network card, Wi-Fi from NetworkManager. If
  that's unknown, 1 Gbit/s fills it. For disks it's the fastest disk's interface: PCIe
  for NVMe and the SATA link for other drives, else 600 MB/s. On a gigabit link,
  10 Mbit/s fills it under halfway and 100 Mbit/s about 70%.

Fills are light blue and turn yellow, then red, as they get high:

| Meter | Yellow | Red |
| --- | --- | --- |
| CPU and GPU usage | 60% | 85% |
| Memory and swap | 75% | 90% |
| Load | 70% of one task per core | one task per core |
| Temperature | 65 °C | 85 °C |

Clock speeds and network and disk speeds stay blue, since fast isn't a problem. Usage and load numbers stay white until they reach yellow or
red. Turn off **Colors** to make everything white.

Memory shows swap next to it, as a thin bar in the Bar style or its own SWAP gauge in
the Gauge style. The dot next to RAM shows memory pressure, which is how often programs
wait for memory. It is green below 5% of the time, yellow below 20% and red above that.
It also turns red when every program is stuck waiting at least 5% of the time. The dot
keeps its colors even with **Colors** off.

If you turn everything off, a + in a circle stays in the top bar so you can still find
and right-click it.

## The menu

The menu starts with a graph of each CPU core. Below it are these sections:

- **Processor**: usage, clock speed, the fastest core, temperature and load.
- **Memory**: used, available, cached, swap and pressure.
- **Graphics**: the card's name, load, clock speed, video memory, temperature and power.
- **Network**: upload and download speed, totals since startup, link speed and Wi-Fi
  signal.
- **Storage**: read and write speed, and the free space and size of `/`.
- **Power**: battery level, state, draw, time left, energy, health and charge cycles,
  plus processor and graphics card watts.
- **Sensors**: every temperature, fan and voltage sensor the system reports.
- **System**: uptime, process count and load average.

Graphics, Power and Sensors appear only when the computer has them. The button at the
bottom opens System Monitor.

## Settings

Below the readings, **Top Bar** in the menu also has:

- **Temperature**: °C or °F
- **Network Units**: bits (Kb/s) or bytes (KB/s)
- **Update Every**: 1, 2 (the default) or 5 seconds
- **Colors**
- **Usage With a Decimal**: usage values like "7.0%"
- **Swap Next to Memory** and **Memory Pressure Dot**

Settings from version 1.2 and earlier carry over. The one shared style moves to CPU, GPU
and Memory. Precise Value becomes Value with **Usage With a Decimal** on. Per Core
becomes the Cores style.

## What it reads

System Vitals reads from `/proc` and `/sys` without blocking the shell. Some readings
appear only in the menu, like sensors, Wi-Fi and free space. It reads those only while
the menu is open. It reads every core's clock speed only while the menu is open or CPU
Frequency is in the top bar. It reads the link speed only while the menu is open or
Network is a bar or gauge. For Wi-Fi, it asks NetworkManager over D-Bus. It never wakes a sleeping graphics card, so on a laptop with
two GPUs the second one stays off. It makes no network requests.

## Known limits

- It can't show GPU usage or clock speed on Intel graphics. Intel drivers don't report
  them in a file the extension can read, so the GPU readings hide themselves on
  Intel-only computers.
- Processor power on a desktop may be missing. Many distributions let only root read
  the processor's energy counter. Without it, the power reading counts only the
  graphics card.
- It doesn't show your public IP address, because looking it up needs a web service.

## Develop

Link your clone of this repository to load it from the folder, and reload it whenever a
file changes:

```sh
turtle-ext link .
turtle-ext watch org.turtleos.vitals
turtle-ext logs org.turtleos.vitals --follow
```

| File | What it does |
|---|---|
| `extension.js` | The top bar control, its menu and its right-click settings. Its meters are the shell's shared ones (`ctx.meters`, extension API 1.1) |
| `sensors.js` | Finds the sensors once, then reads them every update |
| `format.js` | Formats numbers like `754Kb`, `12W` and `52 °C` |

The shell draws the top bar shadow under the meters, so the extension draws none.
[Pomodoro Timer](https://github.com/project-turtle/ext-pomodoro) has a step-by-step
guide to writing Turtle Shell extensions.

## Release

1. Change `"version"` in `manifest.json` and commit.
2. Tag the commit with the same version and push both:

   ```sh
   git tag v1.2.0
   git push origin main v1.2.0
   ```

The [release workflow](.github/workflows/release.yml) checks that the tag matches the
manifest. It then builds `org.turtleos.vitals-<version>.turtle-ext` and publishes it as a
GitHub release. `scripts/package.sh` builds the same file on your computer.

System Vitals is based on the [Vitals](https://github.com/corecoding/Vitals) GNOME
extension. It is licensed under GPL-2.0-or-later. See `LICENSE`.
