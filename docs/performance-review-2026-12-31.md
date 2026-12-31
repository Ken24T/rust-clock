# Rust Clock CPU and memory review

31 December 2026 · Rust Clock 1.5.5 · source baseline `bef93c8` · Linux

The original tray woke the UI every 150 ms to check for commands. An idle
trace recorded 110 canvas draws in 15 seconds while the clock ticked only
15 times. The follow-up replaced the timer with event-driven delivery and
evaluated Tiny Skia with a per-process override. The original comparison
preceded the addition of a [renderer preference](#renderer-selection).

## Isolated XWayland tests on PIPIN

**The tray fix reduced idle CPU by 57.6%. Tiny Skia supplied most of the
memory savings.** Together they reduced CPU by 89.1% and proportional
resident memory by 110.0 MiB (89.1%) compared with the original clock.

| Configuration | CPU (%) | RSS (MiB) | PSS (MiB) | Threads | Updates / 6 s |
| --- | ---: | ---: | ---: | ---: | ---: |
| Polling, automatic | 2.4935 | 210.832 | 123.433 | 26 | 44 |
| Event-driven, automatic | 1.0572 | 209.533 | 121.977 | 26 | 6 |
| Event-driven, Tiny Skia | 0.2721 | 18.254 | 13.395 | 12 | 6 |

CPU is a percentage of one logical core. RSS counts all resident pages.
PSS divides shared pages among the processes using them. All three runs
had zero proportional swap use.

- **Tray delivery.** Removing the timer cut the main thread's voluntary
  context switches from 16.69 to 4.04 per second. Window updates fell by
  86.4% while the clock continued ticking. PSS fell by only 1.46 MiB,
  too little to claim a repeatable memory improvement from this test.
- **Renderer.** With the tray fix held constant, Tiny Skia used 74.3% less
  CPU and 108.58 MiB less PSS (89.0%). The automatic renderer opened GPU
  device nodes and mapped Vulkan libraries. The Tiny Skia process did
  neither. The compositor still used the GPU.
- **Decision.** Keep the event-driven tray. Tiny Skia is the leading option
  for this small, idle face. The [visual comparison](#side-by-side-rendering-on-pipin)
  found similar text and motion and smoother edges with Tiny Skia.

### Checks and limits

The three 15-second windows gave CPU ranges of 2.445–2.539% for polling,
0.995–1.110% for event-driven delivery and 0.271–0.273% with Tiny Skia.
All three configurations registered on the private tray. After timing,
both Show Clock and tray activation restored the minimised clock, focused
it and preserved its position. Two quick timers arrived in order, the alarm
panel opened, and Quit saved state and stopped each test process.

The comparison covers a single idle workload on this machine. It does
not establish visual parity, battery savings, whole-desktop memory savings
or performance under animation. The compositor reported headless display
and window teardown diagnostics. All application logs were empty, and all
three clocks remained visible on the isolated display during sampling.

### Test setup

The comparison uses two fresh builds from the same Rust 1.101.0 toolchain,
lockfile and optimised Cargo profile inheriting `release`. The original uses
the Rust sources at `bef93c8`. The second changes tray delivery only. That
same executable ran twice, once with normal renderer selection and once
with `ICED_BACKEND=tiny-skia` in its process environment.

### How to interpret the comparison

- Use the original build in this comparison as the baseline. The installed
  process below had been running for hours and had pages in swap.
- An initial Cinnamon Wayland check ended when the desktop XWayland server
  aborted during a window readback check. The timing suggests a connection
  but does not establish the cause. That attempt contributed no measurements.
  The isolated timing runs counted window updates without reading pixels.
- The test compositor was headless labwc 0.9.3 with AMD Radeon Vega 10
  hardware acceleration, its own XWayland server, a private D-Bus session
  and a test StatusNotifier watcher. The harness excluded existing displays
  and checked that the new XWayland process used its private runtime directory.
  The installed desktop clock stayed running separately.
- Each test process had a disposable home and identical settings. The
  standard launcher selected XWayland. Each clock used a 180 × 180 px
  window, transparent theme, date on, seconds hidden, smoothing off,
  no reminders and a closed alarm panel.
- The harness ran one test process at a time after compilation ended.
  It allowed 34 seconds for startup retries, then measured three consecutive
  15-second windows. CPU is process CPU time divided by elapsed monotonic
  time, cross-checked against Linux user and system ticks. Memory figures
  are medians from one-second samples. They exclude compositor costs and
  dedicated GPU memory.
- The harness counted XDamage notifications separately after timing. They
  report changes to the window and can combine several draws. They do not
  measure frames presented on screen. The three windows per configuration
  share one process, so small differences may reflect ordinary variation.

## Smooth seconds on PIPIN

**Tiny Skia saved memory in both configurations.** With the 180 px
Transparent face it also used 12.3% less clock CPU than WGPU. With the
350 px Classic face it used 85.7% more. Both the size and theme changed
between pairs, so the test cannot isolate the effect of size alone.

| Face | Renderer | CPU (%) | 15 s CPU range (%) | RSS (MiB) | PSS (MiB) |
| --- | --- | ---: | ---: | ---: | ---: |
| 180 px Transparent | WGPU | 4.250 | 4.14–4.32 | 210.99 | 123.31 |
| 180 px Transparent | Tiny Skia | 3.726 | 3.65–3.77 | 19.29 | 14.49 |
| 350 px Classic | WGPU | 4.164 | 4.13–4.20 | 213.11 | 125.06 |
| 350 px Classic | Tiny Skia | 7.731 | 7.63–7.85 | 19.59 | 14.54 |

The clock saved 108.82 MiB and 110.51 MiB of proportional memory
respectively with Tiny Skia. Including the private XWayland server and
labwc compositor preserved the direction of both CPU comparisons.

| Face | Renderer | Combined CPU (%) | Combined PSS (MiB) |
| --- | --- | ---: | ---: |
| 180 px Transparent | WGPU | 5.83 | 204.62 |
| 180 px Transparent | Tiny Skia | 5.19 | 98.61 |
| 350 px Classic | WGPU | 5.76 | 207.44 |
| 350 px Classic | Tiny Skia | 9.43 | 98.99 |

Each run used the same release binary with both the tray and opacity
fixes. Each started a fresh private display, session bus and disposable
profile. The date and smooth second hand were visible, global opacity
was 100%, scale was 1× and no reminders or panels were active. WGPU ran
first at 180 px and Tiny Skia first at 350 px. The launcher selected
XWayland throughout. No recording or compilation ran during timing.

After a 34-second warm-up, each clock ran for one full 60-second sweep.
CPU is process time as a percentage of one core, checked against Linux
ticks. Memory figures are medians of 61 readings one second apart.
Combined PSS sums the three processes at each sample before taking the
median. These totals exclude the personal desktop and dedicated GPU
memory. Each configuration had one run with four consecutive intervals.

Both Tiny Skia runs logged one window hint warning at launch, over 34
seconds before sampling. The expected window type and all four states
were present during the 350 px run and on a separate 180 px relaunch.
All clocks stayed visible at the requested position, used no swap and
exited cleanly. A separate six-second check after timing counted 92
window updates for WGPU and 93 for Tiny Skia at both sizes.

## Hidden second hand on PIPIN

With **Smooth Seconds** on and **Show Seconds** off, clock CPU fell by
**92.2% with Tiny Skia** and **73.9% with WGPU**. Both renderers returned
to one window update per second. Memory changed little compared with the
cost of the renderer itself. Profiles with smoothing off already
used the one-second tick.

| Renderer | Build | CPU % | 15 s range | RSS MiB | PSS MiB | Updates / 6 s |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Tiny Skia | Before | 3.587 | 3.49–3.66 | 18.38 | 13.49 | 93 |
| Tiny Skia | After | 0.280 | 0.27–0.28 | 17.75 | 12.86 | 6 |
| WGPU | Before | 4.218 | 4.17–4.25 | 211.51 | 128.64 | 93 |
| WGPU | After | 1.102 | 1.07–1.15 | 208.93 | 126.25 | 6 |

The baseline matched the installed release and the sources at `c8fe121`.
The candidate changed the tick interval in the subscription. Each run used
the same 180 px Transparent face, date visible, full opacity and no reminders.
Each renderer used identical settings before and after. Tiny Skia ran
the baseline first and WGPU ran the candidate first.

One clock at a time ran on a private headless Wayland compositor with
its own XWayland server, session bus, tray and disposable home. After
34 seconds of startup time, each run measured 45 seconds of process CPU
as a percentage of one core. Memory figures are medians of 46 readings,
one second apart. The three intervals per build are consecutive samples
of one process. Small memory differences may reflect run-to-run variation.

The update count comes from XDamage after timing. In both fixed builds,
showing seconds produced 61 updates over four seconds. Hiding the hand
again produced six updates over four seconds including the transition.
Smoothing stayed enabled across both changes and a clean quit. A separate
isolated check fired a fixed alarm and a timer once each within a second
of their targets with the hand hidden.

The Tiny Skia candidate logged one window hint warning at launch. The
clock stayed at its requested position throughout the timed run. A fresh
launch confirmed the window type and all four requested desktop states
after the normal retries.

## Side-by-side rendering on PIPIN

Both columns ran the same optimised tray-fixed executable with disposable
profiles, the standard XWayland launcher and a private headless Wayland
compositor at 1× scale. The left column used automatic selection (WGPU)
and the right used Tiny Skia. Each capture came from the private compositor
output, with both clocks visible together. The test used no X11 pixel reads.

- **Transparency.** On dark and light striped backgrounds, both 180 px
  Transparent faces preserved all 8,056 sampled pixels outside the rim per
  window. The same background colours showed through both dials. The small
  white date was faint on the light background with either renderer.
- **Text and edges.** The 180 px date and the twelve sampled numeral regions
  on the 350 px Classic face differed by at most one level per RGB channel
  out of 255. Nine text regions in Alarms & Timers matched exactly, including
  the title, field hints and a test reminder. Tiny Skia produced smoother
  edges on the rim, angled ticks and hands. Some panel borders also differed.
- **Motion.** After a 34-second warm-up, a lossless recording captured 1,109
  frames over 18.19 seconds with smooth seconds enabled. Tracking the red
  hand at both sizes gave 272 visible changes for WGPU and 271 for Tiny Skia.
  Both followed the intended 67 ms tick, sweeping about 6° per second.
  The 95th percentile gap was 82 ms in all four windows. No gap exceeded
  100 ms. This measures motion on the private output. The earlier CPU and
  memory comparison used an idle face with seconds hidden.

### Saved opacity at startup

Before the fix, both renderers ignored the saved 50% multiplier at launch. Four
250 px Classic clocks started with the same setting. In one clock per
renderer, changing opacity to 55% and back to 50% made the face visibly
translucent. The two untouched clocks kept the original brightness. All
four profiles still stored 50% on exit.

**Design review.** At `bef93c8`, startup used the base theme while live
changes applied the [opacity multiplier](../src/config.rs). Both paths in
[main.rs](../src/main.rs) now use [ClockFace::from_config](../src/clock_face/mod.rs).
Keeping the conversion in the face constructor removes duplicate setup
and lets a regression test check the initial face and hand colours without
starting a tray or display. The settings and alarm panels still use the
base theme.

**Relaunch check.** On each renderer, Settings changed a disposable
Classic clock from 55% to 50%. After Quit, a fresh process read the
same saved file. Its face fill matched the live adjustment on both
background colours, with about 45% effective opacity (90% theme fill
multiplied by 50%). The previous executable alongside it still drew
about 90% at the same saved setting.

## Renderer selection

The small Transparent face used less CPU and memory with Tiny Skia, so
PIPIN uses that preference in its local clock profile. New profiles and
existing profiles without a renderer entry keep Automatic. The
[Settings guide](user-guide.md#choose-a-renderer) covers switching.
The renderer choice is independent of the launcher's XWayland selection.

**Design review.** Keep window setup and the Settings message handler
in [main.rs](../src/main.rs). The [renderer module](../src/renderer.rs)
owns the saved names, fallback order and restart notice. Its tests exercise
those decisions without opening a window. Only startup sets the process
environment, before Iced or the tray starts. A launch override takes
precedence and leaves the stored preference intact.

The clock canvas identifies which renderer Iced actually provided. This
lets Settings report a fallback and keeps panel styling tied to the running
renderer while a change is pending. Tiny Skia in Iced 0.14 draws the full
panel shadow even when only one button needs a redraw. The rest of the
panel darkened with each click in the isolated test. Skip panel shadows
on Tiny Skia and keep the existing borders. WGPU keeps its shadows.

**Regression check.** In an isolated PIPIN profile, switch from Automatic
to Tiny Skia, then WGPU, then Automatic. Quit and reopen after each change.
Compare the Settings heading with the process's Vulkan mappings and GPU
device handles. An explicit WGPU launch override should leave the saved
Tiny Skia choice intact. On Tiny Skia, switching away and back three times
without quitting, then reducing and restoring opacity, produced an
identical Settings image to the initial capture.

## Original desktop clock

The existing Cinnamon XWayland process used a transparent 180 px face with
the date visible, seconds hidden and smoothing off. Two read-only samples
gave similar results.

| Window | CPU (% of one core) | RSS (MiB) | PSS (MiB) | Swap PSS (MiB) |
| --- | ---: | ---: | ---: | ---: |
| 60.80 s | 3.62 | 131.39 | 57.78 | 26.49 |
| 45.64 s | 3.51 | 131.39 | 57.78 | 26.49 |

RSS counts all resident pages mapped by the process. PSS divides shared
pages among their users. Swap PSS is separate. In a mapping snapshot,
graphics and driver paths accounted for **49.99 MiB of PSS** and 115.13 MiB
of RSS. The anonymous, heap and stack group accounted for 4.00 MiB of PSS.
These are approximate groupings by mapping path. They measure system memory
and cannot establish GPU memory use or the amount a switch would reclaim.
RSS was flat in both windows. A long-running leak would need a longer test.

Of the 26 threads, the main thread used 1.88% of a core and the
`[vkps] Update` thread used 0.88% in the second window. Reducing redraws
could save work on both. CPU time excludes the desktop compositor.

## Original Xvfb measurements

The automatic renderer used software graphics under Xvfb, with llvmpipe
threads present. Compare rows within each group. The driver path differs
from the hardware-accelerated XWayland tests above.

### Idle clock, no reminders

| Renderer | Tray | CPU (%) | RSS (MiB) | PSS (MiB) |
| --- | --- | ---: | ---: | ---: |
| Automatic | Available | 4.82 | 235.15 | 122.41 |
| Automatic | Unavailable | 1.51 | 232.46 | 120.04 |
| Tiny Skia | Available | 0.75 | 18.21 | 5.22 |
| Tiny Skia | Unavailable | 0.25 | 17.69 | 4.91 |

These earlier tests removed the whole tray integration by making the private
session bus unavailable. The XWayland comparison above keeps the tray active
throughout and measures the change in command delivery.

### Seconds and reminders, Tiny Skia with tray

| Panel closed | Active reminders | CPU (%) | RSS (MiB) | PSS (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Seconds hidden, smoothing off | 0 | 0.72 | 18.31 | 3.87 |
| Seconds hidden, smoothing on | 0 | 4.15 | 18.02 | 3.96 |
| Smooth seconds visible | 0 | 4.27 | 18.08 | 3.84 |
| Seconds hidden, smoothing off | 100 | 0.92 | 18.30 | 3.96 |
| Smooth seconds visible | 100 | 7.22 | 17.92 | 3.94 |

### Extra windows, Tiny Skia with tray

| Window state | Active reminders | CPU (%) | RSS (MiB) | PSS (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Alarm panel, smoothing off | 0 | 0.90 | 19.45 | 5.83 |
| Alarm panel, smoothing off | 100 | 3.19 | 24.55 | 10.69 |
| Alarm panel, smooth seconds visible | 100 | 13.21 | 24.48 | 10.53 |
| No popup, smooth seconds visible | 1 | 4.49 | 18.11 | 5.06 |
| Hover popup, smooth seconds visible | 1 | 5.93 | 18.68 | 5.22 |

## Findings and follow-up

1. **Tray polling removed.** In 15 seconds, the original instrumented build
   counted 100 polls, 15 ticks and 110 canvas draws. Without the tray it
   counted 15 ticks and 15 draws. Both had 15 face cache misses. The
   [tray](../src/tray.rs) now wakes one [Iced task](../src/main.rs) on a
   command or disconnection.
   The task drains queued commands in order and ends on Quit or disconnect.
   The [platform design](platform-boundary-design.md#in-trayrs) records
   the ownership and testing decisions.
2. **Fast tick limited to visible smooth seconds.** The
   [subscription](../src/main.rs) now requests a frame every 67 ms only
   when both `smooth_seconds` and `show_seconds` are enabled. Only the
   [sweeping hand](../src/clock_face/drawing.rs) uses fractional seconds.
   Hiding it keeps the one-second tick and the saved smoothing preference.
   **Design review.** Keep the interval decision beside the subscriptions
   in `main.rs`. A pure helper lets the test cover all four combinations
   without a desktop, tray or alarm store. The alarm and monitor checks
   retain their existing code paths.
3. **Renderer selection implemented.** WGPU used less CPU for the animated
   Classic face at 350 px. Compare sizes within each theme, repeat with
   fractional scaling and check hover and monitor hotplug before considering
   a change to the default for all profiles.
4. **Separate animation from alarm work.** With ten reminders, 225 smooth
   ticks in 15 seconds produced 225 active-list rebuilds and 225 face cache
   misses. [Tick handling](../src/main.rs) checks deadlines, rebuilds the
   face list and checks restart recovery every frame. The
   [manager](../src/alarm/manager.rs) scans and sorts, while
   [item construction](../src/alarm/mod.rs) copies text and reads the clock
   for each countdown. Track the next deadline separately, refresh displayed
   time once per second from one timestamp and update ordering on mutations
   or firing. The [overlay](../src/clock_face/overlay.rs) shows at most two
   summary lines. Defer extra formatting to hover. Preserve firing precision,
   pause, resume, recurrence, clock changes and 30-second recovery snapshots.
5. **Separate static dial geometry from hands and overlay.** The
   [face cache](../src/clock_face/mod.rs) combines marks, numerals, date and
   hands. Both tick and item updates clear it before drawing. These clears
   can coalesce. Cache the dial until the date, theme, size or scale changes.
   Avoid allocating an overlay frame when empty. Measure the added cache
   memory alongside any CPU benefit and check layer order at midnight.
6. **Update popup geometry only when it changes.** One 15-second hover
   trace showed 224 ticks, 224 move/resize pairs, 232 monitor queries and
   448 work-area queries. [Popup placement](../src/main.rs) calls
   [Linux display helpers](../src/platform/linux.rs) that open X connections.
   Reuse placement until the anchor, content size, scale or monitors change.
   Keep the startup retries, drag handling and two-second recovery check.
7. **Reduce alarm panel rebuilds for large lists.** With ten reminders and
   smoothing, the [panel](../src/alarm_panel.rs) was built 326 times in
   15 seconds. It collects four lists and creates rows outside the viewport.
   Partition rows once and reuse unchanged content. Reassess after steps 1
   and 4 before adding viewport-based rendering. Verify scrolling, keyboard
   focus and actions in the Running, Paused and Done sections.

### Repeating timers after sleep

The old clock advanced one interval at a time. In an isolated PIPIN test,
a due zero-second timer blocked the first tick and a valid alarm in the
same file. The test stopped the old code after one second.

The [interval calculation](../src/alarm/interval.rs) now counts whole
periods from the scheduled time and selects the first deadline strictly
after the current time. A late timer alerts once and stays on schedule.
For example, a ten-second timer due at 12:00:00 and checked at 12:00:35
alerts once and is next due at 12:00:40. Calendar alarms still use local
clock time.

Zero and out-of-range intervals stay paused and editable. With the same
test file, the valid alarm fired once on the first tick. Neither reminder
fired on the next tick or after reloading. Regression tests cover exact
and fractional deadlines, a gap of 5,000,000,003 seconds, invalid recovery
values, bulk resume and repair through the timer form.

## Original measurements and follow-up method

- The running executable matched the local release binary byte for byte.
  Sample Linux process user and system ticks over monotonic elapsed time.
  100% represents one logical CPU. Read median RSS and PSS from
  `/proc/<pid>/smaps_rollup` at one-second intervals.
- Use a private home, XDG directories, Xvfb display and session bus per
  process. Match the face settings above, vary only the listed options and
  seed future one-shot reminders. Open the panel via the private tray and
  verify the panel and hover windows in the X11 window tree.
- Allow over 32 seconds for startup retries. Measure idle cases for 24 s,
  animation for 25 s and extra windows for 20 s. Some cases ran concurrently.
  These short comparisons indicate priorities on one machine. They provide
  no confidence intervals or Windows performance measurements.
- Use a separately instrumented debug copy for call counts only. Repeat
  each candidate change against the release baseline one at a time, alternating
  order over several runs. Include a long idle run and repeated panel cycles.
  Record CPU, PSS, redraws, alarm timing and any user-visible regressions.
