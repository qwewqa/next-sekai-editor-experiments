import type { GroupId } from './chart/groups'
import {
    createPlayerAudio,
    scheduleActivePlayerAudio,
    type ActivePlayerAudio,
    type PlayerAudio,
} from './playerAudio'
import type { HideChange } from './playerSections'
import {
    planHits,
    planHolds,
    type SoundClip,
    type SoundEvent,
    type SoundPlanState,
} from './playerSounds'
import type { State } from './state'
import type { Bgm } from './state/bgm'
import { createSlideInfoLookup } from './state/entities/slides/lookup'
import { isSameTempo, timeToBeat } from './state/integrals/bpms'
import { beatToKey, cullGrids } from './state/store/grid'

// Keep enough audio queued to survive a slow editor frame without delaying play.
const lookAhead = 0.75

export const createSoundScheduler = ({
    context,
    source,
    sfx,
    volumes,
    start,
}: {
    context: AudioContext
    source: () => Pick<State, 'store' | 'bpms'>
    sfx: Partial<Record<SoundClip, AudioBuffer>>
    volumes: { bgm: () => number; sfx: () => number }
    start: { time: number; contextTime: number; speed: number }
}) => {
    let scheduledUntil: number | undefined
    let scheduled: ReturnType<typeof source> | undefined
    let song: Pick<Bgm, 'buffer' | 'offset'> | undefined
    let continuation: SoundPlanState = { lastSfx: {} }
    const bgmNodes = new Set<PlayerAudio>()
    const sfxNodes = new Set<PlayerAudio>()
    const queued = new Map<Extract<SoundEvent, { type: 'hit' }>, PlayerAudio>()
    const lastPlayed: SoundPlanState['lastSfx'] = {}
    const actives = {
        normalActive: new Set<ActivePlayerAudio>(),
        criticalActive: new Set<ActivePlayerAudio>(),
    }
    const holdGroups = Object.values(actives)
    const getSlideInfo = createSlideInfoLookup()
    let hideChanges: { grid: unknown; byGroup: Map<GroupId, HideChange[]> } | undefined
    const chartTime = (time: number) => (time - start.contextTime) * start.speed + start.time
    const audioTime = (time: number) => (time - start.time) / start.speed + start.contextTime

    return {
        // The song can finish decoding or change under Undo while the clock keeps running.
        syncBgm({ buffer, offset }: Bgm) {
            if (song && song.buffer === buffer && song.offset === offset) return
            song = { buffer, offset }
            stopNodes(bgmNodes)
            if (!buffer) return
            const when = Math.max(context.currentTime, start.contextTime)
            schedule(
                context,
                bgmNodes,
                buffer,
                volumes.bgm(),
                when,
                chartTime(when) + offset,
                start.speed,
                true,
            )
        },
        schedule() {
            const now = context.currentTime
            const chart = source()
            const { store, bpms } = chart
            // Edits share unchanged grids. A tap alone leaves a sounding hold intact.
            const holdsChanged =
                !!scheduled &&
                (!isSameTempo(scheduled.bpms, bpms) ||
                    scheduled.store.grid.connector !== store.grid.connector ||
                    scheduled.store.grid.timeScale !== store.grid.timeScale)
            const soundsChanged =
                holdsChanged || (!!scheduled && scheduled.store.grid.note !== store.grid.note)
            // Let hits finish and keep their spacing even if the clip has already ended.
            for (const [event, audio] of queued) {
                const when = audioTime(event.time)
                const cutoff = soundsChanged ? context.currentTime : now
                if (when < cutoff || (when === cutoff && context.state === 'running'))
                    lastPlayed[event.clip] = event.time
                else if (soundsChanged) audio.stop()
                else continue
                queued.delete(event)
            }
            if (soundsChanged) {
                if (holdsChanged) for (const nodes of holdGroups) stopNodes(nodes)
                scheduledUntil = undefined
                continuation = { lastSfx: lastPlayed }
            }
            scheduled = chart
            const from = Math.max(start.contextTime, scheduledUntil ?? start.contextTime, now)
            const to = Math.max(from, now + lookAhead)
            if (from === to) return
            const min = beatToKey(timeToBeat(bpms, chartTime(from)))
            const max = beatToKey(timeToBeat(bpms, chartTime(to)))
            const clips = Object.fromEntries(
                Object.entries(sfx).map(([clip, buffer]) => [clip, !!buffer]),
            )
            const window = { from: chartTime(from), to: chartTime(to) }
            const hits = planHits(
                {
                    notes: cullGrids([store.grid.note], min, max),
                    getInfo: (note) => {
                        const infos = store.slides.info.get(note.slideId)
                        if (!infos) throw new Error('Unexpected missing infos')
                        return getSlideInfo(infos).get(note)
                    },
                },
                bpms,
                clips,
                window,
                continuation,
            )
            // Queue each clip before planning the next. A speed change restarts without preroll.
            let hit = hits.next()
            for (; !hit.done; hit = hits.next()) {
                const event = hit.value
                const buffer = sfx[event.clip]
                if (!buffer) continue
                const when = audioTime(event.time)
                // The clock can advance during planning. Do not replay a hit that has passed.
                if (when < context.currentTime) continue
                queued.set(event, schedule(context, sfxNodes, buffer, volumes.sfx(), when))
            }
            const grid = store.grid.timeScale
            if (hideChanges?.grid !== grid) {
                const byGroup = new Map<GroupId, HideChange[]>()
                for (const timeScale of new Set([...grid.values()].flatMap((set) => [...set]))) {
                    let changes = byGroup.get(timeScale.groupId)
                    if (!changes) byGroup.set(timeScale.groupId, (changes = []))
                    changes.push({ beat: timeScale.beat, hideNotes: timeScale.hideNotes })
                }
                for (const changes of byGroup.values()) changes.sort((a, b) => a.beat - b.beat)
                hideChanges = { grid, byGroup }
            }
            const changesByGroup = hideChanges.byGroup
            const holds = planHolds(
                {
                    connectors: cullGrids([store.grid.connector], min, max),
                    getHideChanges: (group) => changesByGroup.get(group) ?? [],
                },
                bpms,
                clips,
                window,
                continuation,
            )
            for (const event of holds) {
                const buffer = sfx[event.clip]
                if (!buffer) continue
                // Playback can start inside a hold, after its original attack.
                const when = Math.max(from, audioTime(event.time))
                scheduleActivePlayerAudio(
                    context,
                    actives[event.clip],
                    buffer,
                    event.startBeat,
                    event.endBeat,
                    volumes.sfx(),
                    when,
                    audioTime(event.endTime),
                )
            }
            continuation = hit.value
            scheduledUntil = to
        },
        setBgmVolume(value: number) {
            for (const audio of bgmNodes) audio.setVolume(value)
        },
        setSfxVolume(value: number) {
            for (const audio of sfxNodes) audio.setVolume(value)
            for (const group of holdGroups) for (const audio of group) audio.setVolume(value)
        },
        stop(immediately: boolean) {
            queued.clear()
            stopNodes(bgmNodes, immediately)
            stopNodes(sfxNodes, immediately)
            for (const nodes of holdGroups) stopNodes(nodes, immediately)
        },
    }
}

const stopNodes = (nodes: Set<PlayerAudio>, immediately = false) => {
    for (const audio of nodes) {
        if (immediately) audio.stop()
        else audio.fadeOut()
    }
    // A fading hold would block its replacement.
    nodes.clear()
}

const schedule = (
    context: AudioContext,
    nodes: Set<PlayerAudio>,
    buffer: AudioBuffer,
    volume: number,
    when: number,
    offset = 0,
    speed = 1,
    fadeIn = false,
) => {
    const audio = createPlayerAudio(context, { buffer, playbackRate: speed }, volume, () =>
        nodes.delete(audio),
    )
    nodes.add(audio)
    const startTime = offset < 0 ? when - offset / speed : when
    if (fadeIn) audio.fadeIn(startTime)
    audio.start(startTime, Math.max(0, offset))
    return audio
}
