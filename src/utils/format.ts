import { formatNumber } from './formatNumber'

export const formatIntegerTime = (time: number) =>
    `${`${Math.floor(time / 60)}`.padStart(2, '0')}:${`${time % 60}`.padStart(2, '0')}`

// Rounds to the shown millisecond first, so 59.9996 carries to 01:00.000.
export const formatTime = (time: number) => {
    if (!Number.isFinite(time)) return '00:00.000'
    // The same fractional beat can land just below a half-millisecond tie.
    const ms = Math.round(Math.abs(time) * 1000 + 1e-9)
    const sign = time < 0 && ms > 0 ? '-' : ''
    return `${sign}${`${Math.floor(ms / 60000)}`.padStart(2, '0')}:${((ms % 60000) / 1000).toFixed(3).padStart(6, '0')}`
}

// As Properties shows numbers.
export const formatBpm = (value: number) => formatNumber(value)

export const formatTimeScale = (value: number, skip: number) => {
    let text = `${formatNumber(value)}x`

    if (skip) {
        if (skip > 0) text += '+'
        text += formatNumber(skip)
    }

    return text
}
