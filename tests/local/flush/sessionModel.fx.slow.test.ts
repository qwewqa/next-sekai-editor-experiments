import { defineModelTests } from './sessionModel'

// Full randomized multi-seed fuzz runs for `loseCommits` (`npm run test:full` / CI).
defineModelTests(true, 'slow')
