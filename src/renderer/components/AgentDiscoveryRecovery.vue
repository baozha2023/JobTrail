<script setup lang="ts">
import { NButton, NCard } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import { platformNames, type SourceVerificationState } from '../../shared/job-discovery'
import type { AgentDiscoveryRecoveryCard } from '../composables/useAgentDiscoveryRecovery'

defineProps<{
  cards: AgentDiscoveryRecoveryCard[]
  loginOpen: boolean
  verificationState: SourceVerificationState | null
  verificationBusy: boolean
}>()
const emit = defineEmits<{ open: [card: AgentDiscoveryRecoveryCard] }>()
const { t } = useI18n()
const recoveryHints = {
  search: { login: 'agent.discoveryLoginHint', challenge: 'agent.discoveryVerificationHint' },
  account: {
    login: 'agent.discoveryAccountLoginHint',
    challenge: 'agent.discoveryAccountVerificationHint',
  },
} as const
</script>

<template>
  <div class="agent-discovery-recovery">
    <n-card v-for="card in cards" :key="card.key" size="small" class="agent-discovery-card">
      <strong>{{ platformNames[card.platform] }} · {{ t('discovery.' + card.state) }}</strong>
      <p>
        {{
          t(
            recoveryHints[card.runId ? 'search' : 'account'][
              card.state === 'challenge' ? 'challenge' : 'login'
            ],
          )
        }}
      </p>
      <n-button
        type="warning"
        :loading="verificationBusy || verificationState?.phase === 'checking'"
        :disabled="
          loginOpen ||
          (!!verificationState &&
            (verificationState.phase === 'resuming' ||
              verificationState.platform !== card.platform ||
              verificationState.runId !== (card.runId ?? null)))
        "
        @click="emit('open', card)"
      >
        {{ t(card.state === 'challenge' ? 'agent.discoveryVerify' : 'discovery.login') }}
      </n-button>
      <p
        v-if="
          verificationState?.platform === card.platform &&
          verificationState.runId === (card.runId ?? null) &&
          verificationState.phase !== 'open'
        "
        role="status"
      >
        {{
          t(
            !card.runId
              ? 'discovery.accountChecking'
              : verificationState.phase === 'checking'
                ? 'discovery.verificationChecking'
                : 'discovery.verificationResuming',
          )
        }}
      </p>
    </n-card>
  </div>
</template>

<style scoped>
.agent-discovery-recovery {
  display: grid;
  gap: 10px;
  align-self: flex-start;
  max-width: 100%;
}
.agent-discovery-card p {
  margin: 10px 0;
  line-height: 1.6;
}
</style>
