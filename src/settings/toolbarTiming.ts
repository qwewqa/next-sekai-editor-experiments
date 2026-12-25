/** The default BPM group before Timing Editor joined it. */
const formerBpmGroup = ['timeScale', 'bpm']

/**
 * Adds Timing Editor to an unmodified default BPM toolbar group so BPM stays its visible face.
 * Customised toolbars, or ones that already hold the command, are left as they are.
 */
export const insertTiming = (groups: unknown[][]): unknown[][] => {
    if (groups.some((group) => group.includes('timing'))) return groups
    const index = groups.findIndex(
        (group) =>
            group.length === formerBpmGroup.length &&
            group.every((name, at) => name === formerBpmGroup[at]),
    )
    if (index === -1) return groups
    return groups.map((group, i) => (i === index ? ['timing', ...group] : group))
}
