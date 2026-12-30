import { computed, onScopeDispose, shallowRef, watch, type Ref } from 'vue'
import { detectTempo } from '../../tempoDetect/inference/client'
import { TempoDetectError, type InferenceProgress } from '../../tempoDetect/types'
import {
    buildCachedTimingModel,
    getCachedTimingModel,
    setCachedTimingModel,
} from './core/modelCache'

type AnalysisError = { readonly kind: 'load' | 'analyze'; readonly detail: string }

/** Detect, Fit and Show Model Outputs share one request and one result per audio buffer. */
export const useTimingAnalysis = (source: Readonly<Ref<AudioBuffer | undefined>>) => {
    const cachedModel = shallowRef(getCachedTimingModel(source.value))
    const progress = shallowRef<InferenceProgress>()
    const isDetecting = computed(() => !!progress.value)
    const detectError = shallowRef<AnalysisError>()
    let active: AbortController | undefined

    const cancelDetect = () => {
        active?.abort()
        active = undefined
        progress.value = undefined
    }

    onScopeDispose(cancelDetect)
    watch(source, (buffer) => {
        cancelDetect()
        cachedModel.value = getCachedTimingModel(buffer)
        detectError.value = undefined
    })

    const analyze = async () => {
        const buffer = source.value
        if (!buffer || active) return
        detectError.value = undefined
        if (cachedModel.value) return cachedModel.value

        const controller = new AbortController()
        const { signal } = controller
        active = controller
        progress.value = { phase: 'fetch' }
        const isCurrent = () => active === controller && source.value === buffer
        try {
            const output = await detectTempo(buffer, {
                signal,
                onProgress: (next) => {
                    if (isCurrent()) progress.value = next
                },
            })
            if (!isCurrent()) return
            const model = buildCachedTimingModel(output)
            setCachedTimingModel(buffer, model)
            cachedModel.value = model
            return model
        } catch (error) {
            if (!isCurrent() || (error instanceof TempoDetectError && error.code === 'aborted'))
                return
            const loadFailure =
                progress.value.phase === 'fetch' ||
                (error instanceof TempoDetectError &&
                    (error.code === 'offline' ||
                        error.code === 'fetchFailed' ||
                        error.code === 'corruptAsset'))
            detectError.value = {
                kind: loadFailure ? 'load' : 'analyze',
                detail: error instanceof Error ? error.message : String(error),
            }
        } finally {
            if (active === controller) {
                active = undefined
                progress.value = undefined
            }
        }
    }

    return { analyze, cachedModel, cancelDetect, detectError, isDetecting, progress }
}
