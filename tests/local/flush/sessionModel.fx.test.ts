import { defineModelTests } from './sessionModel'

// When IndexedDB ignores durability, power loss can undo strict commits too.
defineModelTests(true)
