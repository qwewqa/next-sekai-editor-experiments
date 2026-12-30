import { defineModelTests } from './sessionModel'

// Power loss can undo relaxed commits.
defineModelTests(false)
