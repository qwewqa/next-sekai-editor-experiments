import assert from 'node:assert/strict'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { LEVEL_FILE_MAX_BYTES } from '../../src/levelData/fileLimit'
import { inflateCapped, LevelFileTooLarge } from '../../src/levelData/gzip'

// A level file's gzip is inflated under the level file limit: a gzip bomb stops at the cap, and
// the refusal is its own error, never the not-JSON answer that falls through to the next format.

test('a gzip that inflates past the limit is refused as too large', () => {
    const bomb = gzipSync(new Uint8Array(LEVEL_FILE_MAX_BYTES + 1))
    assert.ok(bomb.length < 1024 * 1024)
    assert.throws(() => inflateCapped(bomb), LevelFileTooLarge)
})

test('a gzip within the limit inflates whole', () => {
    const text = new TextEncoder().encode('{"entities":[]}')
    const bytes = gzipSync(text)
    assert.deepEqual(inflateCapped(bytes), text)
    assert.deepEqual(inflateCapped(bytes, 15), text)
    assert.throws(() => inflateCapped(bytes, 14), LevelFileTooLarge)
})

test('a damaged gzip fails as itself, not as too large', () => {
    const bytes = gzipSync(new TextEncoder().encode('{"entities":[]}'))
    bytes.fill(0xff, 10, 14)
    assert.throws(
        () => inflateCapped(bytes.subarray(0, bytes.length - 6)),
        (error: unknown) => error instanceof Error && !(error instanceof LevelFileTooLarge),
    )
})
