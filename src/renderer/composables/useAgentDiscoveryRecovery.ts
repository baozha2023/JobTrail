import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AgentMessage } from '../../shared/types'
import {
  discoveryToolRunId,
  needsHumanAction,
  platformSchema,
  readToolObject,
  type HumanActionState,
  type JobPlatform,
  type PlatformStatus,
  type SearchRun,
  type DiscoveryRecoveryTarget,
  type DiscoverySearchRecoveryTarget,
} from '../../shared/job-discovery'
import { useDiscoveryRecovery } from './useDiscoveryRecovery'
import { errorCode, getErrorMessage } from '../utils/errors'
import { reportRendererFault } from '../diagnostics'

export type AgentDiscoveryRecoveryCard = DiscoveryRecoveryTarget & {
  state: HumanActionState
  key: string
}

type ToolPosition = { messageId: string; index: number }
function rememberContext<K>(contexts: Map<K, ToolPosition>, key: K, position: ToolPosition) {
  // Anchor each recovery card to its first related tool, even after later replies.
  const existing = contexts.get(key)
  if (!existing || position.index < existing.index) contexts.set(key, position)
}

export function useAgentDiscoveryRecovery(
  props: {
    messages: AgentMessage[]
    conversationId: string | null
    enabled: boolean
  },
  recovered: (target: DiscoverySearchRecoveryTarget) => void,
) {
  const { t } = useI18n()
  const api = window.zhijiApi.discovery
  const runs = ref<Record<string, SearchRun>>({})
  const accountStates = ref<PlatformStatus[]>([])
  const jobPlatforms = reactive(new Map<string, JobPlatform>())
  const error = ref('')
  const pendingRecovery = shallowRef<DiscoverySearchRecoveryTarget | null>(null)
  const unavailableRuns = reactive(new Set<string>())
  let sequence = 0
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const contexts = computed(() => {
    const searches = new Map<string, ToolPosition>()
    const platforms = new Map<JobPlatform, ToolPosition>()
    const jobs = new Map<string, ToolPosition>()
    for (const [index, message] of props.messages.entries()) {
      if (message.role !== 'tool' || message.result === null) continue
      const position = { messageId: message.id, index }
      const { name } = message
      const id = discoveryToolRunId(message)
      if (id) {
        rememberContext(searches, id, position)
      } else if (name === 'get_discovered_job') {
        const item = readToolObject(message.result)?.item
        const args = readToolObject(message.args)
        const platform =
          item && typeof item === 'object' && 'platform' in item
            ? platformSchema.safeParse(item.platform).data
            : undefined
        if (platform) rememberContext(platforms, platform, position)
        else if (typeof args?.jobId === 'string' && args.jobId.length <= 100)
          rememberContext(jobs, args.jobId, position)
      } else if (name === 'get_job_platform_status') {
        const items = readToolObject(message.result)?.items
        for (const item of Array.isArray(items) ? items : []) {
          const platform = platformSchema.safeParse(item?.platform).data
          if (platform) rememberContext(platforms, platform, position)
        }
      }
    }
    return { searches, platforms, jobs }
  })

  const cardsByMessage = computed(() => {
    const cards = new Map<string, AgentDiscoveryRecoveryCard[]>()
    if (!props.enabled) return cards
    function addCard(messageId: string, card: AgentDiscoveryRecoveryCard): void {
      const group = cards.get(messageId)
      if (group) group.push(card)
      else cards.set(messageId, [card])
    }
    const covered = new Set<JobPlatform>()
    for (const [id, { messageId }] of contexts.value.searches) {
      if (unavailableRuns.has(id)) continue
      const run = runs.value[id]
      if (!run || run.state === 'cancelled' || run.state === 'interrupted') continue
      for (const source of run.sources) {
        if (!needsHumanAction(source.state)) continue
        covered.add(source.platform)
        addCard(messageId, {
          runId: id,
          platform: source.platform,
          state: source.state,
          key: id + source.platform,
        })
      }
    }
    const accounts = new Map(contexts.value.platforms)
    for (const [jobId, position] of contexts.value.jobs) {
      const platform = jobPlatforms.get(jobId)
      if (platform) rememberContext(accounts, platform, position)
    }
    for (const [platform, { messageId }] of accounts) {
      const account = accountStates.value.find((item) => item.platform === platform)
      if (!covered.has(platform) && account && needsHumanAction(account.state))
        addCard(messageId, { platform, state: account.state, key: platform })
    }
    return cards
  })

  function fail(cause: unknown) {
    reportRendererFault('agent.discovery-recovery', cause)
    error.value = getErrorMessage(cause, t)
  }
  async function refreshAccounts() {
    if (!props.enabled || disposed) return
    const seq = sequence
    const items = await api.status()
    if (seq === sequence && !disposed) accountStates.value = items
  }
  async function refreshRuns() {
    if (!props.enabled || disposed) return
    const seq = sequence
    const ids = [...contexts.value.searches.keys()].filter((id) => !unavailableRuns.has(id))
    const results = await Promise.allSettled(ids.map((id) => api.run(id)))
    if (seq !== sequence || disposed) return
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') runs.value[ids[index]] = result.value
      else if (errorCode(result.reason) === 'NOT_FOUND') unavailableRuns.add(ids[index])
      else fail(result.reason)
    }
  }
  const recovery = useDiscoveryRecovery({
    refreshAccounts,
    refreshRun: refreshRuns,
    hideBrowser: () => api.region({ x: 0, y: 0, width: 0, height: 0, visible: false }),
    restoreBrowser: async () => {},
    account: (platform) => accountStates.value.find((item) => item.platform === platform),
    fail,
  })
  const { accounts, loginPlatform, qrState, qrBusy, qrError, verificationState, verificationBusy } =
    recovery
  const selectedAccount = computed(() =>
    accountStates.value.find((item) => item.platform === loginPlatform.value),
  )

  async function tick() {
    timer = undefined
    const seq = sequence
    try {
      await recovery.pollQr()
      if (seq !== sequence || disposed) return
      await recovery.pollVerification()
      if (seq !== sequence || disposed) return
      await refreshRuns()
      await refreshAccounts()
      if (seq !== sequence || disposed) return
      const target = pendingRecovery.value
      const run = target ? runs.value[target.runId] : null
      if (run?.state === 'cancelled' || run?.state === 'interrupted') {
        pendingRecovery.value = null
        return
      }
      const source = run?.sources.find((item) => item.platform === target?.platform)
      if (
        target &&
        !verificationState.value &&
        !accounts.value &&
        (source?.state === 'completed' || source?.state === 'partial')
      ) {
        pendingRecovery.value = null
        recovered(target)
      }
    } catch (cause) {
      if (seq === sequence) fail(cause)
    } finally {
      if (
        seq === sequence &&
        !timer &&
        !disposed &&
        props.enabled &&
        (cardsByMessage.value.size ||
          verificationState.value ||
          accounts.value ||
          Object.values(runs.value).some((run) => ['queued', 'running'].includes(run.state)))
      )
        timer = setTimeout(() => void tick(), 1600)
    }
  }

  async function open(card: AgentDiscoveryRecoveryCard) {
    const seq = sequence
    error.value = ''
    pendingRecovery.value = card.runId ? { runId: card.runId, platform: card.platform } : null
    const opened = await recovery.openVerification(card, card.state)
    if (seq !== sequence || disposed) return
    if (!opened) pendingRecovery.value = null
    if (!timer) timer = setTimeout(() => void tick(), 1600)
  }
  async function close() {
    pendingRecovery.value = null
    try {
      await recovery.closeAccounts()
    } catch (cause) {
      fail(cause)
    }
  }

  watch(
    () => [props.conversationId, props.enabled, contexts.value] as const,
    async (value, previous) => {
      const seq = ++sequence
      clearTimeout(timer)
      timer = undefined
      if (!previous || value[0] !== previous[0] || !value[1]) {
        runs.value = {}
        accountStates.value = []
        jobPlatforms.clear()
        unavailableRuns.clear()
        error.value = ''
        pendingRecovery.value = null
        if (previous) {
          try {
            await recovery.closeAccounts()
            await recovery.closeOwnedVerification()
          } catch (cause) {
            fail(cause)
          }
        }
      }
      if (seq !== sequence || !value[1] || disposed) return
      for (const jobId of contexts.value.jobs.keys()) {
        try {
          const job = await api.detail({ jobId, mode: 'snapshot' })
          if (seq !== sequence || disposed) return
          jobPlatforms.set(jobId, job.platform)
        } catch (cause) {
          if (seq === sequence && !disposed) fail(cause)
        }
      }
      if (contexts.value.searches.size || contexts.value.platforms.size || jobPlatforms.size)
        await tick()
    },
    { immediate: true },
  )

  onBeforeUnmount(() => {
    disposed = true
    ++sequence
    clearTimeout(timer)
    void recovery.dispose().catch((cause) => reportRendererFault('agent.discovery-cleanup', cause))
  })
  return {
    cardsByMessage,
    error,
    recovery,
    accounts,
    loginPlatform,
    qrState,
    qrBusy,
    qrError,
    verificationState,
    verificationBusy,
    selectedAccount,
    open,
    close,
  }
}
