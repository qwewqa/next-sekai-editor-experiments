/** The default BPM group before Detect BPM joined it. */
const formerBpmGroup = ['timeScale', 'bpm']

/**
 * Adds Detect BPM to an unmodified default BPM toolbar group so BPM stays its visible face.
 * Customised toolbars, or ones that already hold the command, are left as they are.
 */
export const insertDetectBpm = (groups: unknown[][]): unknown[][] => {
    if (groups.some((group) => group.includes('detectBpm'))) return groups
    const index = groups.findIndex(
        (group) =>
            group.length === formerBpmGroup.length &&
            group.every((name, at) => name === formerBpmGroup[at]),
    )
    if (index === -1) return groups
    return groups.map((group, i) => (i === index ? ['detectBpm', ...group] : group))
}
