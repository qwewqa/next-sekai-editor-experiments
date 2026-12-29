# Timing Editor and tempo detection

The [Timing Editor command](../src/editor/commands/timing/index.ts) edits a draft of the chart's BPM changes and BGM offset. Choosing **Confirm and Edit Timing** in BGM commits the song and offset first, so discarding the draft keeps them.

## Beats, seconds and locks

Each anchor sets a section's first beat, BPM and meter. The [inspector](../src/editor/timing/TimingInspector.vue) shows chart beat 0 as Beat 1 and the offset in milliseconds, while the chart stores seconds. A negative offset puts beat 0 before the audio starts. Conversions belong in [math.ts](../src/editor/timing/core/math.ts). Each section runs until the next anchor for `(nextBeat - beat) * 60 / bpm` seconds, so every later anchor's time depends on all earlier tempos. At 120 BPM and 100 ms offset, chart beat 4, shown as Beat 5, falls at 2.1 s.

Draft values keep full double precision. Manual input accepts BPM from 1 to 10,000, positive meter up to 100,000 and chart beat above 0 up to 100,000 (Beat 1 is read-only on the first marker), with `.` or `,` as the decimal separator. **Beat Time** also accepts decimal seconds, `mm:ss.mmm` and `hh:mm:ss.mmm`. Distinct markers stay at least 1/48 beat and 1 ms apart.

The dialog opens at the chart cursor plus the offset, or the view center when the cursor is offscreen. If that time is at or past the audio end, it falls back to the offset. The result is clamped to the audio range and selects the section there. Clicks start on, speed starts at 1x, loop starts off and Snap starts on at **1 Beat**. Detect and Fit leave Snap unchanged.

**Lock Later Sections** governs only later section markers. **Times** is the default before placing notes or events so refining an earlier tempo keeps later markers at their audio times. With a chart at 0 ms and 120 BPM plus a second section at chart beat 8 (4 s), halving the first tempo to 60 BPM places the second marker as follows.

| Choice | Second marker | Default |
| --- | --- | --- |
| Beats | Chart beat 8 at 8 s | Charts with notes or events |
| Times | Chart beat 4 at 4 s | Charts without notes or events |

Notes, time scales and event joints always keep their chart beats. Under **Times**, changing a later marker's beat leaves authored objects on their old beats, so they can shift in playback time or cross into another section. **Offset** shifts every section in both modes. **Fit** follows **Lock Later Sections** and updates its preview when you switch between **Times** and **Beats** (the lock control is disabled during Fit only when no later section follows). **Use** on a Detect suggestion always keeps later sections at their audio times, with the lock control disabled on **Times** during preview. Scaling under **Whole Song** also keeps every section at its audio time.

## Editing sections and Start Bar

[TimingTimelineCanvas.vue](../src/editor/timing/TimingTimelineCanvas.vue) computes each drag from its starting draft so pointer events do not accumulate rounding error, and [draft.ts](../src/editor/timing/core/draft.ts) runs the same edits for fields and buttons. Manual edits keep exact typed or computed BPMs and never insert transition sections. Adding a marker or shifting **Offset** preserves provisional short sections (`draft.bridges`). Other manual edits to existing sections turn all markers into ordinary sections.

- Dragging or nudging the first marker edits **Offset** and shifts the whole chart. On touchscreens, a marker moves by dragging its label or handle once selected.
- Dragging a later marker changes its beat while keeping both tempos. Editing **Beat Time**, stepping it with arrow keys or nudging a later marker with the millisecond buttons (-1 and +1 ms, plus -10 and +10 ms in wide layouts) or `,` and `.` (1 ms, or 10 ms with Shift) keeps the beat and adjusts the preceding BPM. Under **Times**, the selected BPM also adjusts to keep the next marker at the same audio time. On commit, the status line shows the updated BPMs.
- **Align to Whole Beat** (under `Section N` in More Actions and the section flag's context menu) keeps a later marker's exact audio time and moves it to the nearest whole beat by adjusting only the preceding BPM. It is disabled on the first marker, on an already whole beat or when the closest whole beat is unavailable (on an exact half beat, it falls back to the lower beat when the upper one is unavailable). Under **Beats**, later markers keep their beats and shift in time. Under **Times**, later markers shift in beats and keep their audio times. Notes and events always keep their chart beats. Before selection, the menu item previews the target beat, preceding BPM and any shifts to later sections, notes or events. Placing a marker before the target beat limits the BPM change to the preceding beat or bar (for example, adding a section at chart beat 7 leaves a one-beat span to align 8.2 to 8).
- Dragging a barline changes BPM. **Align Bar** moves the nearest barline by shifting its section start at the same BPM. If a short last bar ends at a closer next marker, that marker moves and the preceding BPM changes. Under **Times**, later markers keep their start times.
- **Add** inserts a section at the enclosing tempo and meter. **Start Bar** resets the downbeat accent without moving notes, events or later sections in time.

With Snap on, **Start Bar** refuses positions within 50 ms of an existing barline or section boundary. That tolerance is capped at half the finest snap division. The cap is 1/16 beat for meters of 1 or more, and meter divided by 16 below 1 beat. A detected beat a few milliseconds past a barline would otherwise add a tiny extra bar when **Align Bar** was meant. Turning Snap off, or holding Alt when opening the waveform menu, uses the exact position.

On a chart without notes or events, **Start Bar** shifts **Offset** when the target falls in the first section within one bar of beat 0 or the audio start, whichever is later. At 120 BPM with meter 4 and Offset at 8,500 ms, **Start Bar** at 9 s moves Offset to 7,000 ms so beat 4 lands at 9 s with room for a pickup. **Add** inserts a section there while keeping Offset at 8,500 ms.

In the first bar of a later section sharing the preceding BPM and meter, **Start Bar** moves that marker only when the preceding grid already supplies the same beats. Integer meters require a whole-beat span from the preceding marker. Fractional meters require a whole-bar span because they restart the pulse at each bar. Suppose a track at 120 BPM with meter 4 breaks and restarts half a beat off the old grid at beat 34.5, and you choose **Start Bar** at beat 36.5. Because the grid from beat 0 misses 34.5 and 35.5, **Start Bar** adds a marker at 36.5 and keeps 34.5 so the pickup after the break stays on beat. A marker on whole beat 3 followed by **Start Bar** at beat 5 moves the marker to beat 5.

[TimingEditorModal.vue](../src/editor/timing/TimingEditorModal.vue) keeps a draft-only undo stack. During a timeline drag, Undo or Redo cancels the drag without changing draft history. Otherwise Undo cancels a preview or reverts an invalid field before undoing an edit. Reversing a nudge or time edit snaps floating-point drift back to the initial anchor values. [Apply](../src/editor/commands/timing/applyTiming.ts) writes one [History operation](history-format.md#4-operations), keeps the full stack of BPM changes at each beat in order wherever the effective tempo and meter stayed unchanged, and writes `nse.header.set` without changing selection when only Offset changed.

## Grid, snapping and playback

Meter sets the number of beats per bar, independent of note value, and accepts positive decimals such as 3.5 (time-signature strings such as `7/8` are rejected). The [grid](rendering.md#timing-editor), [snapping](../src/editor/timing/core/snap.ts) and [clicks](../src/timingClicks.ts) restart at each bar, placing clicks for meter 3.5 at beats 0, 1, 2, 3, 3.5, 4.5 and so on. For very short meters below 1 beat, clicks skip bars as needed so consecutive clicks stay playable even at 0.5x speed.

- **Grid** snaps within 50 ms to the chosen division at any zoom for non-drag placement, and to visible divisions only during drags. Dragging a later marker extends the preceding grid. The first marker and barlines move the grid itself and ignore Grid snap.
- **Detected Beats** snaps within 100 ms to detected beats, including for the first marker and barlines.
- Drags cap snap reach at 5 px for mouse and 8 px for touch or pen, and never pull backward across the drag start. Holding Alt bypasses snapping during a drag or when opening the waveform menu.

Ticks below the spectrum mark detected beats after Detect or Fit. J and K step to the previous or next tick while paused or playing. While paused, picking a tick or stepping with J or K targets that exact beat for Add and Start Bar even with Grid snap on. Seeking elsewhere or resuming playback clears that target.

The waveform menu groups actions by target time. **Set Offset** uses that time, including an exact barline or detected beat. **Add** and **Start Bar** in the menu do not seek to the target beat. The playhead can still follow the selected marker if **Start Bar** moves it. While paused, the same actions at the playhead and double-clicking the waveform seek to the target beat.

When paused within 1 ms of the selected marker, the playhead follows it through a nudge, drag, field edit, Undo, Redo, Fit or **Cancel** after Fit. On the first marker, Fit leaves the playhead in place as a lead-in when the proposed start is later. An active loop or a selected tick keeps its audio position. **Replace All Timing** and automatic replacement from **Detect** keep a paused cue unless it was following the offset. Each marker after the offset gets a fresh ID, even on a second use of the same Detect result.

If an active loop ends at or before the later of the old and proposed starts, or begins at or after the proposed end, Fit clears the loop and seeks to the proposed start. Otherwise the loop stays active, and if the playhead is at or past the proposed end, Fit seeks to the loop start.

Without a loop, Fit keeps any lead-in before the first marker. When opening a preview at a later marker, Fit keeps up to one bar before the original start at the previous section's BPM and meter, clamped to 1 to 4 s. If the playhead is earlier, Fit seeks to the proposed start. Adjusting the preview does not repeat this check. At or past the proposed end, Fit always seeks to the proposed start unless a loop is active.

Loops include their start and exclude their end, keep audio times across grid edits, update playback on handle release and clear when seeking outside. The Loop button selects up to two bars from the current barline. For clicks under 20 ms apart in playback time, [timingClicks.ts](../src/timingClicks.ts) prefers section start over barline over beat, looking across scheduling windows and loop wraps so a short bar cannot mask the next accent. Tap in [tapTempo.ts](../src/editor/timing/core/tapTempo.ts) and [player.ts](../src/player.ts) compensates for delay between press and handler, selects the playing section on the first tap during playback and measures elapsed audio time across loops.

## Detect, Fit and warnings

The web build downloads the [model](../public/tempo-detect/) on first use into Cache Storage, and the [native build](../scripts/build-native.mjs) includes it. Audio stays on the device. [useTimingAnalysis.ts](../src/editor/timing/useTimingAnalysis.ts) handles cancellation, and Detect and Fit share one [result cached per decoded AudioBuffer](../src/editor/timing/core/modelCache.ts).

1. [client.ts](../src/tempoDetect/inference/client.ts) gives each request its own worker so cancellation stops inference. [pcm.ts](../src/tempoDetect/inference/pcm.ts) mixes in blocks with `copyFromChannel` because `getChannelData` after playback starts in Firefox can copy the whole buffer.
2. [detect.worker.ts](../src/tempoDetect/inference/detect.worker.ts) tries WebGL 2 first and falls back to WebAssembly, waiting on a GPU fence before `readPixels` so readback does not stall playback.
3. [The reader](../src/tempoDetect/reader/decode.ts) decodes 50 fps scores into beats, downbeats and sections. Parity with the reference fixtures depends on keeping tied peaks in input order and preserving floating-point sum order. Tempo scores downsample to 12.5 Hz afterwards.
4. [chartMapper.ts](../src/tempoDetect/reader/chartMapper.ts) rounds section BPMs to three decimal places, advances exact joins using the rounded tempo so later boundaries stay on grid, and keeps timed joins at their detected times. A pickup after a change takes two markers, one at the change and one at the first full bar, unless the preceding grid already hits its beats. [alignment.ts](../src/editor/timing/core/alignment.ts) turns those events into chart sections.

### Whole-beat alignment

New markers from **Detect** (`connectSections`), **Use** (`completePlan`) and **Fit** (`planFit`) land on whole beats. **Detect** keeps each placed event's audio time. **Use** keeps later markers at their audio times and can adjust the first section's offset. **Fit** can adjust the selected section's start and follows **Lock Later Sections**. If a change would violate the spacing or tempo limits, Detect skips it, Use omits the suggestion and Fit stops without a preview.

When the preceding tempo misses the next marker's beat at its audio time, `join` adds a short section with the tempo needed to reach that time. By default the adjustment covers one beat. For meters above 1, it can start on a whole-beat barline within four bars to preserve the accent pattern, provided the final pulse shifts by at most 20 ms. For example, two bars of 3.5 beats span seven beats. During a break, the adjustment can start at the last detected beat within the final bar. For a single beat, **Detect** adjusts the section's BPM directly.

Short sections from whole-song **Detect**, **Replace All Timing**, **Use** and **Fit** remain provisional (`draft.bridges`) in the open draft. The preview shows how many short sections it creates or recomputes. Under **Times**, **Fit** includes a following provisional section when estimating and checking the tempo. Under **Beats**, later markers keep their beats. When **Fit** moves the selected marker, it can also replace a provisional section immediately before that marker. Accepting a change to the provisional section itself makes it an ordinary section. **Apply** saves the timing without these IDs. All sections are ordinary on reopening.

For example, a draft starts at 100 BPM and the song changes from 120 to 150 BPM at 8 s. Accepting 150 BPM first adds a short section. Fitting the opening under **Times** or accepting 120 BPM removes that section and puts the change at chart beat 16, still at 8 s.

When **Use** or **Fit** preserves later times, markers on whole beats stay on whole beats. If the next marker is fractional, it keeps its subdivision unless the updated section puts it directly on a whole beat. In that case, consecutive fractional markers shift together to keep their spacing until the next whole-beat marker. Recalculating a provisional section can change that spacing. Once a whole-beat shift works at a later marker, all further sections shift by the same number of beats.

Before adding a short section, `suggestedBpm` can adjust the proposed BPM by up to 2% within the valid BPM range. Under **Times**, **Fit** can bring the next marker to a whole beat if the difference is within 20 ms, capped at a tenth of the section span and a quarter of a beat (or a quarter of the meter below 1). When the BPM and start time stay the same, **Fit** keeps the draft unchanged so an existing adjustment is not rebuilt with different rounding. Scaling a fitted preview keeps the chosen BPM exact. **Use** counts whole beats between the two times independently of earlier beat positions. It allows a 10 ms adjustment for an adjacent marker within 50 ms of the next detected change. If the times already coincide, **Use** keeps the detected BPM.

### Detect, Fit and previews

Before a chart has notes or events, Detect suggestions, Fit and preview warnings treat an opening tempo of 60 BPM as unset, even when the offset, meter or later markers are already set.

Detect and Fit use the same cached model differently in [modelAssist.ts](../src/editor/timing/core/modelAssist.ts). **Detect** maps the whole song from `result.sections`. On a blank chart with a single section at 60 BPM, meter 4 and 0 ms offset with no notes or events, or on an unchanged previous detection, a non-fallback Detect replaces the draft unless edits, drags, held edits or the waveform or More Actions menus intervened. Otherwise it offers per-section **Suggestions** and **Replace All Timing**. **Replace All Timing** applies the full detected map including dismissed suggestions.

**Detect** compares tempos across sections. It uses the same [coverage check](../src/tempoDetect/reader/fit.ts) as **Fit**. At least 75% of the beats on the grid must match detected peaks, and at least 75% of the peaks must match beats. If a section falls short, [fitSection](../src/tempoDetect/reader/segment.ts) also checks the first and last 8 or 16 peaks. A pulse from a shorter run must pass the same check. A new fit must lower the cost over the whole section without losing peaks or reducing coverage. Merge checks still use `fitGrown`.

For a pulse of at least 50 BPM that passes the check, [levelPathDp](../src/tempoDetect/reader/tempo.ts) limits the scores for double and quadruple tempo to the score of that pulse. A faster grid can still fit neighboring sections better. If bar starts are about two pulses apart, all rates keep their full scores. Those two pulses could be four beats at twice the tempo.

**Fit** ignores the whole-song split and fits the local pulse from cached beat and bar peaks starting at the selected marker. It grows by doubling from the first steady run of 8 peaks, retrying from scratch at 16 peaks in integer meters when uneven, so you can fit one tempo change before marking the next. It also checks the whole section when that opening run fails, or on the first section whenever the opening BPM is unset or an entered BPM does not match the opening pulse. When a later section still has the previous BPM, Fit also considers the measured tempo below 50 or above 240 BPM.

Fit and Detect keep existing timing where possible.

- In the first section, Fit always ignores offset shifts under 0.5 ms and rounds larger shifts to whole milliseconds. At 0 ms offset on an empty chart, it aligns to the nearest confirmed downbeat at or below 150 ms, counting back whole bars for a pickup. With a nonzero offset or chart content, it keeps the chosen beat phase in integer meters, while fractional meters still align to the nearest confirmed downbeat without the 150 ms cap.
- In a later section, Fit leaves a marker within 50 ms of an estimated beat alone. Between 50 ms and `min(100 ms, pulse / 3)`, it previews moving the marker and shows old and new times. When a preceding whole beat falls within 20 ms of that beat and within 100 ms of the original marker, Fit moves the marker to that whole beat. Otherwise it keeps the marker's beat with a short transition section before it when possible, adjusts the preceding BPM directly if the preceding section is two beats or less, or stops without a preview. Beyond both that reach and the match tolerance `max(50 ms, 15% of beat interval)`, Fit stops without a preview.
- When a refit drops below 75% coverage (including a following provisional section under **Times**) on a section with an entered BPM, Fit reverts to that BPM if the draft already reaches 75%, or if the draft matches better when the opening pulse disagreed.
- For a Detect suggestion, the timing matches if the detected or adjusted BPM differs by at most 0.05% and the combined shift at the end of the overlap is at most 50 ms. The overlap ends at the next draft or detected change, whichever comes first, or at the end of the analysis. This check skips provisional sections in the draft. The opening offset must also agree within 20 ms (one model frame) on a chart without notes or events, or 50 ms otherwise.
- Detect suggestions never replace a fractional meter, keep an integer meter unless a majority of measured downbeats confirm another, and keep a matching section's offset and tempo when only the meter changes.

Previews drive the waveform, inspector and clicks from `previewDraft` while the list keeps existing sections. During a suggestion preview, the stepper arrows in compact layouts and Up/Down step through suggestions and return to sections on **Use** or **Cancel**. **Cancel** beside **Use** or **Use Fit** leaves the preview. The × on a suggestion row dismisses that suggestion. Clicking a section row leaves the preview, and clicking a waveform label seeks inside it. An unchanged Fit shows **No change** and keeps fields editable.

### Warnings and troubleshooting

A shift warning compares note and event times against the opening chart and appears for shifts above 0.5 ms. Each preview can also show one [timing warning](../src/editor/timing/status.ts). Fit checks for sparse matches first, then off-phase downbeats, then an empty section with no clicks or detected beats. Fewer than 75% of `max(clicks, peaks)` matching one to one within `min(50 ms, quarter-beat)` counts as sparse. An empty section gets the weak-section warning.

Both previews then check for weak regions covering at least half the section, a BPM ratio of 1.8 or more from a non-default tempo and an offset shift of at least half a beat if the draft had content or a nonzero offset. A changed Fit with one to three matches and no warning shows the count. Even a half- or double-tempo grid can match every click.

- **Half or double tempo.** **0.5× BPM** and **2× BPM** in More Actions (or a section flag's context menu) halve or double the tempo. During a Fit preview, each recalculates the preview from the draft at half or double the fitted BPM, keeps the proposed start time and holds that exact BPM if the lock changes. **Fit** stays disabled while any preview is active. To refit around the scaled tempo, choose **Use Fit** first. After a large tempo jump, entering or tapping an approximate BPM before Fit helps select the right tempo level.
- **Wrong accent or meter.** Auditioning a Detect suggestion for the first section before **Use** helps catch pickups, and off-phase accents can be checked by ear before **Start Bar**. Weak downbeats default to meter 4. Because meter counts beats per bar independent of note value, a 6/8 passage can use meter 2 at the dotted-quarter tempo (such as 80 BPM), meter 3 at 120 BPM or meter 6 at 240 BPM. Entering a meter of 3 or more that is a multiple of 1.5 along with an approximate BPM lets Fit match two pulses to three chart beats.
- **Unclear audio.** Detect and Fit stop when `result.fallback?.reason` is `silent` or `short_audio`, and on `few_beats` when fewer than two peaks are present. Striped passages and pauses need checking by ear.

## Checks

```sh
npm test -- tests/editor/timingCore.test.ts tests/editor/timingCanvas.test.ts tests/editor/timingAudio.test.ts tests/editor/timingApply.test.ts
npm test -- tests/editor/tempoDetectReader.test.ts tests/editor/tempoDetectMapper.test.ts tests/editor/tempoDetectInference.test.ts
npx playwright test tests/browser/timingEditor.spec.ts tests/browser/timingDetectInference.spec.ts --project=chromium
```

- For a wrong BPM, compare [reader tests](../tests/editor/tempoDetectReader.test.ts) with the [reference fixtures](../tests/fixtures/tempoDetect/reader-v2-parity-fixtures.json.gz). Those fixtures cover eight synthetic cases at `1e-9` absolute tolerance. For a right time on the wrong beat, reproduce the join with [tempoFixture.ts](../tests/helpers/tempoFixture.ts) in [mapper tests](../tests/editor/tempoDetectMapper.test.ts).
- [`openTimingWithSong(page)`](../tests/browser/timingFixture.ts) loads test pulses into a chart with notes. Pass `{ blank: true, analysis: 'steady' }` for automatic timing. With `{ analysis: { stepBpm: 150 } }`, only the cached Detect map changes tempo at 6 s while audio and Fit peaks stay at 120 BPM. Omit `analysis` to exercise the worker.
- For a load failure, check status details, [manifest.ts](../src/tempoDetect/inference/manifest.ts), [tempoDetectInference.test.ts](../tests/editor/tempoDetectInference.test.ts) and the [license notice](../src/tempoDetect/LICENSE.txt).

Measure from pressing Detect until the draft, suggestions or final status appear. The worker's `elapsedMs` includes fetching and unpacking the model, and excludes worker startup, audio copying and rendering. Record browser, backend, sample rate and duration. Test the cold download in a fresh browser context, reload on the same origin for [Cache Storage](../src/tempoDetect/inference/fetchAssets.ts) and rerun on the same buffer for the in-memory cache. Measure stationary and moving playback separately as described in [Performance testing](performance-testing.md).
