// Local changes refresh Recent Sessions at once, even while the list has focus.
// The caller need not load the list or the deletion code.

const listeners = new Set<() => void>()

export const onSessionsChanged = (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

export const sessionsChanged = () => {
    for (const listener of listeners) listener()
}
