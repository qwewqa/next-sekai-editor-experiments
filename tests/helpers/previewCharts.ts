import { existsSync, readFileSync } from 'node:fs'
import { delimiter } from 'node:path'
import { parseLevelDataChart } from '../../src/chart/parse/levelData'
import { parseLevelData } from '../../src/levelData/parse'

// Only the local copy is optional. A missing fixture or a mistyped path
// in PREVIEW_CULL_CHARTS or PREVIEW_COMBO_CHARTS should fail the test.
const large = 'tests/fixtures/generated-large.json'
const local = ['test_level_data/coconut-next-sekai-24887.json'].filter(existsSync)
const paths = (list?: string) => list?.split(delimiter).filter(Boolean) ?? []

const extra = paths(process.env.PREVIEW_CULL_CHARTS)
export const editCharts = [large, ...extra]
export const cullCharts = [large, ...local, ...extra]
export const comboCharts = [large, ...local, ...paths(process.env.PREVIEW_COMBO_CHARTS)]

export const readPreviewChart = (path: string) =>
    parseLevelDataChart(parseLevelData(JSON.parse(readFileSync(path, 'utf8'))).entities)
