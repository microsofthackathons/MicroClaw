<template>
  <div class="settings-view">
    <!-- Left sidebar: icon grid nav -->
    <div class="settings-sidebar">
      <div class="menu-list">
        <div
          v-for="item in menuItems"
          :key="item.id"
          class="settings-menu-item"
          :class="{ active: activeSection === item.id }"
          @click="activeSection = item.id"
        >
          <span class="menu-icon" :style="{ background: item.color }" v-html="item.svg"></span>
          <span class="menu-label">{{ item.label }}</span>
        </div>
      </div>
    </div>

    <!-- Right content: grouped card rows -->
    <div
      class="settings-content"
      :class="{ 'settings-content--skills': devSettingsEnabled && activeSection === 'skills' }"
    >
      <!-- General -->
      <div v-if="activeSection === 'general'" class="section">
        <h3 class="section-label">{{ t("settings.application") }}</h3>
        <div class="card-group">
          <div v-show="false" class="card-row">
            <label class="row-label" for="settings-language-select">
              {{ t("settings.language") }}
            </label>
            <select
              id="settings-language-select"
              v-model="settings.language"
              class="language-select"
              :aria-label="t('settings.language')"
            >
              <option value="zh-CN">简体中文</option>
              <option value="en-US">English</option>
            </select>
          </div>
          <div class="card-row">
            <span class="row-label">{{ t("settings.autoStart") }}</span>
            <el-switch v-model="settings.autoStart" />
          </div>
          <div class="card-row no-border">
            <span class="row-label">{{ t("settings.minimizeToTray") }}</span>
            <el-switch v-model="settings.minimizeToTray" />
          </div>
        </div>

        <h3 class="sub-label">{{ t("settings.theme") }}</h3>
        <div class="card-group">
          <div class="card-row no-border">
            <span class="row-label">{{ t("settings.themeMode") }}</span>
            <el-radio-group v-model="settings.themeMode" size="small">
              <el-radio value="light">{{ t("settings.themeLight") }}</el-radio>
              <el-radio value="dark">{{ t("settings.themeDark") }}</el-radio>
              <el-radio value="system">{{ t("settings.themeSystem") }}</el-radio>
            </el-radio-group>
          </div>
        </div>

        <div class="sub-label-row">
          <h3 class="sub-label" style="margin-bottom: 0">{{ t("settings.gateway") }}</h3>
          <span
            class="status-indicator"
            :class="
              gateway.status === 'running' ? 'status-indicator--ok' : 'status-indicator--error'
            "
          >
            <span class="status-dot"></span>
            {{ gateway.status === "running" ? t("settings.connected") : gateway.status }}
          </span>
        </div>
        <div class="card-group">
          <div class="card-row no-border">
            <span class="row-label">{{ t("settings.restartGateway") }}</span>
            <div style="display: flex; align-items: center; gap: 8px">
              <el-button size="small" @click="restartGateway">{{
                t("settings.restart")
              }}</el-button>
            </div>
          </div>
        </div>

        <h3 class="sub-label">{{ t("settings.logs") }}</h3>
        <div class="card-group">
          <div class="card-row no-border">
            <span class="row-label">{{ t("settings.gatewayLog") }}</span>
            <el-button
              size="small"
              :loading="exportingGatewayLogs"
              :disabled="gateway.logs.length === 0"
              @click="exportGatewayLogs"
              >{{ t("settings.export") }}</el-button
            >
          </div>
        </div>
      </div>

      <!-- Usage -->
      <div v-if="activeSection === 'usage'" class="section">
        <SettingsSectionHeader :title="t('settings.usage')">
          <template v-if="usageData" #actions>
            <button
              class="usage-refresh-btn"
              type="button"
              :aria-label="t('settings.refresh')"
              :title="t('settings.refresh')"
              :disabled="usageLoading"
              @click="loadUsage"
            >
              <svg
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
                :class="{ 'is-spinning': usageLoading }"
                aria-hidden="true"
              >
                <path d="M16 7a6 6 0 0 0-10.2-2.8L4 6" />
                <path d="M4 3v3h3" />
                <path d="M4 13a6 6 0 0 0 10.2 2.8L16 14" />
                <path d="M16 17v-3h-3" />
              </svg>
            </button>
          </template>
        </SettingsSectionHeader>

        <!-- Loading / Error states -->
        <div v-if="usageLoading" class="card-group">
          <div class="card-row no-border placeholder-row">
            <span class="placeholder-text">{{ t("settings.usageLoading") }}</span>
          </div>
        </div>
        <div v-else-if="usageError" class="card-group">
          <div class="card-row no-border placeholder-row">
            <span class="placeholder-text" style="color: var(--text-muted)">{{ usageError }}</span>
          </div>
          <div class="card-row no-border" style="justify-content: center; padding-top: 0">
            <el-button size="small" @click="loadUsage">{{ t("settings.retry") }}</el-button>
          </div>
        </div>

        <!-- Data loaded -->
        <template v-else-if="usageData">
          <!-- Spend overview -->
          <div class="card-group">
            <div class="card-row" :class="{ 'no-border': !usageData.maxBudget }">
              <span class="row-label">{{ t("settings.totalSpend") }}</span>
              <span class="row-value usage-spend"
                >{{ t("settings.currencySymbol")
                }}{{ toCny(usageData.totalSpend).toFixed(2) }}</span
              >
            </div>
            <div v-if="usageData.maxBudget" class="card-row no-border">
              <span class="row-label">{{ t("settings.budget") }}</span>
              <div class="budget-bar-wrapper">
                <span class="row-value"
                  >{{ t("settings.currencySymbol") }}{{ toCny(usageData.totalSpend).toFixed(2) }} /
                  {{ t("settings.currencySymbol")
                  }}{{ toCny(usageData.maxBudget).toFixed(2) }}</span
                >
                <div class="budget-bar">
                  <div
                    class="budget-bar-fill"
                    :style="{
                      width:
                        Math.min(100, (usageData.totalSpend / usageData.maxBudget) * 100) + '%',
                    }"
                  ></div>
                </div>
              </div>
            </div>
          </div>

          <!-- Token usage (from detailed logs) -->
          <template v-if="usageData.hasDetailedLogs">
            <h3 class="sub-label">{{ t("settings.tokenUsage30d") }}</h3>
            <div class="card-group">
              <div class="card-row">
                <span class="row-label">{{ t("settings.sessionCount") }}</span>
                <span class="row-value">{{ (usageData.sessionCount || 0).toLocaleString() }}</span>
              </div>
              <div class="card-row">
                <span class="row-label">{{ t("settings.messageCount") }}</span>
                <span class="row-value">{{ usageData.totalRequests.toLocaleString() }}</span>
              </div>
              <div class="card-row">
                <span class="row-label">{{ t("settings.inputTokens") }}</span>
                <span class="row-value">{{ usageData.totalPromptTokens.toLocaleString() }}</span>
              </div>
              <div class="card-row">
                <span class="row-label">{{ t("settings.outputTokens") }}</span>
                <span class="row-value">{{
                  usageData.totalCompletionTokens.toLocaleString()
                }}</span>
              </div>
              <div v-if="usageData.cacheReadTokens" class="card-row">
                <span class="row-label">{{ t("settings.cacheReadTokens") }}</span>
                <span class="row-value">{{ usageData.cacheReadTokens.toLocaleString() }}</span>
              </div>
              <div class="card-row">
                <span class="row-label">{{ t("settings.totalTokens") }}</span>
                <span class="row-value">{{ usageData.totalTokens.toLocaleString() }}</span>
              </div>
              <div v-if="usageData.toolCalls" class="card-row no-border">
                <span class="row-label">{{ t("settings.toolCalls") }}</span>
                <span class="row-value">{{ usageData.toolCalls.toLocaleString() }}</span>
              </div>
            </div>
          </template>

          <!-- Per-model breakdown -->
          <template v-if="usageModelList.length">
            <h3 class="sub-label">{{ t("settings.modelBreakdown") }}</h3>
            <div class="card-group">
              <div
                v-for="(m, idx) in usageModelList"
                :key="m.name"
                class="card-row"
                :class="{ 'no-border': idx === usageModelList.length - 1 }"
              >
                <div class="model-usage-info">
                  <span class="row-label">{{ m.name }}</span>
                  <span v-if="m.requests" class="row-sub"
                    >{{ m.requests }} {{ t("settings.callsSuffix") }} ·
                    {{ m.promptTokens.toLocaleString() }} {{ t("settings.inputSuffix") }} ·
                    {{ m.completionTokens.toLocaleString() }} {{ t("settings.outputSuffix") }}</span
                  >
                </div>
                <span class="row-value usage-spend"
                  >{{ t("settings.currencySymbol") }}{{ toCny(m.spend).toFixed(2) }}</span
                >
              </div>
            </div>
          </template>
        </template>

        <div class="section-footer">{{ t("settings.usageFooter") }}</div>
      </div>

      <!-- Models -->
      <div v-if="activeSection === 'models'" class="section">
        <SettingsSectionHeader
          :title="t('modelManager.providers')"
          :description="t('modelManager.providersHint')"
        />
        <p v-if="modelStatusError || providerCatalogError" class="provider-error" role="alert">
          {{ [modelStatusError, providerCatalogError].filter(Boolean).join("; ") }}
        </p>
        <SessionModelRecoveryNotice
          :disabled="chatStore.streaming || Boolean(switchingModelRef || localSelecting)"
          @state="sessionRecovery = $event"
          @busy="sessionRecovering = $event"
          @recovered="refreshModelsConfig"
        />
        <div class="card-group default-model-card">
          <template v-if="modelOptions.length">
            <div class="card-row no-border">
              <span class="row-label">{{ t("modelManager.defaultModel") }}</span>
              <div class="model-picker-actions">
                <DefaultModelPicker
                  class="model-picker-select"
                  :class="{ 'model-picker-select--with-thinking': showDefaultThinkingControl }"
                  :model-value="selectedModel"
                  :models="modelOptions"
                  :model-status="modelOptionStatus"
                  :loading="copilotModelsLoading || providerCatalogLoading || modelActionBusy"
                  :switching="Boolean(switchingModelRef) || localSelecting"
                  :disabled="modelActionBusy || chatStore.streaming || Boolean(sessionRecovery)"
                  @change="selectModel"
                />
                <el-select
                  v-if="showDefaultThinkingControl"
                  class="model-thinking-select"
                  data-testid="default-thinking-select"
                  :model-value="selectedDefaultThinking"
                  :aria-label="t('modelManager.thinkingLevel')"
                  :disabled="
                    modelActionBusy ||
                    chatStore.streaming ||
                    Boolean(sessionRecovery) ||
                    Boolean(localOperation?.busy)
                  "
                  @change="selectDefaultThinking"
                >
                  <template #prefix>
                    <span class="thinking-select-prefix">
                      {{ t("modelManager.thinkingPrefix") }}
                    </span>
                  </template>
                  <el-option
                    v-for="option in defaultThinkingOptions"
                    :key="option.value"
                    :label="option.label"
                    :value="option.value"
                  />
                </el-select>
              </div>
            </div>
          </template>
          <div v-else-if="!copilotModelsLoading" class="card-row no-border">
            <span class="placeholder-text">{{ t("settings.noProviderConfigured") }}</span>
          </div>
        </div>
        <div class="provider-cards">
          <section
            v-for="provider in providerCards"
            :key="provider.key"
            class="provider-card"
            :data-provider="provider.key"
          >
            <header class="provider-card-heading">
              <div class="provider-card-title">
                <strong>{{ provider.label }}</strong>
                <span v-if="provider.key === 'llama-cpp'" class="provider-runtime">llama.cpp</span>
                <p>
                  {{
                    provider.key === "llama-cpp"
                      ? t("modelManager.localHint")
                      : provider.key === "github-copilot"
                        ? t("modelManager.copilotHint")
                        : provider.signupUrl
                          ? t("modelManager.apiKeyHint")
                          : t("modelManager.apiHint")
                  }}
                </p>
              </div>
              <span class="provider-state" :class="{ warning: provider.missing }">
                {{
                  t(
                    provider.key === "llama-cpp" && localProviderReady
                      ? "settings.connected"
                      : provider.missing
                        ? "localModel.filesMissing"
                        : provider.configured || provider.models.length || provider.removable
                          ? "localModel.configured"
                          : "modelManager.notConfigured",
                  )
                }}
              </span>
              <button
                type="button"
                class="provider-toggle"
                :data-testid="
                  provider.key === 'llama-cpp'
                    ? 'add-local-model'
                    : `manage-provider-${provider.key}`
                "
                :aria-expanded="isProviderExpanded(provider.key)"
                :aria-controls="`provider-panel-${provider.key}`"
                :aria-label="
                  t(
                    isProviderExpanded(provider.key)
                      ? 'modelManager.collapseProvider'
                      : 'modelManager.expandProvider',
                    { provider: provider.label },
                  )
                "
                :disabled="
                  modelActionBusy ||
                  (provider.key === 'llama-cpp' && showLocalSetup && localOperation?.busy)
                "
                @click="toggleProvider(provider.key)"
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.5"
                  aria-hidden="true"
                  :class="{ 'provider-chevron-up': isProviderExpanded(provider.key) }"
                >
                  <path d="m4 6 4 4 4-4" />
                </svg>
              </button>
            </header>
            <LocalModelSetupDialog
              v-if="provider.key === 'llama-cpp' && showLocalSetup"
              :id="`provider-panel-${provider.key}`"
              inline
              :target-model-ref="localTargetModel"
              :default-agent-override="defaultAgentOverride"
              :streaming="chatStore.streaming"
              :removable-connections="removableLocalConnections"
              :removable-provider="provider.removable"
              :connection-mutation-busy="modelMutationBlocked"
              @close="showLocalSetup = false"
              @configured="handleProviderConfigured"
              @remove-connection="removeLocalConnection"
              @remove-provider="removeProviderConnection(provider.key)"
            />
            <div
              v-if="
                provider.key === editingProviderKey &&
                showProviderSetup &&
                provider.key !== 'llama-cpp'
              "
              :id="`provider-panel-${provider.key}`"
              class="provider-editor"
            >
              <div
                v-for="model in provider.editableModels"
                :key="getModelRef(model)"
                class="provider-model-row"
              >
                <span>{{ model.name }}</span>
                <span v-if="getModelRef(model) === selectedModel" class="provider-state">{{
                  t("modelManager.defaultModel")
                }}</span>
                <el-button
                  v-if="model.source !== 'auth-managed'"
                  size="small"
                  text
                  :disabled="modelActionBusy"
                  @click="openCloudSetup(provider.key, model)"
                  >{{ t("modelManager.edit") }}</el-button
                >
                <el-button
                  v-if="model.source !== 'auth-managed'"
                  size="small"
                  text
                  type="danger"
                  :disabled="modelMutationBlocked"
                  @click="removeCustomModel(customModels.indexOf(model))"
                  >{{ t("localModel.removeConnection") }}</el-button
                >
              </div>
              <el-button
                v-if="provider.key === 'github-copilot' && provider.models.length"
                size="small"
                text
                type="danger"
                :disabled="modelMutationBlocked"
                @click="disconnectGitHubCopilot"
                >{{ t("settings.disconnect") }}</el-button
              >
              <ModelSetupDialog
                :key="editingModelRef"
                v-model="showProviderSetup"
                inline
                manage-only
                :initial-family="editingFamily"
                :current-provider="providerPrefill"
                :streaming="chatStore.streaming"
                @busy="providerSaving = $event"
                @configured="handleProviderConfigured"
              />
              <div v-if="provider.removable" class="provider-connection-actions">
                <el-button
                  size="small"
                  type="danger"
                  plain
                  :data-testid="`remove-provider-${provider.key}`"
                  :disabled="modelMutationBlocked"
                  @click="removeProviderConnection(provider.key)"
                  >{{ t("localModel.removeConnection") }}</el-button
                >
              </div>
            </div>
          </section>
        </div>
        <div
          v-if="localOperation?.busy && !showLocalSetup"
          class="local-setup-status"
          role="status"
        >
          <span>{{ t("localModel.setupPending") }}</span>
          <el-button size="small" text @click="openLocalModel()">
            {{ t("localModel.viewSetup") }}
          </el-button>
        </div>

        <!-- Web search -->
        <div class="sub-label-row">
          <h3 class="sub-label">{{ t("settings.webSearch") }}</h3>
          <div class="sub-label-actions">
            <span
              v-if="!searchConfigured && searchSaveStatus !== 'saving'"
              class="search-configuration-state"
            >
              {{ t("settings.searchNotConfigured") }}
            </span>
            <span
              v-if="searchSaveStatus !== 'idle'"
              class="status-indicator"
              :class="searchSaveStatusClass"
            >
              <span class="status-dot"></span>
              {{ searchSaveStatusText }}
            </span>
          </div>
        </div>
        <div class="card-group" data-testid="web-search-settings">
          <div class="card-row" :class="{ 'no-border': !activeSearchProvider.requiresKey }">
            <span class="row-label">{{ t("settings.provider") }}</span>
            <div class="model-search-selector">
              <span v-if="!activeSearchProvider.requiresKey" class="model-search-hint">
                {{ t("settings.noApiKeyRequired") }}
              </span>
              <el-select
                v-model="searchProvider"
                style="width: 130px"
                @change="handleSearchProviderChange"
              >
                <el-option v-for="p in searchProviders" :key="p.id" :label="p.name" :value="p.id" />
              </el-select>
              <button
                v-if="!searchConfigured"
                type="button"
                class="search-enable-btn"
                data-testid="enable-web-search"
                :disabled="searchSaveStatus === 'saving'"
                @click="saveSearchSettings"
              >
                {{ t("settings.enableWebSearch") }}
              </button>
            </div>
          </div>
          <div v-if="activeSearchProvider.requiresKey" class="card-row no-border api-key-row">
            <span class="row-label">{{ t("settings.apiKey") }}</span>
            <a
              href="#"
              class="provider-link"
              @click.prevent="openExternal(activeSearchProvider.link)"
              >{{ t("settings.getApiKey") }}<span class="provider-link-arrow">↗</span></a
            >
            <el-input
              v-model="searchKeys[searchProvider]"
              type="password"
              show-password
              :placeholder="activeSearchProvider.placeholder"
              class="provider-key-input"
              @blur="saveSearchKeyIfReady"
              @keyup.enter="saveSearchKeyIfReady"
            />
          </div>
        </div>
        <div class="section-footer">{{ t("settings.webSearchDesc") }}</div>
        <LocalModelDownloadDialog
          v-if="localSelection"
          :key="localSelection"
          :model-ref="localSelection"
          :streaming="chatStore.streaming"
          @close="localSelection = ''"
          @busy="localSelecting = $event"
          @selected="handleLocalModelSelected"
        />
      </div>

      <!-- Channels -->
      <ChannelsView v-if="activeSection === 'channels'" embedded />

      <!-- Skills (development builds only) -->
      <component
        :is="SkillsDevPanel"
        v-if="devSettingsEnabled && SkillsDevPanel && activeSection === 'skills'"
      />

      <!-- Security / Sandbox -->
      <div v-if="activeSection === 'security'" class="section">
        <SettingsSectionHeader :title="t('settings.security')" />
        <div class="card-group mxc-card">
          <div
            v-if="windowsNodeMxcStatusLoading || windowsNodeMxcFolderApplying"
            class="mxc-alert"
            role="status"
            data-testid="mxc-status-loading"
          >
            {{
              t(
                windowsNodeMxcStatus
                  ? "settings.windowsNodeMxcStatusRefreshing"
                  : "settings.windowsNodeMxcStatusLoading",
              )
            }}
          </div>
          <div
            v-if="windowsNodeMxcVerifiedAt"
            class="mxc-subtitle"
            data-testid="mxc-status-verified"
          >
            {{
              t("settings.windowsNodeMxcStatusVerified", {
                time: new Date(windowsNodeMxcVerifiedAt).toLocaleTimeString(),
              })
            }}
          </div>
          <div
            v-if="windowsNodeMxcStatusError"
            class="mxc-alert mxc-alert-error"
            role="alert"
            data-testid="mxc-status-error"
          >
            {{ windowsNodeMxcStatusError }}
            <el-button
              size="small"
              data-testid="mxc-status-retry"
              :disabled="windowsNodeMxcStatusLoading"
              @click="loadWindowsNodeMxcStatus"
            >
              {{ t("settings.retry") }}
            </el-button>
          </div>
          <div class="card-row mxc-sandbox-row">
            <span class="row-label mxc-sandbox-label">
              {{ t("settings.windowsNodeMxcSandboxing") }}
              <el-tooltip :content="t('settings.windowsNodeMxcLearnMore')" placement="top">
                <a
                  class="mxc-docs-link"
                  data-testid="mxc-official-link"
                  :href="mxcWebsiteUrl"
                  :aria-label="t('settings.windowsNodeMxcLearnMore')"
                  @click.prevent="openExternal(mxcWebsiteUrl)"
                >
                  <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
                    <circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.25" />
                    <path
                      d="M8 4.5v4"
                      stroke="currentColor"
                      stroke-width="1.25"
                      stroke-linecap="round"
                    />
                    <circle cx="8" cy="11" r=".75" fill="currentColor" />
                  </svg>
                </a>
              </el-tooltip>
            </span>
            <el-switch
              data-testid="mxc-sandbox-toggle"
              :model-value="windowsNodeMxcEnabledDraft"
              :loading="windowsNodeMxcApplying"
              :disabled="windowsNodeMxcToggleDisabled"
              :aria-label="t('settings.windowsNodeMxcSandboxing')"
              @update:model-value="stageWindowsNodeMxcEnabled"
            />
          </div>
          <p class="mxc-primary-detail" data-testid="mxc-execution-scope">
            {{ t("settings.windowsNodeMxcExecutionScope") }}
          </p>
          <p
            v-if="windowsNodeMxcUnavailable"
            class="mxc-primary-detail"
            role="status"
            data-testid="mxc-unavailable"
          >
            {{ t("settings.windowsNodeMxcToggleUnavailable") }}
          </p>
          <div
            v-if="windowsNodeMxcFullyOff"
            class="mxc-primary-detail"
            data-testid="mxc-off-disclosure"
          >
            {{ t("settings.windowsNodeMxcOffDisclosure") }}
            <span
              v-if="windowsNodeMxcStatus?.probe === null"
              data-testid="mxc-availability-deferred"
            >
              {{ t("settings.windowsNodeMxcAvailabilityOnEnable") }}
            </span>
          </div>
          <template v-if="windowsNodeMxcStatus && !windowsNodeMxcFullyOff">
            <div
              v-if="
                !windowsNodeMxcProtectionActive &&
                (windowsNodeMxcStatus.requestedMode !== 'off' ||
                  windowsNodeMxcTransitionPhases.has(windowsNodeMxcStatus.lifecycleState.phase))
              "
              class="card-row mxc-status-summary"
              data-testid="mxc-status-summary"
            >
              <span class="mxc-state" :class="windowsNodeMxcProtectionClass">
                {{ windowsNodeMxcCompactStatus }}
              </span>
            </div>
            <div v-if="windowsNodeMxcProtectionDetail" class="mxc-primary-detail">
              {{ windowsNodeMxcProtectionDetail }}
            </div>
          </template>
          <div
            v-if="windowsNodeMxcStatus?.desiredEnabled"
            class="card-row no-border mxc-folder-policy"
            style="flex-direction: column; align-items: stretch"
          >
            <div class="dir-section">
              <div class="mxc-folder-policy-heading">
                <span class="dir-section-label">{{ t("settings.sandboxDirsRW") }}</span>
                <el-button
                  data-testid="mxc-add-rw"
                  size="small"
                  type="primary"
                  plain
                  :disabled="windowsNodeMxcControlsBusy"
                  @click="addWindowsNodeMxcFolder('rw')"
                >
                  {{ t("settings.sandboxAddDir") }}
                </el-button>
              </div>
              <div
                v-for="dir in windowsNodeMxcFolderDraft.rw"
                :key="'mxc-rw-' + dir"
                class="dir-item"
              >
                <span class="dir-path" :title="dir">{{ dir }}</span>
                <span class="dir-badge dir-badge-rw">{{
                  t("settings.windowsNodeMxcGrantReadWrite")
                }}</span>
                <el-button
                  data-testid="mxc-change-ro"
                  text
                  size="small"
                  :disabled="windowsNodeMxcControlsBusy"
                  @click="changeWindowsNodeMxcFolderAccess(dir, 'ro')"
                >
                  {{ t("settings.windowsNodeMxcChangeToRo") }}
                </el-button>
                <button
                  class="tag-remove"
                  :disabled="windowsNodeMxcControlsBusy"
                  @click="removeWindowsNodeMxcFolder(dir, 'rw')"
                >
                  &times;
                </button>
              </div>
              <div v-if="windowsNodeMxcFolderDraft.rw.length === 0" class="dir-empty">
                {{ t("settings.sandboxNoDirs") }}
              </div>
            </div>
            <div class="dir-section" style="margin-top: 10px">
              <div class="mxc-folder-policy-heading">
                <span class="dir-section-label">{{ t("settings.sandboxDirsRO") }}</span>
                <el-button
                  data-testid="mxc-add-ro"
                  size="small"
                  type="primary"
                  plain
                  :disabled="windowsNodeMxcControlsBusy"
                  @click="addWindowsNodeMxcFolder('ro')"
                >
                  {{ t("settings.sandboxAddDir") }}
                </el-button>
              </div>
              <div
                v-for="dir in windowsNodeMxcFolderDraft.ro"
                :key="'mxc-ro-' + dir"
                class="dir-item"
              >
                <span class="dir-path" :title="dir">{{ dir }}</span>
                <span class="dir-badge dir-badge-ro">{{
                  t("settings.windowsNodeMxcGrantReadOnly")
                }}</span>
                <el-button
                  data-testid="mxc-change-rw"
                  text
                  size="small"
                  :disabled="windowsNodeMxcControlsBusy"
                  @click="changeWindowsNodeMxcFolderAccess(dir, 'rw')"
                >
                  {{ t("settings.windowsNodeMxcChangeToRw") }}
                </el-button>
                <button
                  class="tag-remove"
                  :disabled="windowsNodeMxcControlsBusy"
                  @click="removeWindowsNodeMxcFolder(dir, 'ro')"
                >
                  &times;
                </button>
              </div>
              <div v-if="windowsNodeMxcFolderDraft.ro.length === 0" class="dir-empty">
                {{ t("settings.sandboxNoDirs") }}
              </div>
            </div>
            <div class="mxc-folder-overlap-hint" data-testid="mxc-folder-overlap-hint">
              {{ t("settings.windowsNodeMxcFolderOverlapHint") }}
            </div>
            <div
              v-if="windowsNodeMxcStatus.folderPolicyRecovery?.previous"
              class="mxc-folder-policy-actions"
            >
              <el-button
                data-testid="mxc-stage-previous-folder-policy"
                text
                size="small"
                :disabled="windowsNodeMxcControlsBusy"
                @click="stagePreviousWindowsNodeMxcFolderPolicy"
              >
                {{ t("settings.windowsNodeMxcStagePreviousFolders") }}
              </el-button>
            </div>
          </div>
        </div>
        <div class="card-group" data-testid="command-consent-settings">
          <div class="card-row no-border" style="gap: 12px; flex-wrap: wrap">
            <span class="row-label">{{ t("settings.commandConsent") }}</span>
            <el-select
              v-model="commandConsentDraft"
              class="command-consent-select"
              data-testid="command-consent-select"
              :aria-label="t('settings.commandConsent')"
              :disabled="!commandConsentLoaded || windowsNodeMxcControlsBusy || chatStore.streaming"
            >
              <el-option
                value="ask-when-needed"
                :label="t('settings.commandConsentAskWhenNeeded')"
              />
              <el-option value="allow-always" :label="t('settings.commandConsentAllowAlways')" />
            </el-select>
          </div>
        </div>
        <template v-if="windowsNodeMxcDraftDirty || windowsNodeMxcApplying">
          <div
            v-if="windowsNodeMxcApplyWarnings.length"
            class="mxc-alert mxc-alert-warning mxc-change-impact"
            role="status"
            data-testid="mxc-change-impact"
          >
            <p v-for="warning in windowsNodeMxcApplyWarnings" :key="warning">{{ warning }}</p>
          </div>
          <div class="mxc-folder-policy-actions">
            <el-button
              type="primary"
              :loading="windowsNodeMxcApplying"
              :disabled="windowsNodeMxcApplyDisabled"
              data-testid="mxc-apply-changes"
              @click="applyWindowsNodeMxcChanges"
            >
              {{ t("settings.windowsNodeMxcApplyChanges") }}
            </el-button>
            <el-button
              data-testid="mxc-cancel-changes"
              :disabled="windowsNodeMxcControlsBusy"
              @click="cancelWindowsNodeMxcChanges"
            >
              {{ t("common.cancel") }}
            </el-button>
          </div>
        </template>
      </div>

      <!-- Data & Privacy -->
      <div v-if="activeSection === 'privacy'" class="section">
        <!-- Privacy Protection Level -->
        <h3 class="section-label">{{ t("settings.privacyProtection") }}</h3>
        <div class="privacy-levels">
          <div
            class="privacy-card"
            :class="{ active: settings.privacyLevel === 'basic' }"
            @click="setPrivacyLevel('basic')"
          >
            <div class="privacy-card-header">
              <span class="privacy-card-icon">🛡️</span>
              <span class="privacy-card-title">{{ t("settings.privacyBasic") }}</span>
            </div>
            <ul class="privacy-card-list">
              <li>{{ t("settings.privacyBasicDesc1") }}</li>
              <li>{{ t("settings.privacyBasicDesc2") }}</li>
            </ul>
          </div>
          <div
            class="privacy-card"
            :class="{ active: settings.privacyLevel === 'strict' }"
            @click="setPrivacyLevel('strict')"
          >
            <div class="privacy-card-header">
              <span class="privacy-card-icon">🔒</span>
              <span class="privacy-card-title">{{ t("settings.privacyStrict") }}</span>
            </div>
            <ul class="privacy-card-list">
              <li>{{ t("settings.privacyStrictDesc1") }}</li>
              <li>{{ t("settings.privacyStrictDesc2") }}</li>
            </ul>
          </div>
        </div>
        <div class="section-footer">{{ t("settings.privacyProtectionDesc") }}</div>

        <!-- PII Detection -->
        <h3 class="sub-label">{{ t("settings.piiDetection") }}</h3>
        <div class="card-group">
          <div class="card-row">
            <span class="row-label">{{ t("settings.piiPhone") }}</span>
            <el-switch
              v-model="piiToggles.phone"
              :disabled="settings.privacyLevel === 'basic'"
              @change="persistPrivacyControls"
            />
          </div>
          <div class="card-row">
            <span class="row-label">{{ t("settings.piiIdCard") }}</span>
            <el-switch
              v-model="piiToggles.idCard"
              :disabled="settings.privacyLevel === 'basic'"
              @change="persistPrivacyControls"
            />
          </div>
          <div class="card-row">
            <span class="row-label">{{ t("settings.piiBankCard") }}</span>
            <el-switch
              v-model="piiToggles.bankCard"
              :disabled="settings.privacyLevel === 'basic'"
              @change="persistPrivacyControls"
            />
          </div>
          <div class="card-row">
            <span class="row-label">{{ t("settings.piiEmail") }}</span>
            <el-switch
              v-model="piiToggles.email"
              :disabled="settings.privacyLevel === 'basic'"
              @change="persistPrivacyControls"
            />
          </div>
          <div class="card-row no-border">
            <span class="row-label">{{ t("settings.piiApiKey") }}</span>
            <el-switch
              v-model="piiToggles.apiKey"
              :disabled="settings.privacyLevel === 'basic'"
              @change="persistPrivacyControls"
            />
          </div>
        </div>
        <div class="section-footer">{{ t("settings.piiDetectionDesc") }}</div>

        <!-- Sensitive File Guard -->
        <h3 class="sub-label">{{ t("settings.sensitiveFiles") }}</h3>
        <div class="card-group">
          <div class="card-row no-border">
            <div class="sensitive-file-info">
              <span class="sensitive-file-examples">{{ t("settings.sensitiveFilePatterns") }}</span>
            </div>
          </div>
        </div>
        <div class="section-footer">{{ t("settings.sensitiveFilesDesc") }}</div>

        <!-- Chat History (existing) -->
        <h3 class="sub-label">{{ t("settings.chatHistory") }}</h3>
        <div class="card-group">
          <div class="card-row no-border">
            <span class="row-label">{{ t("settings.savedChatHistory") }}</span>
            <el-button type="danger" plain size="small" @click="clearChatHistory">{{
              t("settings.clearAllHistory")
            }}</el-button>
          </div>
        </div>
      </div>

      <!-- About -->
      <div v-if="activeSection === 'about'" class="section about-section">
        <SettingsSectionHeader :title="t('settings.about')" />
        <div class="about-main">
          <div class="about-card">
            <div class="about-card-content">
              <img class="about-icon" :src="microclawLogo" alt="MicroClaw" />
              <div class="about-name">{{ t("app.name") }}</div>
              <div class="about-version-row">
                <div class="about-version" data-testid="about-version">
                  {{ appVersionText }}
                </div>
                <button
                  v-if="formattedAppVersion"
                  type="button"
                  class="about-copy-btn"
                  data-testid="about-copy-version"
                  :title="t('settings.copyVersion')"
                  :aria-label="t('settings.copyVersion')"
                  @click="copyAppVersion"
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                </button>
              </div>
              <el-button
                type="primary"
                plain
                size="small"
                :loading="updateChecking"
                class="update-check-btn"
                @click="checkForUpdates"
              >
                {{ updateChecking ? t("settings.updateChecking") : t("settings.checkForUpdates") }}
              </el-button>
            </div>
            <p class="copyright-notice">{{ t("settings.copyright") }} © 2026 {{ t("app.name") }}</p>
          </div>
          <div
            v-if="updateResult"
            class="update-card"
            :class="`update-card-${updateResult.status}`"
          >
            <div class="update-title">{{ updateStatusTitle }}</div>
            <div class="update-detail">{{ updateStatusDetail }}</div>
            <ul
              v-if="updateResult.status === 'update-available' && updateResult.releaseNotes.length"
              class="update-notes"
            >
              <li v-for="note in updateResult.releaseNotes" :key="note">{{ note }}</li>
            </ul>
            <el-button
              v-if="updateResult.status === 'update-available'"
              type="primary"
              size="small"
              class="update-download-btn"
              @click="openUpdateDownload"
            >
              {{ t("settings.downloadUpdate") }}
            </el-button>
          </div>
        </div>
        <h3 class="sub-label">{{ t("settings.legal") }}</h3>
        <div class="card-group legal-links">
          <a class="card-row legal-link" :href="eulaUrl" @click.prevent="openExternal(eulaUrl)">
            {{ t("settings.eula") }}
          </a>
          <a
            class="card-row legal-link no-border"
            :href="privacyStatementUrl"
            @click.prevent="openExternal(privacyStatementUrl)"
          >
            {{ t("settings.privacyStatement") }}
          </a>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  ref,
  reactive,
  onMounted,
  onUnmounted,
  watch,
  computed,
  defineAsyncComponent,
  nextTick,
} from "vue";
import { useRoute } from "vue-router";
import { useGatewayStore } from "@/stores/gateway";
import { useChatStore } from "@/stores/chat";
import { ElMessage, ElMessageBox } from "element-plus";
import ChannelsView from "@/views/ChannelsView.vue";
import SettingsSectionHeader from "@/components/SettingsSectionHeader.vue";
import microclawLogo from "../../../assets/microclaw.png";
import { getLocale, t, setLocale } from "@/i18n";
import type { Locale } from "@/i18n";
import { windowsNodeMxcModeTransitionPhases } from "@/windows-node-mxc-lifecycle";
import ModelSetupDialog from "@/components/ModelSetupDialog.vue";
import LocalModelSetupDialog from "@/components/LocalModelSetupDialog.vue";
import LocalModelDownloadDialog from "@/components/LocalModelDownloadDialog.vue";
import SessionModelRecoveryNotice from "@/components/SessionModelRecoveryNotice.vue";
import type { SessionModelRecovery } from "../../../src/session-model-types";
import DefaultModelPicker from "@/components/DefaultModelPicker.vue";
import { mergeLocalModelCatalog } from "@/utils/local-model-catalog";
import { formatModelError } from "@/utils/local-model-presentation";
import { isManagedLocalModel, type LocalModelCatalogEntry } from "../../../src/local-model-catalog";
import { useLocalModelOperation } from "@/composables/use-local-model-operation";
import { confirmLocalModelSwitch, releaseLocalModelSetup } from "@/utils/local-model-transition";
import {
  getDefaultAgentModelOverride,
  removeModelProviderConfig,
  removeProviderConnectionConfig,
  updateDefaultModelParamsConfig,
  type ModelReasoningEffort,
} from "@/utils/model-provider";
import {
  buildDefaultThinkingOptions,
  DEFAULT_THINKING_SENTINEL,
} from "@/utils/default-model-thinking";
import type { DefaultModelCapabilities } from "../../../src/default-model-params-types";
import {
  mergeGitHubCopilotModelEntries,
  removeGitHubCopilotModelReferences,
} from "@/utils/auth-managed-models";
import { MANAGED_MODEL_PROVIDERS, getManagedModelProvider } from "@/utils/managed-model-providers";
import { isModelProviderEnabled } from "@/utils/model-features";
import {
  useProviderModelCatalog,
  readConfiguredCatalogs,
  type ConfiguredCatalogs,
} from "@/composables/use-provider-model-catalog";
import {
  readConfiguredModels,
  getModelRef,
  providerName,
  type ConfiguredModel,
} from "@/utils/configured-models";
import type { LocalModelFileStatus } from "../../../src/local-model-types";
import type { SearchSetupStage } from "../../../src/search-setup-progress";
import {
  createSearchAutosave,
  patchSearchConfig,
  type SearchProviderId,
  type SearchSaveRequest,
} from "@/utils/search-settings-autosave";
import {
  hydratePrivacyControls,
  type PrivacyControls,
  type PrivacyLevel,
} from "@/utils/privacy-settings";
const route = useRoute();
const gateway = useGatewayStore();
const chatStore = useChatStore();
const { operation: localOperation, refresh: refreshLocalOperation } = useLocalModelOperation();
const devSettingsEnabled =
  import.meta.env.DEV && import.meta.env.VITE_ENABLE_DEV_SETTINGS === "true";
const SkillsDevPanel = devSettingsEnabled
  ? defineAsyncComponent(() => import("@/components/skills/SkillsDevPanel.vue"))
  : null;

const activeSection = ref("general");
const exportingGatewayLogs = ref(false);
const appBuildInfo = ref<AppBuildInfo | null>(null);
const updateChecking = ref(false);
const updateResult = ref<UpdateCheckResult | null>(null);

const formattedAppVersion = computed(() => {
  const info = appBuildInfo.value;
  if (!info?.version) return "";
  if (!info.commit) return info.version;
  return `${info.version} (${info.commit}${info.dirty ? "-dirty" : ""})`;
});

const appVersionText = computed(() =>
  formattedAppVersion.value ? t("settings.version", { version: formattedAppVersion.value }) : "",
);

const updateStatusTitle = computed(() => {
  if (!updateResult.value) return "";
  if (updateResult.value.status === "update-available") {
    return t("settings.updateAvailable", { version: updateResult.value.latestVersion });
  }
  if (updateResult.value.status === "up-to-date") {
    return t("settings.updateUpToDate");
  }
  if (updateResult.value.status === "managed-by-store") {
    return t("settings.updateManagedByStore");
  }
  return t("settings.updateCheckFailed");
});

const updateStatusDetail = computed(() => {
  if (!updateResult.value) return "";
  if (updateResult.value.status === "update-available") {
    return t("settings.updateAvailableDetail", {
      current: updateResult.value.currentVersion,
      latest: updateResult.value.latestVersion,
    });
  }
  if (updateResult.value.status === "up-to-date") {
    return t("settings.updateUpToDateDetail", { version: updateResult.value.currentVersion });
  }
  if (updateResult.value.status === "managed-by-store") {
    return t("settings.updateManagedByStoreDetail");
  }
  return updateResult.value.message;
});

const VALID_SECTIONS = [
  "general",
  "usage",
  "models",
  "channels",
  ...(devSettingsEnabled ? ["skills"] : []),
  "security",
  "privacy",
  "about",
];

function normalizeSection(section: unknown) {
  if (section === "theme") return "general";
  if (section === "workspace") return "general";
  return typeof section === "string" && VALID_SECTIONS.includes(section) ? section : null;
}

// Initialise activeSection from the route param (e.g. /settings/models)
const initialSection = normalizeSection(route.params.section);
if (initialSection) {
  activeSection.value = initialSection;
}

// React to route-param changes while this view is mounted (e.g. user clicks
// "Open Model Settings" from the chat error panel while already on /settings).
watch(
  () => route.params.section,
  (section) => {
    const normalizedSection = normalizeSection(section);
    if (normalizedSection) {
      activeSection.value = normalizedSection;
    }
  },
);
const windowsNodeMxcFolderDraft = reactive<{ rw: string[]; ro: string[] }>({ rw: [], ro: [] });
const windowsNodeMxcFolderBaseline = reactive<{ rw: string[]; ro: string[] }>({ rw: [], ro: [] });
type WindowsNodeMxcStatus = Awaited<ReturnType<typeof window.openclaw.windowsNodeMxc.getStatus>>;
type WindowsNodeMxcMode = WindowsNodeMxcStatus["requestedMode"];
const windowsNodeMxcStatus = ref<WindowsNodeMxcStatus | null>(null);
const windowsNodeMxcStatusLoading = ref(false);
const windowsNodeMxcVerifiedAt = ref<number | null>(null);
let unsubscribeMxcDisplay: (() => void) | undefined;
let mxcDisplayRevision = 0;
const windowsNodeMxcStatusError = ref("");
const windowsNodeMxcApplying = ref(false);
const windowsNodeMxcFolderApplying = ref(false);
const windowsNodeMxcFolderEditing = ref(false);
const windowsNodeMxcEnabledDraft = ref(false);
const windowsNodeMxcEnabledBaseline = ref<boolean | null>(null);
const commandConsentDraft = ref<"ask-when-needed" | "allow-always">("ask-when-needed");
const commandConsentLoaded = ref(false);
const windowsNodeMxcControlsBusy = computed(
  () => windowsNodeMxcApplying.value || windowsNodeMxcFolderEditing.value,
);
const windowsNodeMxcTransitionPhases = new Set<string>([
  "updating-folders",
  "updating-consent",
  "updating-model",
  "connecting-weixin",
  "disconnecting-weixin",
  ...windowsNodeMxcModeTransitionPhases,
]);

const windowsNodeMxcUnavailable = computed(() => {
  const status = windowsNodeMxcStatus.value;
  return (
    !!status &&
    !status.desiredEnabled &&
    !!status.probe &&
    status.probe.outcome === "unsupported" &&
    status.probe.windowsUnsupported === true
  );
});

const windowsNodeMxcToggleDisabled = computed(
  () =>
    !windowsNodeMxcStatus.value ||
    windowsNodeMxcControlsBusy.value ||
    windowsNodeMxcTransitionPhases.has(windowsNodeMxcStatus.value.lifecycleState.phase) ||
    (!windowsNodeMxcStatus.value.desiredEnabled &&
      (!!windowsNodeMxcStatusError.value || windowsNodeMxcUnavailable.value)),
);

const windowsNodeMxcFullyOff = computed(() => {
  const status = windowsNodeMxcStatus.value;
  return (
    status?.requestedMode === "off" &&
    !status.desiredEnabled &&
    !status.effectiveEnabled &&
    status.effectiveStrength === "off" &&
    status.lifecycleState.phase === "idle" &&
    !status.lifecycleState.detail &&
    status.activationLeaseMode !== "diagnostic" &&
    !status.hooks.pausedByMxc &&
    !status.folderPolicyRecovery?.lastError &&
    !windowsNodeMxcStatusError.value
  );
});

const windowsNodeMxcProtectionActive = computed(() => {
  const status = windowsNodeMxcStatus.value;
  return (
    !!status?.effectiveEnabled &&
    status.effectiveStrength !== "off" &&
    status.lifecycleState.phase === "active" &&
    !windowsNodeMxcStatusError.value
  );
});

const windowsNodeMxcProtectionLabel = computed(() => {
  const status = windowsNodeMxcStatus.value;
  if (!status || windowsNodeMxcFullyOff.value) {
    return t("settings.windowsNodeMxcProtectionOff");
  }
  if (windowsNodeMxcTransitionPhases.has(status.lifecycleState.phase)) {
    return t(
      status.requestedMode === "off"
        ? "settings.windowsNodeMxcStopping"
        : "settings.windowsNodeMxcStarting",
    );
  }
  return t("settings.windowsNodeMxcActionRequired");
});

const windowsNodeMxcProtectionClass = computed(() => {
  const status = windowsNodeMxcStatus.value;
  return !status || windowsNodeMxcFullyOff.value ? "mxc-state-neutral" : "mxc-state-blocked";
});

const windowsNodeMxcProtectionDetail = computed(() => {
  const status = windowsNodeMxcStatus.value;
  if (!status || windowsNodeMxcFullyOff.value || windowsNodeMxcProtectionActive.value) {
    return "";
  }
  const phase = t(`settings.windowsNodeMxcLifecyclePhase.${status.lifecycleState.phase}`);
  return status.lifecycleState.detail ? `${phase} · ${status.lifecycleState.detail}` : phase;
});

const windowsNodeMxcCompactStatus = computed(() => {
  const status = windowsNodeMxcStatus.value;
  if (!status || windowsNodeMxcFullyOff.value) {
    return t("settings.windowsNodeMxcCompactOff");
  }
  return t("settings.windowsNodeMxcCompactStatus", {
    mode: windowsNodeMxcModeLabel(status.requestedMode),
    state: windowsNodeMxcProtectionLabel.value,
  });
});

function windowsNodeMxcModeLabel(mode: WindowsNodeMxcMode) {
  return t(mode === "off" ? "settings.windowsNodeMxcModeOff" : "settings.windowsNodeMxcModeFull");
}

const windowsNodeMxcFolderDraftDirty = computed(
  () => policyIdentity(windowsNodeMxcFolderDraft) !== policyIdentity(windowsNodeMxcFolderBaseline),
);
const windowsNodeMxcModeDraftDirty = computed(
  () =>
    windowsNodeMxcEnabledBaseline.value !== null &&
    windowsNodeMxcEnabledDraft.value !== windowsNodeMxcEnabledBaseline.value,
);
const commandConsentDraftDirty = computed(
  () => commandConsentLoaded.value && commandConsentDraft.value !== settings.commandConsentMode,
);
const windowsNodeMxcDraftDirty = computed(
  () =>
    windowsNodeMxcModeDraftDirty.value ||
    windowsNodeMxcFolderDraftDirty.value ||
    commandConsentDraftDirty.value,
);
const windowsNodeMxcApplyWarnings = computed(() => {
  if (!windowsNodeMxcDraftDirty.value) return [];
  const warnings: string[] = [];
  if (windowsNodeMxcFolderDraftDirty.value) {
    warnings.push(
      t(
        windowsNodeMxcEnabledBaseline.value
          ? "settings.windowsNodeMxcApplyFoldersImpact"
          : "settings.windowsNodeMxcSaveFoldersImpact",
      ),
    );
  }
  if (commandConsentDraftDirty.value) {
    warnings.push(
      t("settings.commandConsentApplyImpact", {
        mode: t(
          commandConsentDraft.value === "allow-always"
            ? "settings.commandConsentAllowAlways"
            : "settings.commandConsentAskWhenNeeded",
        ),
      }),
    );
  }
  warnings.push(
    t(
      windowsNodeMxcModeDraftDirty.value
        ? windowsNodeMxcFolderDraftDirty.value
          ? "settings.windowsNodeMxcApplyFoldersBeforeRestart"
          : "settings.windowsNodeMxcApplyRestart"
        : "settings.windowsNodeMxcApplyWithoutRestart",
    ),
  );
  return warnings;
});
const windowsNodeMxcApplyDisabled = computed(
  () =>
    !windowsNodeMxcStatus.value ||
    windowsNodeMxcControlsBusy.value ||
    windowsNodeMxcTransitionPhases.has(windowsNodeMxcStatus.value.lifecycleState.phase) ||
    (windowsNodeMxcModeDraftDirty.value && windowsNodeMxcToggleDisabled.value) ||
    (commandConsentDraftDirty.value && chatStore.streaming),
);

function policyIdentity(policy: { rw: string[]; ro: string[] }) {
  const normalize = (values: string[]) =>
    values
      .map((value) => value.toLowerCase())
      .sort()
      .join("\n");
  return `${normalize(policy.rw)}\u0000${normalize(policy.ro)}`;
}

function replaceWindowsNodeMxcFolderDraft(policy: { rw: string[]; ro: string[] }) {
  windowsNodeMxcFolderDraft.rw.splice(0, windowsNodeMxcFolderDraft.rw.length, ...policy.rw);
  windowsNodeMxcFolderDraft.ro.splice(0, windowsNodeMxcFolderDraft.ro.length, ...policy.ro);
}

function replaceWindowsNodeMxcFolderBaseline(policy: { rw: string[]; ro: string[] }) {
  windowsNodeMxcFolderBaseline.rw.splice(0, windowsNodeMxcFolderBaseline.rw.length, ...policy.rw);
  windowsNodeMxcFolderBaseline.ro.splice(0, windowsNodeMxcFolderBaseline.ro.length, ...policy.ro);
}

function updateWindowsNodeMxcStatus(status: WindowsNodeMxcStatus, replaceFolderDraft = false) {
  if (!windowsNodeMxcModeDraftDirty.value && !windowsNodeMxcApplying.value) {
    windowsNodeMxcEnabledDraft.value = status.desiredEnabled;
  }
  windowsNodeMxcEnabledBaseline.value = status.desiredEnabled;
  windowsNodeMxcStatus.value = status;
  windowsNodeMxcStatusError.value = "";
  const effectiveFolders = {
    rw: status.folders.filter((entry) => entry.access === "rw").map((entry) => entry.path),
    ro: status.folders.filter((entry) => entry.access === "ro").map((entry) => entry.path),
  };
  if (
    (!windowsNodeMxcFolderDraftDirty.value && !windowsNodeMxcFolderEditing.value) ||
    replaceFolderDraft
  ) {
    replaceWindowsNodeMxcFolderDraft(effectiveFolders);
  }
  replaceWindowsNodeMxcFolderBaseline(effectiveFolders);
}

async function loadWindowsNodeMxcStatus() {
  if (windowsNodeMxcStatusLoading.value) return;
  windowsNodeMxcStatusLoading.value = true;
  windowsNodeMxcStatusError.value = "";
  try {
    if (typeof window.openclaw.windowsNodeMxc.getDisplayStatus === "function") {
      const revision = mxcDisplayRevision;
      const snapshot = await window.openclaw.windowsNodeMxc.getDisplayStatus();
      if (revision === mxcDisplayRevision) applyWindowsNodeMxcDisplayStatus(snapshot);
    } else {
      const status = await window.openclaw.windowsNodeMxc.getStatus();
      updateWindowsNodeMxcStatus(status);
    }
  } catch (error) {
    windowsNodeMxcStatusError.value = error instanceof Error ? error.message : String(error);
    ElMessage.error(windowsNodeMxcStatusError.value);
  } finally {
    if (
      typeof window.openclaw.windowsNodeMxc.getDisplayStatus !== "function" ||
      windowsNodeMxcStatusError.value
    )
      windowsNodeMxcStatusLoading.value = false;
  }
}

function applyWindowsNodeMxcDisplayStatus(
  snapshot: Awaited<ReturnType<typeof window.openclaw.windowsNodeMxc.getDisplayStatus>>,
) {
  if (snapshot.status) updateWindowsNodeMxcStatus(snapshot.status);
  else windowsNodeMxcStatus.value = null;
  windowsNodeMxcVerifiedAt.value = snapshot.verifiedAt;
  windowsNodeMxcStatusLoading.value = snapshot.refreshing;
  windowsNodeMxcStatusError.value = snapshot.error ?? "";
}

function stageWindowsNodeMxcEnabled(value: boolean | string | number) {
  if (windowsNodeMxcToggleDisabled.value || typeof value !== "boolean") return;
  windowsNodeMxcEnabledDraft.value = value;
}

function cancelWindowsNodeMxcChanges() {
  if (windowsNodeMxcControlsBusy.value) return;
  windowsNodeMxcEnabledDraft.value = windowsNodeMxcEnabledBaseline.value ?? false;
  replaceWindowsNodeMxcFolderDraft(windowsNodeMxcFolderBaseline);
  commandConsentDraft.value = settings.commandConsentMode;
}

function showWindowsNodeMxcFolderPolicyError(reason: string) {
  const keyByReason: Record<string, string> = {
    duplicate: "settings.windowsNodeMxcFolderDuplicate",
    "path-nonlocal": "settings.windowsNodeMxcFolderNonlocal",
    "path-not-found": "settings.windowsNodeMxcFolderMissing",
    "path-reparse-point": "settings.windowsNodeMxcFolderReparse",
    "acl-failed": "settings.windowsNodeMxcFolderAclFailed",
    "folder-not-configured": "settings.windowsNodeMxcFolderNotConfigured",
  };
  ElMessage.error(t(keyByReason[reason] ?? "settings.windowsNodeMxcFolderMutationFailed"));
}

async function addWindowsNodeMxcFolder(access: "rw" | "ro") {
  if (windowsNodeMxcControlsBusy.value) return;
  windowsNodeMxcFolderEditing.value = true;
  try {
    const result = await window.openclaw.windowsNodeMxc.stageFolder({
      access,
      draft: {
        rw: [...windowsNodeMxcFolderDraft.rw],
        ro: [...windowsNodeMxcFolderDraft.ro],
      },
    });
    if (result.canceled) return;
    if (!result.ok) {
      showWindowsNodeMxcFolderPolicyError(result.reason ?? "");
      return;
    }
    replaceWindowsNodeMxcFolderDraft(result.dirs);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : String(error));
  } finally {
    windowsNodeMxcFolderEditing.value = false;
  }
}

async function changeWindowsNodeMxcFolderAccess(dir: string, access: "rw" | "ro") {
  if (windowsNodeMxcControlsBusy.value) return;
  windowsNodeMxcFolderEditing.value = true;
  try {
    const next = {
      rw: windowsNodeMxcFolderDraft.rw.filter((entry) => entry !== dir),
      ro: windowsNodeMxcFolderDraft.ro.filter((entry) => entry !== dir),
    };
    next[access].push(dir);
    replaceWindowsNodeMxcFolderDraft(
      await window.openclaw.windowsNodeMxc.validateFolderPolicy(next),
    );
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : String(error));
  } finally {
    windowsNodeMxcFolderEditing.value = false;
  }
}

async function removeWindowsNodeMxcFolder(dir: string, access: "rw" | "ro") {
  if (windowsNodeMxcControlsBusy.value) return;
  windowsNodeMxcFolderEditing.value = true;
  try {
    const next = {
      rw: [...windowsNodeMxcFolderDraft.rw],
      ro: [...windowsNodeMxcFolderDraft.ro],
    };
    next[access] = next[access].filter((entry) => entry !== dir);
    replaceWindowsNodeMxcFolderDraft(
      await window.openclaw.windowsNodeMxc.validateFolderPolicy(next),
    );
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : String(error));
  } finally {
    windowsNodeMxcFolderEditing.value = false;
  }
}

async function applyWindowsNodeMxcChanges() {
  if (windowsNodeMxcApplyDisabled.value || !windowsNodeMxcDraftDirty.value) return;
  const enabled = windowsNodeMxcEnabledDraft.value;
  const previousEnabled = windowsNodeMxcEnabledBaseline.value;
  const previousFolders = policyIdentity(windowsNodeMxcFolderBaseline);
  const modeChanged = windowsNodeMxcModeDraftDirty.value;
  const foldersChanged = windowsNodeMxcFolderDraftDirty.value;
  const consentChanged = commandConsentDraftDirty.value;
  const consent = commandConsentDraft.value;
  const folders = {
    rw: [...windowsNodeMxcFolderDraft.rw],
    ro: [...windowsNodeMxcFolderDraft.ro],
  };
  windowsNodeMxcApplying.value = true;
  let consentAttempted = false;
  try {
    if (
      !windowsNodeMxcStatus.value ||
      windowsNodeMxcTransitionPhases.has(windowsNodeMxcStatus.value.lifecycleState.phase) ||
      previousEnabled !== windowsNodeMxcEnabledBaseline.value ||
      (foldersChanged && previousFolders !== policyIdentity(windowsNodeMxcFolderBaseline)) ||
      (consentChanged && chatStore.streaming)
    ) {
      throw new Error(t("settings.windowsNodeMxcChangesStale"));
    }
    if (foldersChanged) {
      windowsNodeMxcFolderApplying.value = true;
      if (previousEnabled) {
        updateWindowsNodeMxcStatus(
          await window.openclaw.windowsNodeMxc.applyFolderPolicy(folders),
          true,
        );
      } else {
        const saved = await window.openclaw.windowsNodeMxc.setFolderPolicy(folders);
        replaceWindowsNodeMxcFolderDraft(saved);
        replaceWindowsNodeMxcFolderBaseline(saved);
      }
      windowsNodeMxcFolderApplying.value = false;
    }
    if (consentChanged) {
      consentAttempted = true;
      settings.commandConsentMode = await window.openclaw.commandConsent.setMode(consent);
      if (settings.commandConsentMode !== consent) {
        throw new Error(t("settings.windowsNodeMxcChangesNotApplied"));
      }
    }
    if (modeChanged) {
      const status = await window.openclaw.windowsNodeMxc.setEnabled({ enabled });
      updateWindowsNodeMxcStatus(status ?? (await window.openclaw.windowsNodeMxc.getStatus()));
      if (windowsNodeMxcEnabledBaseline.value !== enabled) {
        throw new Error(t("settings.windowsNodeMxcChangesNotApplied"));
      }
    } else if (consentChanged || (foldersChanged && !previousEnabled)) {
      updateWindowsNodeMxcStatus(await window.openclaw.windowsNodeMxc.getStatus());
    }
  } catch (error) {
    if (error === "cancel" || error === "close") return;
    ElMessage.error(error instanceof Error ? error.message : String(error));
    if (consentAttempted) {
      try {
        const saved = await window.openclaw.settings.get();
        settings.commandConsentMode = saved.commandConsentMode ?? "ask-when-needed";
      } catch (refreshError) {
        ElMessage.error(
          refreshError instanceof Error ? refreshError.message : String(refreshError),
        );
      }
    }
    await loadWindowsNodeMxcStatus();
  } finally {
    windowsNodeMxcFolderApplying.value = false;
    windowsNodeMxcApplying.value = false;
  }
}

function stagePreviousWindowsNodeMxcFolderPolicy() {
  if (windowsNodeMxcControlsBusy.value) return;
  const previous = windowsNodeMxcStatus.value?.folderPolicyRecovery?.previous;
  if (previous) replaceWindowsNodeMxcFolderDraft(previous);
}

const settings = reactive({
  commandConsentMode: "ask-when-needed" as "ask-when-needed" | "allow-always",
  language: "en-US",
  autoStart: false,
  minimizeToTray: false,
  themeMode: "light",
  privacyLevel: "basic" as PrivacyLevel,
});

const piiToggles = reactive({
  phone: false,
  idCard: false,
  bankCard: false,
  email: false,
  apiKey: false,
});

// --- Models & API state ---
const customModels = ref<ConfiguredModel[]>([]);
const modelFormSelections = ref<Record<string, string>>({});
const selectedModel = ref("");
const copilotModelsLoading = ref(false);
const copilotAuthenticated = ref(false);
const hasCopilotAuthProfile = ref(false);
const copilotDisconnecting = ref(false);
const switchingModelRef = ref("");
const removingModelRef = ref("");
let copilotModelsGeneration = 0;
const showProviderSetup = ref(false);
const editingProviderKey = ref("");
const editingModelRef = ref("");
const providerSaving = ref(false);
const modelStatusError = ref("");
const localFileStatus = ref(new Map<string, LocalModelFileStatus>());
const localCatalog = ref<LocalModelCatalogEntry[]>([]);
const localProviderReady = ref(false);
const localSelection = ref("");
const localSelecting = ref(false);
const sessionRecovery = ref<SessionModelRecovery | null>(null);
const sessionRecovering = ref(false);
const providerCatalog = useProviderModelCatalog();
const providerCatalogInputs = ref<ConfiguredCatalogs>({});
const providerCatalogLoading = ref(false);
let providerCatalogRevision = 0;
const providerCatalogError = computed(() => providerCatalog.errors(providerCatalogInputs.value));
const modelOptions = computed(() =>
  mergeLocalModelCatalog(
    providerCatalog.merge(customModels.value, providerCatalogInputs.value),
    localCatalog.value,
  ).filter((model) => {
    if (model.providerKey !== "llama-cpp") return true;
    const modelRef = getModelRef(model);
    const fileStatus =
      localCatalog.value.find((entry) => entry.modelRef === modelRef)?.fileStatus ??
      localFileStatus.value.get(modelRef);
    return fileStatus === "present" || fileStatus === "external";
  }),
);
function modelOptionStatus(model: ConfiguredModel): string {
  const preset = localCatalog.value.find((entry) => entry.modelRef === getModelRef(model));
  if (preset && localOperation.value?.busy && localOperation.value.modelRef === preset.modelRef) {
    return t(
      localOperation.value.download && localOperation.value.step?.type !== "confirm"
        ? "fixedLocal.downloading"
        : "fixedLocal.preparing",
    );
  }
  return preset?.fileStatus === "external" ? t("modelManager.external") : "";
}
let localSnapshotRevision = 0;
const providerCards = computed(() => {
  const keys = new Set([
    "github-copilot",
    ...MANAGED_MODEL_PROVIDERS.map((provider) => provider.id),
    "llama-cpp",
    ...customModels.value.map((model) => model.providerKey),
  ]);
  return [...keys].filter(isModelProviderEnabled).map((key) => {
    const models = customModels.value.filter((model) => model.providerKey === key);
    return {
      key,
      label:
        key === "llama-cpp"
          ? t("localModel.title")
          : key === "custom"
            ? t("modelManager.compatibleApi")
            : providerName(key),
      models,
      signupUrl: getManagedModelProvider(key)?.signupUrl ?? "",
      editableModels: key === "github-copilot" || getManagedModelProvider(key) ? [] : models,
      configured:
        key === "github-copilot"
          ? Boolean(models.length || copilotAuthenticated.value || hasCopilotAuthProfile.value)
          : Boolean(models.length || providerCatalogInputs.value[key]),
      removable:
        key === "llama-cpp"
          ? Boolean(localProviderReady.value || providerCatalogInputs.value[key])
          : Boolean(getManagedModelProvider(key) && providerCatalogInputs.value[key]),
      missing: models.some((model) => localFileStatus.value.get(getModelRef(model)) === "missing"),
    };
  });
});
const editingFamily = computed(
  () =>
    getManagedModelProvider(editingProviderKey.value)?.id ??
    (editingProviderKey.value === "github-copilot" ? "github-copilot" : "custom"),
);
const providerPrefill = computed(() => {
  const model = customModels.value.find((item) => getModelRef(item) === editingModelRef.value);
  if (!model) {
    const providerKey = editingProviderKey.value;
    const connection = providerCatalogInputs.value[providerKey];
    const provider = getManagedModelProvider(providerKey);
    if (!connection || !provider) return null;
    const normalizedBase = connection.baseUrl.trim().replace(/\/+$/, "").toLowerCase();
    const upgradedBaseUrl =
      provider.id === "minimax" &&
      (normalizedBase === "https://api.minimax.cn/v1" ||
        normalizedBase === "https://api.minimaxi.com/v1")
        ? provider.baseUrl
        : connection.baseUrl;
    return {
      familyId: provider.id,
      providerKey,
      modelName: "",
      baseUrl: upgradedBaseUrl,
      apiKey: connection.apiKey,
      apiFormat: provider.apiFormat,
    };
  }
  return {
    familyId: editingFamily.value,
    providerKey: model.providerKey,
    modelName: model.id,
    displayName: model.name,
    baseUrl: model.baseUrl ?? "",
    apiKey: model.apiKey ?? "",
    apiFormat: model.apiFormat ?? ("openai-chat" as const),
    reasoningEffort: model.reasoningEffort,
    input: model.input,
  };
});
const showLocalSetup = ref(false);
const localTargetModel = ref<string>();
const defaultAgentOverride = ref<ReturnType<typeof getDefaultAgentModelOverride>>(null);
const removableLocalConnections = computed(() =>
  customModels.value
    .filter(
      (model) =>
        model.providerKey === "llama-cpp" &&
        getModelRef(model) !== selectedModel.value &&
        getModelRef(model) !== defaultAgentOverride.value?.modelRef,
    )
    .map((model) => ({ modelRef: getModelRef(model), name: model.name })),
);
const cloudTransition = ref(false);
const defaultModelCapabilities = ref<DefaultModelCapabilities | null>(null);
const savingDefaultThinking = ref(false);
let defaultCapabilitiesRevision = 0;
const activeDefaultCapabilities = computed(() =>
  defaultModelCapabilities.value && defaultModelCapabilities.value.modelRef === selectedModel.value
    ? defaultModelCapabilities.value
    : null,
);
const defaultThinkingOptions = computed(() =>
  buildDefaultThinkingOptions(activeDefaultCapabilities.value, t),
);
const showDefaultThinkingControl = computed(() =>
  Boolean(selectedModel.value && defaultThinkingOptions.value.length > 0),
);
const selectedDefaultThinking = computed(
  () => activeDefaultCapabilities.value?.configuredThinking ?? DEFAULT_THINKING_SENTINEL,
);
let modelViewDisposed = false;
const modelActionBusy = computed(() =>
  Boolean(
    switchingModelRef.value ||
    removingModelRef.value ||
    copilotDisconnecting.value ||
    cloudTransition.value ||
    providerSaving.value ||
    savingDefaultThinking.value ||
    sessionRecovering.value ||
    localSelecting.value,
  ),
);
const modelMutationBlocked = computed(() =>
  Boolean(
    switchingModelRef.value ||
    removingModelRef.value ||
    copilotDisconnecting.value ||
    cloudTransition.value ||
    providerSaving.value ||
    savingDefaultThinking.value ||
    sessionRecovery.value ||
    sessionRecovering.value ||
    localSelecting.value ||
    chatStore.streaming ||
    localOperation.value?.busy,
  ),
);
function openLocalModel(modelRef?: string) {
  if (modelActionBusy.value) return;
  localTargetModel.value = modelRef;
  showLocalSetup.value = true;
  void nextTick(() => {
    document
      .getElementById("provider-panel-llama-cpp")
      ?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  });
}

async function prepareCloudChange(): Promise<boolean> {
  cloudTransition.value = true;
  try {
    const release = await releaseLocalModelSetup(
      window.openclaw.model.local,
      confirmLocalModelSwitch,
      () => !modelViewDisposed,
    );
    await refreshLocalOperation();
    if (release === "pending") {
      ElMessage.info(t("localModel.setupFinishing"));
      showLocalSetup.value = true;
      return false;
    }
    return release === "ready" && !modelViewDisposed;
  } finally {
    cloudTransition.value = false;
  }
}

function isProviderExpanded(key: string): boolean {
  return key === "llama-cpp"
    ? showLocalSetup.value
    : showProviderSetup.value && editingProviderKey.value === key;
}

function toggleProvider(key: string): void {
  if (modelActionBusy.value) return;
  if (isProviderExpanded(key)) {
    if (key === "llama-cpp") showLocalSetup.value = false;
    else showProviderSetup.value = false;
  } else if (key === "llama-cpp") openLocalModel();
  else openCloudSetup(key);
}

function openCloudSetup(providerKey: string, model?: ConfiguredModel): void {
  if (modelActionBusy.value) return;
  editingProviderKey.value = providerKey;
  const entry =
    model ??
    customModels.value.find(
      (item) =>
        item.providerKey === providerKey &&
        getModelRef(item) === modelFormSelections.value[providerKey],
    ) ??
    customModels.value.find((item) => item.providerKey === providerKey);
  editingModelRef.value = entry ? getModelRef(entry) : `new:${providerKey}`;
  showProviderSetup.value = true;
}
watch(
  () => route.query?.provider,
  (provider) => {
    if (provider === "llama-cpp") openLocalModel();
  },
  { immediate: true },
);

// --- Web search providers ---
const searchProviders: {
  id: SearchProviderId;
  name: string;
  placeholder: string;
  link: string;
  requiresKey: boolean;
}[] = [
  {
    id: "parallel-free",
    name: "Parallel",
    placeholder: "",
    link: "https://parallel.ai/",
    requiresKey: false,
  },
  {
    id: "brave",
    name: "Brave",
    placeholder: "BSA...",
    link: "https://brave.com/search/api/",
    requiresKey: true,
  },
  {
    id: "tavily",
    name: "Tavily",
    placeholder: "tvly-...",
    link: "https://tavily.com/",
    requiresKey: true,
  },
];
const searchProvider = ref<SearchProviderId>("parallel-free");
const searchKeys = reactive<Record<SearchProviderId, string>>({
  "parallel-free": "",
  brave: "",
  tavily: "",
});
// The provider metadata (placeholder, docs link) for the currently selected provider.
const activeSearchProvider = computed(
  () => searchProviders.find((p) => p.id === searchProvider.value) ?? searchProviders[0],
);
const searchConfigured = ref(false);
type SearchSaveStatus = "idle" | "saving" | "saved" | "error" | "invalid";
const searchSaveStatus = ref<SearchSaveStatus>("idle");
const searchSaveError = ref("");
const searchStage = ref<SearchSetupStage>("preparing");
const searchElapsedSeconds = ref(0);
const searchStageLabels: Record<SearchSetupStage, string> = {
  preparing: "settings.searchPreparing",
  fetching: "settings.searchFetching",
  installing: "settings.searchInstalling",
  activating: "settings.searchActivating",
  verifying: "settings.searchVerifying",
};
let searchFormGeneration = 0;
let searchProgressTimer: ReturnType<typeof setInterval> | undefined;
let unsubscribeSearchProgress: (() => void) | undefined;
watch(
  searchSaveStatus,
  (status) => {
    clearInterval(searchProgressTimer);
    searchProgressTimer = undefined;
    if (status !== "saving") return;
    searchStage.value = "preparing";
    searchElapsedSeconds.value = 0;
    const started = performance.now();
    searchProgressTimer = setInterval(() => {
      searchElapsedSeconds.value = Math.floor((performance.now() - started) / 1000);
    }, 1000);
  },
  { flush: "sync" },
);
const searchSaveStatusClass = computed(() => {
  if (searchSaveStatus.value === "saved") return "status-indicator--ok";
  if (searchSaveStatus.value === "saving") return "status-indicator--muted";
  return "status-indicator--error";
});
const searchSaveStatusText = computed(() => {
  if (searchSaveStatus.value === "saving")
    return t("settings.searchProgress", {
      stage: t(searchStageLabels[searchStage.value]),
      seconds: searchElapsedSeconds.value,
    });
  if (searchSaveStatus.value === "saved") return t("settings.saved");
  if (searchSaveStatus.value === "invalid") return searchSaveError.value;
  if (searchSaveStatus.value === "error") return t("settings.searchSaveFailed");
  return "";
});
const searchAutosave = createSearchAutosave({
  persist: persistSearchConfig,
  saving() {
    searchSaveError.value = "";
    searchSaveStatus.value = "saving";
  },
  saved(_request, current) {
    searchConfigured.value = true;
    if (current) {
      searchSaveError.value = "";
      searchSaveStatus.value = "saved";
    }
  },
  failed(error) {
    searchSaveStatus.value = "error";
    ElMessage.error(t("settings.saveFailed", { error: formatModelError(error, t) }));
  },
});
watch(
  [searchProvider, () => searchKeys[searchProvider.value]],
  () => {
    searchFormGeneration += 1;
    searchAutosave.invalidate();
    searchSaveError.value = "";
    searchSaveStatus.value = "idle";
  },
  { flush: "sync" },
);

// --- Usage state ---
interface UsageStats {
  totalSpend: number;
  maxBudget: number | null;
  modelSpend: Record<string, number>;
  keyName: string;
  budgetDuration: string | null;
  budgetResetAt: string | null;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  totalRequests: number;
  modelBreakdown: Record<
    string,
    { requests: number; promptTokens: number; completionTokens: number; spend: number }
  >;
  dailySpend: Record<string, number>;
  hasDetailedLogs: boolean;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  sessionCount?: number;
  toolCalls?: number;
  /** CNY per 1 USD, provided by the main process to convert relayed USD spend. */
  exchangeRate?: number;
  /** Display currency code for spend values (e.g. "CNY"). */
  currency?: string;
}
const usageData = ref<UsageStats | null>(null);
const usageLoading = ref(false);
const usageError = ref("");

// The gateway relays spend in USD; convert to CNY for display using the live rate
// from the main process (defaults to the fallback rate until stats load).
// Fallback mirrors USD_TO_CNY_FALLBACK_RATE in the main process (approx. 2026 rate).
const USD_TO_CNY_FALLBACK_RATE = 7.2;
function toCny(usd: number | null | undefined): number {
  const rate = usageData.value?.exchangeRate ?? USD_TO_CNY_FALLBACK_RATE;
  return (usd ?? 0) * rate;
}

const usageModelList = computed(() => {
  if (!usageData.value) return [];
  // Use detailed breakdown if available, otherwise fall back to modelSpend
  if (usageData.value.hasDetailedLogs && Object.keys(usageData.value.modelBreakdown).length) {
    return Object.entries(usageData.value.modelBreakdown).map(([name, d]) => ({
      name,
      requests: d.requests,
      promptTokens: d.promptTokens,
      completionTokens: d.completionTokens,
      spend: d.spend,
    }));
  }
  return Object.entries(usageData.value.modelSpend).map(([name, spend]) => ({
    name,
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    spend,
  }));
});

async function loadUsage() {
  usageLoading.value = true;
  usageError.value = "";
  try {
    usageData.value = await (window as any).openclaw.usage.getStats();
  } catch (err: any) {
    usageError.value = err.message || t("settings.usageLoadFailed");
    usageData.value = null;
  } finally {
    usageLoading.value = false;
  }
}

const svg = {
  general: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 5h3M10 5h7M3 10h7M14 10h3M3 15h2M9 15h8"/><circle cx="8" cy="5" r="2"/><circle cx="12" cy="10" r="2"/><circle cx="7" cy="15" r="2"/></svg>`,
  usage: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="12" width="3" height="5" rx="1"/><rect x="8.5" y="8" width="3" height="9" rx="1"/><rect x="14" y="4" width="3" height="13" rx="1"/></svg>`,
  models: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="9" height="9" rx="2"/><path d="M8 3v2.5M12 3v2.5M8 14.5V17M12 14.5V17M3 8h2.5M3 12h2.5M14.5 8H17M14.5 12H17"/><path d="m10 7 .7 2.3L13 10l-2.3.7L10 13l-.7-2.3L7 10l2.3-.7L10 7z"/></svg>`,
  channels: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="10" cy="10" r="1.5" fill="currentColor" stroke="none"/><path d="M6.8 6.8a4.5 4.5 0 0 0 0 6.4M13.2 6.8a4.5 4.5 0 0 1 0 6.4M4.4 4.4a8 8 0 0 0 0 11.2M15.6 4.4a8 8 0 0 1 0 11.2"/></svg>`,
  skills: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M7.5 3.5a2.5 2.5 0 0 1 5 0v2h2a2.5 2.5 0 1 1 0 5h-2v2a2.5 2.5 0 1 1-5 0v-2h-2a2.5 2.5 0 1 1 0-5h2v-2z"/></svg>`,
  security: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 2l6 3v5c0 4-2.5 6.5-6 8-3.5-1.5-6-4-6-8V5l6-3z"/><path d="M7.5 10l2 2 3.5-4"/></svg>`,
  privacy: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="9" width="12" height="9" rx="2"/><path d="M7 9V6a3 3 0 0 1 6 0v3"/><circle cx="10" cy="14" r="1" fill="currentColor" stroke="none"/></svg>`,
  about: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="7"/><path d="M10 9v5"/><circle cx="10" cy="6.5" r="0.75" fill="currentColor" stroke="none"/></svg>`,
};

const menuItems = computed(() => [
  { id: "general", label: t("settings.menu.general"), color: "#636366", svg: svg.general },
  { id: "usage", label: t("settings.menu.usage"), color: "#636366", svg: svg.usage },
  { id: "models", label: t("settings.menu.models"), color: "#636366", svg: svg.models },
  { id: "channels", label: t("settings.menu.channels"), color: "#636366", svg: svg.channels },
  ...(devSettingsEnabled
    ? [{ id: "skills", label: t("settings.menu.skills"), color: "#636366", svg: svg.skills }]
    : []),
  { id: "security", label: t("settings.menu.security"), color: "#636366", svg: svg.security },
  { id: "privacy", label: t("settings.menu.privacy"), color: "#636366", svg: svg.privacy },
  { id: "about", label: t("settings.menu.about"), color: "#636366", svg: svg.about },
]);

// --- Theme helpers ---
function applyTheme(mode: string) {
  const html = document.documentElement;
  html.classList.remove("light", "dark");
  if (mode === "system") {
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    html.classList.add(prefersDark ? "dark" : "light");
  } else {
    html.classList.add(mode);
  }
}

// --- Persist settings on change ---
watch(
  () => settings.language,
  (v) => {
    window.openclaw.settings.set("language", v);
    setLocale(v as Locale);
  },
);

watch(
  () => settings.autoStart,
  (v) => window.openclaw.settings.set("autoStart", v),
);
watch(
  () => settings.minimizeToTray,
  (v) => window.openclaw.settings.set("minimizeToTray", v),
);
watch(
  () => settings.themeMode,
  (v) => {
    window.openclaw.settings.set("themeMode", v);
    applyTheme(v);
  },
);

function currentPrivacyControls(): PrivacyControls {
  return { ...piiToggles };
}

function applyPrivacyControls(controls: PrivacyControls) {
  piiToggles.phone = controls.phone;
  piiToggles.idCard = controls.idCard;
  piiToggles.bankCard = controls.bankCard;
  piiToggles.email = controls.email;
  piiToggles.apiKey = controls.apiKey;
}

function persistPrivacyControls() {
  return window.openclaw.settings.set("privacyControls", currentPrivacyControls());
}

function setPrivacyLevel(level: PrivacyLevel) {
  settings.privacyLevel = level;
  applyPrivacyControls(hydratePrivacyControls(level));
  void Promise.all([window.openclaw.settings.set("privacyLevel", level), persistPrivacyControls()]);
}

// --- Auto-load data when tab is selected ---
watch(activeSection, (v) => {
  if (v === "usage" && !usageData.value && !usageLoading.value) {
    loadUsage();
  }
  if (v === "models" && !showProviderSetup.value) {
    void refreshModelsConfig();
  }
  if (v === "security") {
    void loadWindowsNodeMxcStatus();
  }
});

function configHasGitHubCopilotAuthProfile(config: unknown): boolean {
  if (!config || typeof config !== "object" || Array.isArray(config)) return false;
  const auth = (config as Record<string, unknown>).auth;
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) return false;
  const profiles = (auth as Record<string, unknown>).profiles;
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) return false;
  return Object.values(profiles).some(
    (profile) =>
      Boolean(profile) &&
      typeof profile === "object" &&
      !Array.isArray(profile) &&
      (profile as Record<string, unknown>).provider === "github-copilot",
  );
}

function applyModelsConfig(config: any): void {
  defaultAgentOverride.value = getDefaultAgentModelOverride(config);
  hasCopilotAuthProfile.value = configHasGitHubCopilotAuthProfile(config);
  const parsed = readConfiguredModels(config);
  customModels.value = parsed.models;
  selectedModel.value = parsed.primary;
  providerCatalogInputs.value = readConfiguredCatalogs(config);
  const revision = ++providerCatalogRevision;
  providerCatalogLoading.value = true;
  void providerCatalog.loadConfigured(providerCatalogInputs.value).finally(() => {
    if (!modelViewDisposed && revision === providerCatalogRevision)
      providerCatalogLoading.value = false;
  });
  void loadLocalFileStatus();
  void loadDefaultModelCapabilities(parsed.primary);
}

async function loadDefaultModelCapabilities(modelRef: string): Promise<void> {
  const revision = ++defaultCapabilitiesRevision;
  const trimmed = modelRef.trim();
  if (!trimmed) {
    defaultModelCapabilities.value = null;
    return;
  }
  if (defaultModelCapabilities.value?.modelRef !== trimmed) {
    defaultModelCapabilities.value = null;
  }
  const fetchCapabilities = window.openclaw?.model?.getDefaultCapabilities;
  if (typeof fetchCapabilities !== "function") return;
  try {
    const capabilities = await fetchCapabilities(trimmed);
    if (
      modelViewDisposed ||
      revision !== defaultCapabilitiesRevision ||
      selectedModel.value !== trimmed
    ) {
      return;
    }
    defaultModelCapabilities.value =
      capabilities && capabilities.modelRef === trimmed ? capabilities : null;
  } catch (error) {
    if (!modelViewDisposed && revision === defaultCapabilitiesRevision) {
      console.warn("[settings] Could not load default model capabilities:", error);
    }
  }
}

async function loadLocalFileStatus(): Promise<void> {
  const revision = ++localSnapshotRevision;
  localFileStatus.value = new Map();
  localProviderReady.value = false;
  try {
    const [result, capabilities] = await Promise.all([
      window.openclaw.model.local.getSnapshot(),
      window.openclaw.model.local.getCapabilities(),
    ]);
    if (modelViewDisposed || revision !== localSnapshotRevision) return;
    if (!result.ok) throw new Error(result.error);
    localCatalog.value = result.value.catalog ?? [];
    localFileStatus.value = new Map(
      result.value.models.map((model) => [model.modelRef, model.fileStatus ?? "unknown"]),
    );
    if (!capabilities.ok) throw new Error(capabilities.error);
    localProviderReady.value =
      capabilities.value.supported &&
      capabilities.value.plugin.installed &&
      capabilities.value.plugin.enabled &&
      capabilities.value.plugin.loaded !== false;
  } catch (error) {
    if (!modelViewDisposed && revision === localSnapshotRevision)
      modelStatusError.value = error instanceof Error ? error.message : String(error);
  }
}

async function loadSettingsGitHubCopilotModels(): Promise<void> {
  const generation = ++copilotModelsGeneration;
  copilotModelsLoading.value = true;

  try {
    const status = await window.openclaw.model.getGitHubCopilotStatus();
    if (generation !== copilotModelsGeneration) return;
    copilotAuthenticated.value = Boolean(status.authenticated);
    if (!status.authenticated) {
      copilotModelsLoading.value = false;
      return;
    }

    const models = await window.openclaw.model.listGitHubCopilotModels();
    if (generation !== copilotModelsGeneration) return;
    customModels.value = mergeGitHubCopilotModelEntries(customModels.value, models);
  } catch (error) {
    if (generation !== copilotModelsGeneration) return;
    console.warn("[settings] Could not load GitHub Copilot models:", error);
    modelStatusError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (generation === copilotModelsGeneration) copilotModelsLoading.value = false;
  }
}

async function refreshModelsConfig(): Promise<void> {
  try {
    modelStatusError.value = "";
    const [config, saved] = await Promise.all([
      window.openclaw.config.read(),
      window.openclaw.settings.get(),
    ]);
    modelFormSelections.value = saved?.modelFormSelections ?? {};
    if (!config) return;
    applyModelsConfig(config);
    void loadSettingsGitHubCopilotModels();
  } catch (error) {
    console.warn("[settings] Failed to refresh model configuration:", error);
    modelStatusError.value = error instanceof Error ? error.message : String(error);
  }
}

function handleSettingsWindowFocus(): void {
  if (activeSection.value === "models" && !showProviderSetup.value) {
    void refreshModelsConfig();
  } else if (activeSection.value === "security") {
    void loadWindowsNodeMxcStatus();
  }
}

watch(showProviderSetup, (visible, wasVisible) => {
  if (wasVisible && !visible) {
    editingProviderKey.value = "";
    void refreshModelsConfig();
  }
});
watch(showLocalSetup, (visible, wasVisible) => {
  if (wasVisible && !visible) void refreshModelsConfig();
});

onMounted(async () => {
  unsubscribeMxcDisplay = window.openclaw.windowsNodeMxc.onDisplayStatus?.((snapshot) => {
    mxcDisplayRevision++;
    applyWindowsNodeMxcDisplayStatus(snapshot);
  });
  window.addEventListener("focus", handleSettingsWindowFocus);
  if (typeof window.openclaw.app?.getInfo === "function") {
    void window.openclaw.app
      .getInfo()
      .then((info) => {
        if (!modelViewDisposed && info?.version) appBuildInfo.value = info;
      })
      .catch(() => {});
  }
  if (activeSection.value === "security") {
    void loadWindowsNodeMxcStatus();
  }
  // Load persisted app settings
  const saved = await window.openclaw.settings.get();
  if (saved) {
    modelFormSelections.value = saved.modelFormSelections ?? {};
    settings.commandConsentMode = saved.commandConsentMode ?? "ask-when-needed";
    commandConsentDraft.value = settings.commandConsentMode;
    commandConsentLoaded.value = true;
    settings.language = saved.language ?? "en-US";
    settings.autoStart = saved.autoStart ?? false;
    settings.minimizeToTray = saved.minimizeToTray ?? false;
    settings.themeMode = saved.themeMode ?? "light";
    const savedPrivacyLevel: string | undefined = saved.privacyLevel;
    settings.privacyLevel = savedPrivacyLevel === "strict" ? "strict" : "basic";
    applyPrivacyControls(hydratePrivacyControls(settings.privacyLevel, saved.privacyControls));
    await persistPrivacyControls();
    if (savedPrivacyLevel === "balanced") {
      await window.openclaw.settings.set("privacyLevel", "basic");
    }
  }

  // Load existing model config
  const config = await window.openclaw.config.read();
  if (config) {
    applyModelsConfig(config);
    void loadSettingsGitHubCopilotModels();
  }

  // Load web search provider configuration
  if (!searchAutosave.isDisposed()) loadSearchConfig(config);
});

onUnmounted(() => {
  searchAutosave.dispose();
  clearInterval(searchProgressTimer);
  unsubscribeSearchProgress?.();
  unsubscribeMxcDisplay?.();
  window.removeEventListener("focus", handleSettingsWindowFocus);
  copilotModelsGeneration += 1;
  localSnapshotRevision += 1;
  providerCatalogRevision += 1;
  defaultCapabilitiesRevision += 1;
  modelViewDisposed = true;
});

// --- Model & Gateway actions ---

async function handleProviderConfigured(): Promise<void> {
  await refreshModelsConfig();
  ElMessage.success(t("settings.providerConfigured"));
}

async function handleLocalModelSelected(): Promise<void> {
  const model = localSelection.value;
  await refreshModelsConfig();
  ElMessage.success(t("settings.modelSwitched", { model }));
}

async function selectModel(modelRef: string) {
  if (modelActionBusy.value || chatStore.streaming || sessionRecovery.value) return;
  if (!modelOptions.value.some((model) => getModelRef(model) === modelRef)) {
    ElMessage.error(t("settings.configSaveFailed", { error: `Unknown model "${modelRef}"` }));
    return;
  }
  if (modelRef.startsWith("llama-cpp/")) {
    if (isManagedLocalModel(modelRef)) {
      if (!localProviderReady.value) {
        openLocalModel();
        return;
      }
      localSelection.value = modelRef;
      return;
    }
    openLocalModel(modelRef);
    return;
  }
  try {
    if (!(await prepareCloudChange())) return;
    switchingModelRef.value = modelRef;
    const expectedConfig = await window.openclaw.config.read();
    if (chatStore.streaming || localOperation.value?.busy)
      throw new Error(t("localModel.operationBusy"));
    const selected = await window.openclaw.model.selectDefault({ modelRef, expectedConfig });
    if (selected.modelRef !== modelRef)
      throw new Error("The Gateway did not confirm the selected default model");
    await refreshModelsConfig();
    ElMessage.success(t("settings.modelSwitched", { model: modelRef }));
  } catch (error) {
    ElMessage.error(formatModelError(error, t));
    await refreshModelsConfig();
  } finally {
    switchingModelRef.value = "";
  }
}

async function selectDefaultThinking(rawValue: string): Promise<void> {
  if (modelMutationBlocked.value || !selectedModel.value) return;
  const modelRef = selectedModel.value;
  const slash = modelRef.indexOf("/");
  if (slash <= 0 || slash === modelRef.length - 1) return;
  const providerKey = modelRef.slice(0, slash);
  const nextThinking: ModelReasoningEffort | null =
    rawValue === DEFAULT_THINKING_SENTINEL || !rawValue ? null : (rawValue as ModelReasoningEffort);
  const currentThinking = activeDefaultCapabilities.value?.configuredThinking ?? null;
  if (nextThinking === currentThinking) return;
  savingDefaultThinking.value = true;
  try {
    const existing = await window.openclaw.config.read();
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      throw new Error("OpenClaw configuration is unavailable");
    }
    if (
      chatStore.streaming ||
      localOperation.value?.busy ||
      sessionRecovery.value ||
      sessionRecovering.value
    ) {
      throw new Error(t("localModel.operationBusy"));
    }
    const nextConfig = updateDefaultModelParamsConfig(existing, {
      modelRef,
      thinkingLevel: nextThinking,
    });
    await window.openclaw.model.applyConfig({
      config: nextConfig,
      expectedConfig: existing,
      action: "model-defaults",
      providerKey,
    });
    await refreshModelsConfig();
    await loadDefaultModelCapabilities(modelRef);
    ElMessage.success(t("modelManager.thinkingUpdated"));
  } catch (error) {
    ElMessage.error(
      t("settings.configSaveFailed", {
        error: formatModelError(error, t),
      }),
    );
    await refreshModelsConfig();
    await loadDefaultModelCapabilities(modelRef);
  } finally {
    savingDefaultThinking.value = false;
  }
}

async function removeProviderConnection(providerKey: string): Promise<void> {
  if (
    modelMutationBlocked.value ||
    (!getManagedModelProvider(providerKey) && providerKey !== "llama-cpp")
  )
    return;
  removingModelRef.value = `${providerKey}/*`;
  try {
    const existing = await window.openclaw.config.read();
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      throw new Error("OpenClaw configuration is unavailable");
    }
    const nextConfig = removeProviderConnectionConfig(existing, providerKey);
    await ElMessageBox.confirm(
      providerKey === "llama-cpp"
        ? t("localModel.removeProviderConfirm")
        : t("modelManager.removeProviderConfirm", { provider: providerName(providerKey) }),
      t("modelManager.removeProviderTitle"),
      {
        type: "warning",
        confirmButtonText: t("localModel.removeConnection"),
        cancelButtonText: t("settings.cancel"),
      },
    );
    if (modelViewDisposed) return;
    if (
      chatStore.streaming ||
      localOperation.value?.busy ||
      sessionRecovery.value ||
      sessionRecovering.value
    ) {
      throw new Error(t("localModel.operationBusy"));
    }
    await window.openclaw.model.applyConfig({
      config: nextConfig,
      expectedConfig: existing,
      action: "provider-remove",
      providerKey,
    });
    if (providerKey === "llama-cpp") showLocalSetup.value = false;
    showProviderSetup.value = false;
    editingProviderKey.value = "";
    editingModelRef.value = "";
    applyModelsConfig(nextConfig);
    ElMessage.success(t("modelManager.providerRemoved"));
  } catch (error) {
    if (error !== "cancel" && error !== "close") {
      ElMessage.error(
        t("settings.configSaveFailed", {
          error: formatModelError(error, t),
        }),
      );
    }
  } finally {
    await refreshModelsConfig();
    removingModelRef.value = "";
  }
}

async function removeCustomModel(idx: number) {
  if (modelMutationBlocked.value) return;
  const removed = customModels.value[idx];
  if (!removed || removed.source === "auth-managed") return;
  const modelRef = getModelRef(removed);
  const fallback = customModels.value.find(
    (model, modelIndex) => modelIndex !== idx && model.source !== "auth-managed",
  );
  removingModelRef.value = modelRef;
  try {
    const existing = await window.openclaw.config.read();
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      throw new Error("OpenClaw configuration is unavailable");
    }
    const defaultSelector = existing.agents?.defaults?.model;
    const primary =
      typeof defaultSelector === "string" ? defaultSelector : defaultSelector?.primary;
    if (removed.providerKey === "llama-cpp" && primary === modelRef) {
      throw new Error(t("localModel.selectBeforeRemove"));
    }
    if (primary === modelRef && fallback?.providerKey === "llama-cpp") {
      throw new Error(t("localModel.selectBeforeRemove"));
    }
    if (chatStore.streaming || localOperation.value?.busy)
      throw new Error(t("localModel.operationBusy"));
    const nextConfig = removeModelProviderConfig(
      existing,
      removed.providerKey,
      removed.id,
      fallback ? getModelRef(fallback) : undefined,
    );
    await window.openclaw.model.applyConfig({
      config: nextConfig,
      expectedConfig: existing,
      action: "model-remove",
      providerKey: removed.providerKey,
    });
    applyModelsConfig(nextConfig);
    ElMessage.success(t("settings.customModelDeleted"));
  } catch (err: any) {
    ElMessage.error(t("settings.configSaveFailed", { error: formatModelError(err, t) }));
  } finally {
    await refreshModelsConfig();
    removingModelRef.value = "";
  }
}

async function removeLocalConnection(modelRef: string): Promise<void> {
  if (!removableLocalConnections.value.some((model) => model.modelRef === modelRef)) return;
  await removeCustomModel(customModels.value.findIndex((model) => getModelRef(model) === modelRef));
  if (!customModels.value.some((model) => getModelRef(model) === modelRef))
    showLocalSetup.value = false;
}

async function disconnectGitHubCopilot() {
  if (modelMutationBlocked.value) return;
  try {
    await ElMessageBox.confirm(t("settings.copilotDisconnectConfirm"), t("settings.confirm"), {
      type: "warning",
    });
  } catch {
    return;
  }
  if (modelMutationBlocked.value) return;

  const fallbackModel = customModels.value.find(
    (model) =>
      model.providerKey !== "github-copilot" &&
      model.providerKey !== "llama-cpp" &&
      model.source !== "auth-managed",
  );
  const fallbackModelRef = fallbackModel ? getModelRef(fallbackModel) : undefined;
  copilotDisconnecting.value = true;
  copilotModelsGeneration += 1;
  copilotModelsLoading.value = false;

  try {
    const existingConfig = await window.openclaw.config.read();
    if (!existingConfig || typeof existingConfig !== "object" || Array.isArray(existingConfig)) {
      throw new Error(t("settings.copilotConfigUnavailable"));
    }
    const nextConfig = removeGitHubCopilotModelReferences(existingConfig, fallbackModelRef);
    await window.openclaw.model.applyConfig({
      config: nextConfig,
      expectedConfig: existingConfig,
      action: "copilot-disconnect",
      providerKey: "github-copilot",
    });

    await window.openclaw.model.disconnectGitHubCopilot();
    copilotAuthenticated.value = false;
    hasCopilotAuthProfile.value = false;

    await refreshModelsConfig();
    ElMessage.success(t("settings.copilotDisconnected"));
  } catch (error) {
    await refreshModelsConfig();
    ElMessage.error(
      t("settings.copilotDisconnectFailed", {
        error: formatModelError(error, t),
      }),
    );
  } finally {
    copilotDisconnecting.value = false;
  }
}

function loadSearchConfig(config: any): void {
  const active = config?.tools?.web?.search;
  const provider = searchProviders.find((candidate) => candidate.id === active?.provider);
  const pluginId = provider?.id === "parallel-free" ? "parallel" : provider?.id;
  const pluginKey = pluginId
    ? config?.plugins?.entries?.[pluginId]?.config?.webSearch?.apiKey
    : undefined;
  const key = typeof pluginKey === "string" ? pluginKey : active?.apiKey;
  searchConfigured.value =
    !!provider &&
    active?.enabled !== false &&
    (!provider.requiresKey || (typeof key === "string" && !!key.trim()));
  if (provider) {
    searchProvider.value = provider.id;
    if (typeof key === "string" && key) {
      searchKeys[provider.id] = key;
    }
  }
}

function validateActiveSearchKey(request: SearchSaveRequest): string | null {
  if (!request.requiresKey) return null;
  const key = request.key;
  if (!key) return t("settings.searchApiKeyRequired");
  if (request.provider === "brave" && !key.startsWith("BSA")) {
    return t("settings.searchApiKeyFormatInvalid");
  }
  if (request.provider === "tavily" && !key.startsWith("tvly-")) {
    return t("settings.searchApiKeyFormatInvalid");
  }
  return null;
}

function setSearchValidationError(message: string): void {
  searchSaveError.value = message;
  searchSaveStatus.value = "invalid";
}

// The main process places the submitted key in the selected plugin's webSearch config.
// Unsaved keys for other providers live only in memory for quick switching.
async function persistSearchConfig(
  request: SearchSaveRequest,
  canWrite: () => boolean,
): Promise<boolean> {
  const generation = searchFormGeneration;
  const config = await window.openclaw.config.read();
  if (!canWrite()) return false;
  const requestId = crypto.randomUUID();
  const unsubscribe = window.openclaw.config.onSearchProgress?.((progress) => {
    if (
      canWrite() &&
      generation === searchFormGeneration &&
      searchSaveStatus.value === "saving" &&
      progress.requestId === requestId &&
      Object.hasOwn(searchStageLabels, progress.stage)
    )
      searchStage.value = progress.stage;
  });
  unsubscribeSearchProgress = unsubscribe;
  try {
    await window.openclaw.config.write(patchSearchConfig(config, request), config, {
      kind: "search-settings",
      requestId,
    });
    return true;
  } finally {
    unsubscribe?.();
    if (unsubscribeSearchProgress === unsubscribe) unsubscribeSearchProgress = undefined;
  }
}

// Capture and validate synchronously before any read, then serialize read/patch/write.
function saveSearchSettings(): void {
  const request: SearchSaveRequest = Object.freeze({
    provider: searchProvider.value,
    key: searchKeys[searchProvider.value].trim(),
    requiresKey: activeSearchProvider.value.requiresKey,
  });
  const validationError = validateActiveSearchKey(request);
  if (validationError) {
    setSearchValidationError(validationError);
    return;
  }
  searchAutosave.save(request);
}

function handleSearchProviderChange(): void {
  saveSearchSettings();
}

function saveSearchKeyIfReady(): void {
  saveSearchSettings();
}

async function openExternal(url: string) {
  try {
    await window.openclaw.shell.openExternal(url);
  } catch (error) {
    ElMessage.error(
      t("settings.openLinkFailed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

const mxcWebsiteUrl = "https://learn.microsoft.com/windows/apps/develop/mxc/";
const privacyStatementUrl = "https://www.microsoft.com/privacy/privacystatement";
const eulaUrl = computed(() =>
  getLocale() === "zh-CN"
    ? "https://microclaw.microsoft.com/eula.html"
    : "https://microclaw.microsoft.com/eula.en.html",
);

async function copyAppVersion() {
  if (!formattedAppVersion.value) return;
  try {
    await navigator.clipboard.writeText(`${t("app.name")} ${formattedAppVersion.value}`);
    ElMessage.success(t("settings.versionCopied"));
  } catch {
    ElMessage.error(t("settings.versionCopyFailed"));
  }
}

async function checkForUpdates() {
  updateChecking.value = true;
  try {
    updateResult.value = await window.openclaw.updates.check();
    if (updateResult.value.status === "update-available") {
      ElMessage.success(t("settings.updateAvailableToast"));
    } else if (updateResult.value.status === "up-to-date") {
      ElMessage.success(t("settings.updateUpToDate"));
    } else if (updateResult.value.status === "managed-by-store") {
      ElMessage.success(t("settings.updateManagedByStore"));
    } else {
      ElMessage.error(t("settings.updateCheckFailed"));
    }
  } catch (err: any) {
    updateResult.value = {
      status: "error",
      currentVersion: "unknown",
      message: err?.message || String(err),
    };
    ElMessage.error(t("settings.updateCheckFailed"));
  } finally {
    updateChecking.value = false;
  }
}

function openUpdateDownload() {
  if (updateResult.value?.status === "update-available") {
    window.openclaw.shell.openExternal(updateResult.value.downloadUrl);
  }
}

async function restartGateway() {
  try {
    await window.openclaw.gateway.restart({ reason: "settings-manual" });
    ElMessage.success(t("settings.gatewayRestarting"));
  } catch (err: any) {
    ElMessage.error(t("settings.restartFailed", { error: err.message }));
  }
}

async function exportGatewayLogs() {
  if (exportingGatewayLogs.value || gateway.logs.length === 0) return;
  exportingGatewayLogs.value = true;
  try {
    const result = await window.openclaw.logs.exportGateway([...gateway.logs]);
    if (!result.canceled) {
      ElMessage.success(t("settings.gatewayLogsExported"));
    }
  } catch (err: any) {
    ElMessage.error(t("settings.gatewayLogsExportFailed", { error: err.message }));
  } finally {
    exportingGatewayLogs.value = false;
  }
}

async function clearChatHistory() {
  try {
    await ElMessageBox.confirm(t("settings.clearHistoryConfirm"), t("settings.confirm"), {
      type: "warning",
    });
  } catch {
    return; // Cancelled
  }
  try {
    await chatStore.clearAllHistory();
    ElMessage.success(t("settings.chatHistoryCleared"));
  } catch (err: any) {
    ElMessage.error(t("settings.chatHistoryClearFailed", { error: err?.message ?? String(err) }));
  }
}
</script>

<style scoped>
.provider-error {
  color: var(--el-color-danger);
  font-size: 13px;
}
.provider-cards {
  display: grid;
  gap: 10px;
  margin: 16px 0 28px;
}
.provider-card {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 12px;
  background: var(--el-fill-color-blank);
  overflow: hidden;
}
.provider-card-heading {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 14px 18px;
}
.provider-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 32px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--el-text-color-primary);
  cursor: pointer;
}
.provider-toggle:hover {
  background: var(--el-fill-color-light);
}
.provider-toggle:focus-visible {
  outline: 2px solid var(--el-color-primary);
}
.provider-toggle:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.provider-chevron-up {
  transform: rotate(180deg);
}
.provider-card-title {
  flex: 1;
  min-width: 0;
}
.provider-card-title strong {
  font-size: 16px;
}
.provider-runtime {
  margin-left: 8px;
  color: var(--text-secondary);
  font-size: 12px;
}
.provider-card-title p {
  color: var(--text-secondary);
  font-size: 14px;
  margin: 6px 0 0;
}
.provider-state {
  color: var(--text-secondary);
  font-size: 13px;
  white-space: nowrap;
}
.provider-state.warning {
  color: var(--el-color-warning-dark-2);
}
.provider-editor {
  border-top: 1px solid var(--el-border-color-lighter);
}
.provider-connection-actions {
  padding: 0 24px 20px;
}
.provider-model-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 10px 24px;
  font-size: 13px;
}
.provider-model-row > span:first-child {
  flex: 1;
  overflow-wrap: anywhere;
}
.default-model-card {
  margin-bottom: 12px;
}
.model-search-selector {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px 12px;
}
.model-search-hint {
  color: var(--text-secondary);
  font-size: 13px;
}
.search-configuration-state {
  color: var(--text-secondary);
  font-size: 12px;
}
.search-enable-btn {
  border: 0;
  border-radius: 6px;
  padding: 6px 12px;
  background: var(--el-color-primary);
  color: #fff;
  cursor: pointer;
}
.search-enable-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
@media (max-width: 700px) {
  .provider-card-heading {
    gap: 8px;
    padding: 14px;
    flex-wrap: wrap;
  }
  .provider-card-title {
    flex-basis: 60%;
  }
}
.local-setup-status {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 12px 4px 20px;
  color: var(--smtc-foreground-ctrl-neutral-secondary-rest, #666);
  font-size: 13px;
}

.settings-view {
  display: flex;
  flex: 1;
  min-height: 0;
  background: var(--bg-primary);
  font-family: inherit;
}

/* ── Left sidebar ── */
.settings-sidebar {
  width: clamp(160px, 18vw, 210px);
  min-width: 160px;
  background: var(--bg-primary);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  padding: 20px 0 12px;
}

.menu-list {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.settings-menu-item {
  min-height: 36px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px 8px 16px;
  cursor: pointer;
  border-radius: 8px;
  margin: 0 8px;
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 400;
  line-height: 20px;
  transition: background 0.1s;
}

.settings-menu-item:hover {
  background: var(--accent-subtle);
}

.settings-menu-item.active {
  background: #1d1d1f;
  color: #fff;
}

.menu-icon {
  width: 20px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--text-secondary);
  background: none !important;
}

.settings-menu-item.active .menu-icon {
  color: #fff;
  background: none !important;
}

.menu-icon :deep(svg) {
  display: block;
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
}

.menu-label {
  font-size: 13px;
}

/* ── Right content ── */
.settings-content {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 28px clamp(16px, 3vw, 32px);
  container-type: inline-size;
}

.settings-content > .section,
.settings-content > .channels-view {
  width: 100%;
  max-width: 1040px;
}

.settings-content--skills {
  display: flex;
  overflow: hidden;
  padding: 0;
}

.section-label,
.sub-label {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
  color: var(--text-primary);
}

.section-label {
  margin: 0 0 10px;
}

/* Grouped card */
.card-group {
  background: var(--bg-grouped);
  border-radius: 12px;
  overflow: hidden;
  border: 1px solid var(--border);
}

.card-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border-row);
  gap: 12px;
  min-height: 52px;
}

@container (max-width: 500px) {
  .card-row {
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
  }

  .row-value {
    text-align: left;
    max-width: 100%;
  }

  .budget-bar-wrapper {
    width: 100%;
    align-items: flex-start;
  }

  .model-picker-actions {
    align-self: stretch;
    width: 100%;
    flex-wrap: wrap;
  }

  .model-picker-select {
    flex: 1;
    min-width: 220px;
  }

  .model-thinking-select {
    flex: 1 1 160px;
    width: auto;
  }
}

.card-row.no-border {
  border-bottom: none;
}

.row-label {
  font-size: 13px;
  font-weight: 400;
  color: var(--text-primary);
  flex-shrink: 1;
  min-width: 0;
}

.language-select {
  width: 140px;
  height: 32px;
  flex-shrink: 0;
  padding: 0 10px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--bg-input);
  color: var(--text-primary);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.language-select:hover {
  border-color: var(--text-muted);
}

.language-select:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.row-value {
  font-size: 13px;
  font-weight: 400;
  color: var(--text-secondary);
  text-align: right;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 260px;
  min-width: 0;
  flex-shrink: 1;
}

.placeholder-row {
  justify-content: center;
  padding: 20px 16px;
}

.placeholder-text {
  font-size: 13px;
  font-weight: 400;
  color: var(--text-secondary);
  text-align: center;
}

.section-footer {
  font-size: 12px;
  font-weight: 400;
  color: var(--text-muted);
  padding: 6px 4px 0;
}

/* About card */
.about-section {
  min-height: 100%;
  display: flex;
  flex-direction: column;
}

.about-main {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.about-card {
  flex: 1;
  background: var(--bg-grouped);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 28px 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
}

.about-card-content {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
}

.about-icon {
  width: 52px;
  height: 52px;
  object-fit: contain;
  margin-bottom: 4px;
}

.about-name {
  font-size: 17px;
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: -0.01em;
}

.about-version-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.about-version {
  font-size: 13px;
  color: var(--text-secondary);
}

.about-copy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}

.about-copy-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.update-check-btn {
  margin-top: 10px;
}

.copyright-notice {
  margin: 0;
  padding-top: 16px;
  color: var(--text-secondary);
  font-size: 12px;
  text-align: center;
}

.legal-links {
  margin-top: 0;
}

.legal-link {
  color: var(--el-color-primary);
  font-size: 13px;
  text-decoration: none;
  cursor: pointer;
}

.legal-link:hover {
  text-decoration: underline;
}

.update-card {
  margin-top: 16px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--bg-grouped);
}

.update-card-update-available {
  border-color: rgba(59, 130, 246, 0.35);
}

.update-card-error {
  border-color: rgba(239, 68, 68, 0.35);
}

.update-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.update-detail {
  margin-top: 4px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.update-notes {
  margin: 10px 0 0;
  padding-left: 18px;
  color: var(--text-secondary);
  font-size: 13px;
  line-height: 1.5;
}

.update-download-btn {
  margin-top: 12px;
}

/* Models & API */
.sub-label-actions {
  display: flex;
  gap: 8px;
}

.sub-label {
  margin: 32px 0 10px;
}

.sub-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 32px;
  margin-bottom: 10px;
}

.sub-label-row .sub-label {
  margin: 0;
}

.sub-label-row > .status-indicator {
  margin-right: 12px;
}

.custom-model-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}

.custom-model-info .row-sub {
  font-size: 12px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-picker-row {
  gap: 24px;
}

.default-model-card .row-label {
  flex-shrink: 0;
  white-space: nowrap;
}

.model-picker-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: 1;
  min-width: 0;
}

.model-picker-select {
  width: 360px;
  max-width: 100%;
}

.model-picker-select--with-thinking {
  width: 310px;
  flex: 0 1 310px;
  min-width: 180px;
}

.model-thinking-select {
  width: 196px;
  flex: 0 0 196px;
}

.model-thinking-select :deep(.el-select__wrapper) {
  min-height: 34px;
  border-radius: 7px;
}

.thinking-select-prefix {
  color: var(--text-secondary);
  font-size: 12px;
  padding-right: 6px;
  border-right: 1px solid var(--el-border-color-lighter);
  margin-right: 2px;
  line-height: 1;
  white-space: nowrap;
}

.search-provider-group {
  display: flex;
  flex-direction: column;
  width: 100%;
  align-items: stretch;
}

/* Higher specificity than .card-row so the row content is truly left-aligned. */
.search-provider-group .card-row {
  justify-content: flex-start;
  flex-wrap: wrap;
  gap: 10px;
}

.provider-key-input {
  min-width: 240px;
  max-width: 340px;
}

/* API key row: [label] [get-key link] on the left, key input right-aligned. */
.api-key-row {
  justify-content: flex-start;
}

.api-key-row .provider-key-input {
  margin-left: auto;
}

/* Shared status indicator (dot + text) — the single status style across Settings. */
.status-indicator {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  white-space: nowrap;
}

.status-indicator--ok {
  color: #16a34a;
}

.status-indicator--error {
  color: #ff3b30;
}

.status-indicator--warn {
  color: #b26a00;
}

.status-indicator--muted {
  color: var(--text-secondary);
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  flex-shrink: 0;
}

.sensitive-file-info {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.sensitive-file-examples {
  color: var(--text-secondary);
  font-family: "Cascadia Code", "Fira Code", Consolas, monospace;
  font-size: 12px;
  line-height: 1.4;
}

.provider-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 12px;
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.provider-link-arrow {
  font-size: 11px;
  text-decoration: none;
}

.provider-link:hover {
  opacity: 0.8;
}

.settings-view :deep(.el-input__inner),
.settings-view :deep(.el-select__selected-item),
.settings-view :deep(.el-radio__label) {
  font-family: inherit;
  font-size: 13px;
  font-weight: 400;
}

.settings-view :deep(.el-button) {
  min-height: 28px;
  padding: 0 10px;
  border: 1px solid var(--settings-action-border);
  border-radius: 6px;
  background: var(--settings-action-bg);
  color: var(--settings-action-fg);
  font-family: inherit;
  font-size: 13px;
  font-weight: 400;
  line-height: 20px;
  transition:
    background 0.1s,
    border-color 0.1s,
    color 0.1s;
}

.settings-view :deep(.el-button:hover) {
  border-color: var(--settings-action-border);
  background: var(--settings-action-hover);
  color: var(--settings-action-fg);
}

.settings-view :deep(.el-button + .el-button) {
  margin-left: 0;
}

.settings-view :deep(.el-button:active) {
  background: var(--settings-action-active);
}

.settings-view :deep(.el-button:focus-visible),
.tag-remove:focus-visible,
.tag-add-btn:focus-visible,
.dir-add-btn:focus-visible {
  outline: 2px solid var(--settings-action-focus);
  outline-offset: 2px;
}

.settings-view :deep(.el-button--primary:not(.is-plain, .is-text)) {
  border-color: var(--settings-action-primary);
  background: var(--settings-action-primary);
  color: var(--settings-action-primary-fg);
}

.settings-view :deep(.el-button--primary:not(.is-plain, .is-text):hover) {
  border-color: var(--settings-action-primary-hover);
  background: var(--settings-action-primary-hover);
  color: var(--settings-action-primary-fg);
}

.settings-view :deep(.el-button--primary:not(.is-plain, .is-text):active) {
  border-color: var(--settings-action-primary-active);
  background: var(--settings-action-primary-active);
}

.settings-view :deep(.el-button.is-plain) {
  border-color: var(--settings-action-border);
  background: transparent;
  color: var(--settings-action-fg);
}

.settings-view :deep(.el-button.is-plain:hover) {
  border-color: var(--settings-action-border);
  background: var(--settings-action-hover);
  color: var(--settings-action-fg);
}

.settings-view :deep(.el-button--danger.is-plain) {
  border-color: color-mix(in srgb, var(--settings-action-danger) 50%, transparent);
  color: var(--settings-action-danger);
}

.settings-view :deep(.el-button--danger.is-plain:hover) {
  border-color: var(--settings-action-danger);
  background: var(--settings-action-danger);
  color: #ffffff;
}

.settings-view :deep(.el-button--danger.is-plain:active) {
  border-color: var(--settings-action-danger-active);
  background: var(--settings-action-danger-active);
}

.settings-view :deep(.el-button.is-text) {
  min-height: 28px;
  padding: 0 8px;
  border-color: transparent;
  background: transparent;
  color: var(--settings-action-fg);
}

.settings-view :deep(.el-button.is-text:hover) {
  border-color: transparent;
  background: var(--settings-action-hover);
  color: var(--settings-action-fg);
}

.settings-view :deep(.el-button--danger.is-text) {
  color: var(--settings-action-danger);
}

.settings-view :deep(.el-button.is-disabled),
.settings-view :deep(.el-button.is-disabled:hover) {
  border-color: var(--settings-action-border);
  background: var(--settings-action-bg);
  color: var(--text-muted);
  opacity: 0.55;
}

.test-result {
  margin-top: 8px;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--bg-grouped);
  font-size: 13px;
}

.test-ok {
  color: #34c759;
}

.test-fail {
  color: #ff3b30;
}

.switch-wrap {
  display: inline-flex;
  align-items: center;
}

/* Usage section */
.usage-refresh-btn {
  width: 28px;
  height: 28px;
  margin-right: 12px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.usage-refresh-btn:hover:not(:disabled) {
  background: var(--settings-action-hover);
  color: var(--text-primary);
}

.usage-refresh-btn:disabled {
  cursor: default;
  opacity: 0.65;
}

.usage-refresh-btn:focus-visible {
  outline: 2px solid var(--settings-action-focus);
  outline-offset: 2px;
}

.usage-refresh-btn svg {
  width: 16px;
  height: 16px;
}

.usage-refresh-btn svg.is-spinning {
  animation: usage-refresh-spin 0.8s linear infinite;
}

@keyframes usage-refresh-spin {
  to {
    transform: rotate(360deg);
  }
}

.usage-spend {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
}

.budget-bar-wrapper {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  min-width: 120px;
  flex: 1;
}

.budget-bar {
  width: 100%;
  height: 6px;
  background: var(--border);
  border-radius: 3px;
  overflow: hidden;
}

.budget-bar-fill {
  height: 100%;
  background: var(--accent, #1e1f25);
  border-radius: 3px;
  transition: width 0.3s ease;
}

.model-usage-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.model-usage-info .row-sub {
  font-size: 12px;
  color: var(--text-muted);
}

/* Sandbox external apps */
.mxc-card {
  border: 1px solid color-mix(in srgb, var(--accent-color) 35%, var(--border));
}
.mxc-sandbox-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.mxc-card .mxc-sandbox-row {
  flex-direction: row;
  align-items: center;
}
.mxc-subtitle {
  margin-top: 3px;
  color: var(--text-muted);
  font-size: 12px;
}
.mxc-docs-link {
  display: inline-flex;
  color: var(--text-muted);
  text-decoration: none;
}
.mxc-docs-link svg {
  width: 16px;
  height: 16px;
}
.mxc-docs-link:hover,
.mxc-docs-link:focus-visible {
  color: var(--el-color-primary);
}
.command-consent-select {
  width: 220px;
  max-width: 100%;
}
.mxc-state {
  font-size: 12px;
  font-weight: 700;
}
.mxc-state-blocked {
  color: var(--settings-action-danger);
}
.mxc-state-neutral {
  color: var(--text-muted);
}
.mxc-primary-detail {
  padding: 0 24px 14px;
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.mxc-status-summary {
  justify-content: flex-start;
}
.mxc-status-summary .mxc-state {
  font-size: 14px;
}
.mxc-folder-policy {
  gap: 8px;
}
.mxc-folder-policy-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}
.mxc-folder-policy .dir-item {
  gap: 8px;
}
.mxc-folder-policy .dir-path {
  flex: 1;
}
.mxc-folder-policy .tag-remove:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}
.mxc-folder-overlap-hint {
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.45;
}

.mxc-folder-policy-actions {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}

.mxc-actions {
  justify-content: flex-end;
  gap: 8px;
}
.mxc-alert {
  margin-top: 8px;
  padding: 9px 12px;
  border: 1px solid var(--border);
  border-radius: 7px;
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.mxc-alert-warning {
  border-color: rgba(230, 162, 60, 0.45);
  background: rgba(230, 162, 60, 0.08);
}
.mxc-change-impact p {
  margin: 0;
}
.mxc-change-impact p + p {
  margin-top: 6px;
}
.mxc-alert-success {
  border-color: rgba(103, 194, 58, 0.45);
  background: rgba(103, 194, 58, 0.08);
}
.mxc-alert-error {
  border-color: color-mix(in srgb, var(--settings-action-danger) 45%, transparent);
  background: color-mix(in srgb, var(--settings-action-danger) 8%, transparent);
}
.external-apps-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.app-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: var(--bg-tertiary);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 13px;
  font-weight: 400;
  color: var(--text-secondary);
}
.app-tag .tag-remove {
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  background: transparent;
  border: none;
  border-radius: 4px;
  color: var(--text-muted);
  cursor: pointer;
  font-size: 14px;
  line-height: 1;
  padding: 0;
}
.app-tag .tag-remove:hover {
  background: color-mix(in srgb, var(--settings-action-danger) 12%, transparent);
  color: var(--settings-action-danger);
}
.app-tag-add {
  border-style: dashed;
}
.app-add-input {
  background: none;
  border: none;
  outline: none;
  font-family: inherit;
  font-size: 13px;
  font-weight: 400;
  width: 80px;
  color: var(--text-primary);
}
.tag-add-btn {
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  background: transparent;
  border: none;
  border-radius: 4px;
  color: var(--settings-action-fg);
  cursor: pointer;
  font-size: 16px;
  font-weight: 400;
  padding: 0;
  line-height: 1;
}
.tag-add-btn:hover {
  background: var(--settings-action-hover);
}

.dir-add-btn {
  min-height: 28px;
  padding: 0 10px;
  border: 1px solid var(--settings-action-border);
  border-radius: 6px;
  background: var(--settings-action-bg);
  color: var(--settings-action-fg);
  cursor: pointer;
  font-family: inherit;
  font-size: 13px;
  font-weight: 400;
  line-height: 20px;
  transition:
    background 0.1s,
    border-color 0.1s,
    color 0.1s;
}

.dir-add-btn:hover:not(:disabled) {
  background: var(--settings-action-hover);
}

.dir-add-btn:active:not(:disabled) {
  background: var(--settings-action-active);
}

.dir-add-btn:disabled {
  color: var(--text-muted);
  cursor: not-allowed;
  opacity: 0.55;
}

/* Sandbox directory permissions */
.dir-section {
  margin-top: 4px;
}
.dir-section-label {
  font-size: 13px;
  font-weight: 400;
  color: var(--text-primary);
}
.caps-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cap-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 0;
}
.cap-label {
  font-size: 13px;
  font-weight: 400;
  color: var(--text-primary);
}
.sandbox-disabled {
  opacity: 0.45;
  pointer-events: none;
  user-select: none;
}
.restart-hint {
  font-size: 12px;
  color: #e6a23c;
  font-weight: 500;
}
.dir-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  margin-bottom: 4px;
  font-size: 13px;
  font-weight: 400;
  background: var(--bg-tertiary);
}
.dir-path {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
}
.dir-badge {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 4px;
  flex-shrink: 0;
}
.dir-badge-rw {
  background: rgba(46, 125, 50, 0.15);
  color: #4caf50;
}
.dir-badge-ro {
  background: rgba(21, 101, 192, 0.15);
  color: #42a5f5;
}
.dir-badge-system {
  background: var(--bg-tertiary);
  color: var(--text-muted);
  font-weight: 600;
  font-size: 10px;
}
.dir-item-system {
  opacity: 0.7;
}
.dir-empty {
  font-size: 12px;
  color: var(--text-muted);
  padding: 4px 0;
}

/* ACL Verification */
.acl-verify-results {
  margin-top: 8px;
}
.acl-section {
  margin-bottom: 10px;
}
.acl-section-header {
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 4px;
  padding: 2px 0;
}
.acl-ok {
  color: #67c23a;
}
.acl-warn {
  color: #e6a23c;
}
.acl-err {
  color: #f56c6c;
}
.acl-reason {
  font-size: 11px;
  color: var(--text-muted);
  margin-left: 8px;
}
.acl-summary-ok {
  font-size: 12px;
  color: #67c23a;
  padding: 8px 0;
  text-align: center;
}

/* ── Privacy Protection ── */
.privacy-levels {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 12px;
}

.privacy-card {
  background: var(--bg-grouped);
  border: 2px solid var(--border);
  border-radius: 12px;
  padding: 16px;
  cursor: pointer;
  transition:
    border-color 0.15s,
    box-shadow 0.15s;
}

.privacy-card:hover {
  border-color: var(--text-muted);
}

.privacy-card.active {
  border-color: var(--accent-selected);
  box-shadow: 0 0 0 1px var(--accent-selected);
}

.privacy-card-header {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 12px;
}

.privacy-card-icon {
  font-size: 16px;
}

.privacy-card-title {
  font-size: 13px;
  font-weight: 400;
  color: var(--text-primary);
}

.privacy-card-list {
  list-style: none;
  padding: 0;
  margin: 0;
}

.privacy-card-list li {
  font-size: 12px;
  font-weight: 400;
  color: var(--text-muted);
  line-height: 1.6;
  padding-left: 12px;
  position: relative;
}

.privacy-card-list li::before {
  content: "•";
  position: absolute;
  left: 0;
  color: var(--text-muted);
}
</style>
