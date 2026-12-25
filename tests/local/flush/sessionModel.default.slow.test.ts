import { defineModelTests } from './sessionModel'

// Full randomized multi-seed fuzz runs for `loseRelaxed` (`npm run test:full` / CI).
defineModelTests(false, 'slow')
