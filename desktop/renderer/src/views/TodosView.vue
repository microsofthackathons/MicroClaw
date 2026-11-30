<template>
  <section class="todos-page">
    <div class="todos-view">
      <header class="todos-header">
        <h1>{{ t("todos.title") }}</h1>
        <el-dropdown trigger="click" placement="bottom-end">
          <button class="todo-more page-more" :aria-label="t('todos.pageActions')">
            <span aria-hidden="true">•••</span>
          </button>
          <template #dropdown
            ><el-dropdown-menu>
              <el-dropdown-item
                class="todo-create-manually"
                :disabled="busy"
                @click="startManualCreate()"
                >{{ t("todos.createManually") }}</el-dropdown-item
              >
              <el-dropdown-item @click="showDone = !showDone">{{
                t(showDone ? "todos.viewTracking" : "todos.viewCompleted")
              }}</el-dropdown-item>
              <el-dropdown-item :disabled="loading || busy" @click="refresh()">{{
                t("todos.refresh")
              }}</el-dropdown-item>
            </el-dropdown-menu></template
          >
        </el-dropdown>
      </header>
      <section class="todos-tracking" aria-labelledby="todos-tracking-heading" :aria-busy="loading">
        <h2
          id="todos-tracking-heading"
          class="tracking-heading"
          :class="{ muted: showDone || !remindersEnabled }"
        >
          <span class="tracking-dot" aria-hidden="true"><span /></span>
          {{
            t(showDone ? "todos.completed" : remindersEnabled ? "todos.tracking" : "todos.paused")
          }}
        </h2>
        <p v-if="error && !editorOpen" class="todos-error" role="alert">{{ error }}</p>
        <p v-if="loading && !hasLoaded && !error" class="todos-empty">{{ t("todos.loading") }}</p>
        <p v-else-if="!visibleItems.length && !error" class="todos-empty">
          {{ t(showDone ? "todos.noCompleted" : "todos.empty") }}
        </p>
        <ul class="todo-list">
          <li v-for="item in visibleItems" :key="item.id" class="todo-row">
            <input
              type="checkbox"
              :checked="item.done"
              :aria-label="t(item.done ? 'todos.reopen' : 'todos.complete', { text: item.text })"
              :disabled="busy"
              @change="toggleDone(item, $event)"
            />
            <button class="todo-content" :disabled="busy" @click="startEdit(item)">
              <span class="todo-label" :class="{ done: item.done }">{{ itemTitle(item) }}</span>
              <span v-if="itemDescription(item)" class="todo-description">{{
                itemDescription(item)
              }}</span>
              <span v-if="item.reminder" class="todo-reminder"
                >{{ formatTime(item.reminder.at) }} ·
                {{ t(`todos.status.${item.reminder.status}`) }}</span
              >
            </button>
            <el-dropdown trigger="click" placement="bottom-end" :disabled="busy">
              <button
                class="todo-more row-more"
                :disabled="busy"
                :aria-label="t('todos.itemActions', { text: itemTitle(item) })"
              >
                <span aria-hidden="true">•••</span>
              </button>
              <template #dropdown
                ><el-dropdown-menu>
                  <el-dropdown-item class="todo-edit-action" @click="startEdit(item)">{{
                    t("todos.edit")
                  }}</el-dropdown-item>
                  <el-dropdown-item
                    class="todo-delete-action"
                    :disabled="busy"
                    @click="remove(item)"
                    >{{ t("todos.delete") }}</el-dropdown-item
                  >
                </el-dropdown-menu></template
              >
            </el-dropdown>
          </li>
        </ul>
      </section>
      <section class="todos-create" aria-labelledby="todos-create-heading">
        <h2 id="todos-create-heading">{{ t("todos.create") }}</h2>
        <div class="todo-categories">
          <button
            v-for="category in categories"
            :key="category"
            class="todo-category"
            :data-category="category"
            :disabled="busy"
            @click="startCreate(category)"
          >
            <IconGoalCategory :category="category" /><span>{{
              t(`todos.category.${category}`)
            }}</span
            ><IconChevronRight
              class="category-chevron"
              :size="18"
              :stroke-width="1.6"
              aria-hidden="true"
            />
          </button>
        </div>
      </section>
    </div>
    <el-dialog
      v-model="createOpen"
      class="todo-create-dialog"
      modal-class="todo-create-overlay"
      :title="editorTitle"
      :aria-describedby="createDescriptionId"
      width="min(460px, calc(100vw - 32px))"
      align-center
      append-to-body
      :show-close="false"
    >
      <template #header="{ close, titleId }">
        <div class="todo-create-header">
          <h2 :id="titleId">{{ editorTitle }}</h2>
          <button
            type="button"
            class="todo-create-close"
            :aria-label="t('todos.close')"
            @click="close"
          >
            <IconClose :size="20" :stroke-width="1.7" aria-hidden="true" />
          </button>
        </div>
      </template>
      <p :id="createDescriptionId" class="todo-create-description">{{ t("todos.createIntro") }}</p>
      <button type="button" class="todo-create-start" @click="startGoalChat">
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="m10 10 10 10a1.4 1.4 0 0 1-2 2L8 12a1.4 1.4 0 0 1 2-2Z" />
          <path d="m12 12-2 2M8 2v2M2 8h2M4 4l1.5 1.5M13.5 4.5 15 3M4.5 13.5 3 15" />
        </svg>
        <span>{{ t("todos.letsDoIt") }}</span>
      </button>
    </el-dialog>
    <el-dialog
      v-model="editorOpen"
      :title="editorTitle"
      width="min(480px, calc(100vw - 32px))"
      :close-on-click-modal="!busy"
      :close-on-press-escape="!busy"
      :show-close="!busy"
      @opened="editorInput?.focus()"
    >
      <form
        :class="editingItem ? 'todo-edit' : 'todo-compose'"
        class="todo-editor"
        @submit.prevent="submitEditor"
      >
        <label class="todo-text-field"
          ><span class="sr-only">{{ t("todos.text") }}</span
          ><textarea
            ref="editorInput"
            v-model="draft"
            rows="3"
            maxlength="1000"
            :placeholder="t(`todos.placeholder.${selectedCategory}`)"
            :disabled="busy"
            required
          />
        </label>
        <button
          v-if="!showReminder && !editingItem?.done"
          type="button"
          class="todo-reminder-toggle"
          @click="showReminder = true"
        >
          {{ t("todos.addReminder") }}
        </button>
        <div v-if="showReminder" class="todo-reminder-fields">
          <label class="todo-date-field"
            ><span>{{ t("todos.remindAt") }}</span
            ><input v-model="draftTime" type="datetime-local" :disabled="busy || editingItem?.done"
          /></label>
          <button
            type="button"
            class="todo-reminder-toggle"
            :disabled="busy"
            @click="removeReminder"
          >
            {{ t("todos.removeReminder") }}
          </button>
          <p class="todo-editor-hint">{{ reminderHint }}</p>
        </div>
        <p v-if="error" class="todos-error" role="alert">{{ error }}</p>
        <div class="todo-editor-actions">
          <button type="button" class="todo-button" :disabled="busy" @click="editorOpen = false">
            {{ t("todos.cancel") }}</button
          ><button class="todo-button primary" :disabled="busy || !draft.trim()">
            {{ t(editingItem ? "todos.save" : "todos.add") }}
          </button>
        </div>
      </form>
    </el-dialog>
  </section>
</template>

<script setup lang="ts">
import {
  computed,
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
  ref,
  useId,
  watch,
} from "vue";
import { ElDialog, ElDropdown, ElDropdownItem, ElDropdownMenu } from "element-plus";
import { useRoute, useRouter } from "vue-router";
import { useAgentStore } from "@/stores/agents";
import { useChatStore } from "@/stores/chat";
import { locale, t } from "@/i18n";
import IconGoalCategory from "@/components/icons/IconGoalCategory.vue";
import IconChevronRight from "@/components/icons/IconChevronRight.vue";
import IconClose from "@/components/icons/IconClose.vue";
import type { TodoItem } from "../../../src/todos/types";

const categories = [
  "health",
  "relationships",
  "finance",
  "career",
  "interests",
  "productivity",
  "other",
] as const;
type Category = (typeof categories)[number];
const route = useRoute();
const router = useRouter();
const agents = useAgentStore();
const chat = useChatStore();
const id = computed(() =>
  typeof route.params.agentId === "string" ? route.params.agentId : agents.currentAgentId,
);
const items = ref<TodoItem[]>([]);
const draft = ref("");
const draftTime = ref("");
const editingItem = ref<TodoItem | null>(null);
const originalEditTime = ref("");
const editorOpen = ref(false);
const createOpen = ref(false);
const createDescriptionId = useId();
const editorInput = ref<HTMLTextAreaElement>();
const showReminder = ref(false);
const selectedCategory = ref<Category>("other");
const showDone = ref(false);
const loading = ref(false);
// An empty result is still loaded; polling must not replace it with loading copy.
const hasLoaded = ref(false);
const busy = ref(false);
const error = ref("");
const remindersEnabled = ref(true);
const visibleItems = computed(() => items.value.filter((item) => item.done === showDone.value));
const categoryLabel = computed(() => t(`todos.goalCategory.${selectedCategory.value}`));
const editorTitle = computed(() =>
  editingItem.value
    ? t("todos.editGoal")
    : selectedCategory.value === "other"
      ? t("todos.create")
      : t("todos.createCategory", { category: categoryLabel.value }),
);
const reminderHint = computed(() =>
  !remindersEnabled.value
    ? t("todos.remindersPaused")
    : editingItem.value?.reminder && draftTime.value === originalEditTime.value
      ? `${destination(editingItem.value)} · ${t(`todos.status.${editingItem.value.reminder.status}`)}`
      : t("todos.reminderHint"),
);
let epoch = 0;
let draftRequest: { key: string; id: string } | null = null;
let active = true;
let timer: ReturnType<typeof setInterval> | undefined;
const formatTime = (value: string) =>
  new Date(value).toLocaleString(locale.value, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
const itemTitle = (item: TodoItem) => item.text.split(/\r?\n/)[0];
const itemDescription = (item: TodoItem) => item.text.split(/\r?\n/).slice(1).join("\n").trim();
const destination = (item: TodoItem) =>
  item.reminder?.route.channel === "webchat"
    ? t("todos.desktopDestination")
    : item.reminder?.route.channel === "openclaw-weixin"
      ? t("todos.weixinDestination")
      : (item.reminder?.route.channel ?? "");
function localTime(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
function instant(value: string) {
  if (!value) return null;
  const time = new Date(value).getTime();
  if (!Number.isFinite(time) || time <= Date.now()) throw new Error(t("todos.futureTime"));
  return new Date(time).toISOString();
}
async function refresh(silent = false) {
  if (!active || loading.value || busy.value) return;
  const current = epoch;
  const owner = id.value;
  loading.value = true;
  if (!silent) error.value = "";
  try {
    const result = await window.openclaw.todos.list(owner);
    if (active && current === epoch && id.value === owner) {
      hasLoaded.value = true;
      items.value = result.items;
      remindersEnabled.value = result.remindersEnabled !== false;
      if (!editorOpen.value) error.value = "";
    }
  } catch (e) {
    if (active && current === epoch) error.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (current === epoch) loading.value = false;
  }
}
async function mutate(
  action: (owner: string, requestId: string) => Promise<unknown>,
  after?: () => void,
  requestId: string = crypto.randomUUID(),
) {
  if (busy.value) return;
  const current = ++epoch;
  const owner = id.value;
  loading.value = false;
  busy.value = true;
  error.value = "";
  try {
    await action(owner, requestId);
    if (current === epoch && active) after?.();
  } catch (e) {
    if (current === epoch && active) error.value = e instanceof Error ? e.message : String(e);
  } finally {
    if (current === epoch) {
      busy.value = false;
      const mutationError = error.value;
      await refresh(true);
      if (current === epoch && mutationError) error.value = mutationError;
    }
  }
}
function startCreate(category: Category) {
  editingItem.value = null;
  selectedCategory.value = category;
  error.value = "";
  createOpen.value = true;
}
function startGoalChat() {
  if (!createOpen.value) return;
  createOpen.value = false;
  chat.newSession(id.value);
  chat.getDraft().text =
    selectedCategory.value === "other"
      ? t("todos.chatPromptOther")
      : t("todos.chatPrompt", { category: categoryLabel.value });
  void router.push({ name: "chat", params: { agentId: id.value } });
}
function startManualCreate() {
  editingItem.value = null;
  selectedCategory.value = "other";
  draft.value = "";
  draftTime.value = "";
  draftRequest = null;
  showReminder.value = false;
  error.value = "";
  editorOpen.value = true;
}
function startEdit(item: TodoItem) {
  editingItem.value = {
    ...item,
    reminder: item.reminder ? { ...item.reminder, route: { ...item.reminder.route } } : null,
  };
  selectedCategory.value = "other";
  draft.value = item.text;
  draftTime.value = localTime(item.reminder?.at);
  originalEditTime.value = draftTime.value;
  showReminder.value = !!item.reminder;
  error.value = "";
  editorOpen.value = true;
}
function removeReminder() {
  draftTime.value = "";
  showReminder.value = false;
}
function submitEditor() {
  const text = draft.value.trim();
  if (!text) return;
  try {
    const item = editingItem.value;
    if (item) {
      const patch: { text: string; remindAt?: string | null } = { text };
      if (draftTime.value !== originalEditTime.value) patch.remindAt = instant(draftTime.value);
      void update(item, patch, () => {
        editorOpen.value = false;
      });
    } else {
      const at = instant(draftTime.value);
      const key = JSON.stringify([id.value, text, at]);
      if (draftRequest?.key !== key) draftRequest = { key, id: crypto.randomUUID() };
      void mutate(
        (agentId, requestId) =>
          window.openclaw.todos.add({ agentId, requestId, text, remindAt: at }),
        () => {
          draft.value = "";
          draftTime.value = "";
          draftRequest = null;
          showDone.value = false;
          editorOpen.value = false;
        },
        draftRequest.id,
      );
    }
  } catch (e) {
    error.value = (e as Error).message;
  }
}
function update(
  item: TodoItem,
  patch: { done?: boolean; text?: string; remindAt?: string | null },
  after?: () => void,
) {
  return mutate(
    (agentId, requestId) =>
      window.openclaw.todos.update({
        agentId,
        requestId,
        id: item.id,
        revision: item.revision,
        ...patch,
      }),
    after,
  );
}
function toggleDone(item: TodoItem, event: Event) {
  (event.target as HTMLInputElement).checked = item.done;
  void update(item, { done: !item.done });
}
function remove(item: TodoItem) {
  void mutate((agentId, requestId) =>
    window.openclaw.todos.delete({ agentId, requestId, id: item.id, revision: item.revision }),
  );
}
watch(
  id,
  (next) => {
    epoch++;
    loading.value = false;
    busy.value = false;
    items.value = [];
    hasLoaded.value = false;
    draft.value = "";
    draftTime.value = "";
    draftRequest = null;
    editingItem.value = null;
    editorOpen.value = false;
    createOpen.value = false;
    showDone.value = false;
    error.value = "";
    agents.selectAgent(next);
    void refresh();
  },
  { immediate: true },
);
function resume() {
  active = true;
  if (!timer)
    timer = setInterval(() => {
      if (!document.hidden) void refresh(true);
    }, 5000);
  void refresh(true);
}
function suspend() {
  active = false;
  epoch++;
  loading.value = false;
  busy.value = false;
  editorOpen.value = false;
  createOpen.value = false;
  if (timer) clearInterval(timer);
  timer = undefined;
}
onMounted(resume);
onActivated(resume);
onDeactivated(suspend);
onUnmounted(suspend);
</script>

<style scoped>
.todos-page {
  height: 100%;
  overflow-y: auto;
  color: var(--text-primary);
}
.todos-view {
  width: 100%;
  max-width: 840px;
  margin: 0 auto;
  padding: 44px 40px 80px;
}
.todos-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
}
.todos-header h1 {
  font-size: 36px;
  line-height: 1.2;
  font-weight: 650;
  letter-spacing: -0.8px;
}
.todo-more {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  letter-spacing: 2px;
  font-size: 14px;
}
.page-more {
  width: 38px;
  height: 38px;
  background: var(--bg-tertiary);
  color: var(--text-primary);
}
.todo-more:hover {
  background: var(--accent-subtle);
}
.todos-tracking {
  margin-top: 48px;
}
.tracking-heading {
  display: flex;
  align-items: center;
  gap: 13px;
  color: #148029;
  font-size: 18px;
  font-weight: 600;
}
.tracking-dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 25px;
  height: 25px;
  border-radius: 50%;
  background: color-mix(in srgb, currentColor 18%, transparent);
}
.tracking-dot > span {
  width: 6px;
  height: 6px;
  background: currentColor;
  border-radius: 50%;
}
.tracking-heading.muted {
  color: var(--text-secondary);
}
.todo-list {
  padding: 0;
  margin: 19px 0 0;
  list-style: none;
}
.todo-row {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding: 13px 0;
}
.todo-row > input {
  appearance: none;
  flex: 0 0 20px;
  width: 20px;
  height: 20px;
  margin: 4px 0 0 3px;
  border: 2px solid var(--text-secondary);
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
}
.todo-row > input:checked {
  appearance: auto;
  accent-color: var(--accent);
}
.todo-content {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  gap: 4px;
  background: none;
  border: 0;
  padding: 0;
  text-align: left;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.todo-label {
  font-size: 16px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.todo-label.done {
  text-decoration: line-through;
  color: var(--text-secondary);
}
.todo-description,
.todo-reminder {
  font-size: 14px;
  line-height: 1.6;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.row-more {
  opacity: 0;
  transition: opacity 0.12s;
}
.todo-row:hover .row-more,
.todo-row:focus-within .row-more,
.row-more[aria-expanded="true"] {
  opacity: 1;
}
.todos-empty {
  color: var(--text-secondary);
  font-size: 14px;
  margin: 24px 0 0 38px;
}
.todos-create {
  margin-top: 56px;
}
.todos-create h2 {
  font-size: 18px;
  line-height: 1.5;
  font-weight: 600;
}
.todo-categories {
  margin-top: 17px;
}
.todo-category {
  font: inherit;
  display: flex;
  align-items: center;
  gap: 16px;
  width: 100%;
  padding: 15px 8px 15px 0;
  background: transparent;
  border: 0;
  border-radius: 8px;
  color: var(--text-secondary);
  cursor: pointer;
  text-align: left;
}
.todo-category > span {
  color: var(--text-primary);
  font-size: 16px;
  flex: 1;
}
.todo-category:hover {
  background: var(--accent-subtle);
}
.category-chevron {
  color: var(--text-muted);
}
:global(.el-dialog.todo-create-dialog) {
  padding: 24px 26px 26px;
  border-radius: 42px;
  background: var(--bg-secondary);
  box-shadow:
    0 16px 44px rgb(0 0 0 / 18%),
    0 4px 14px rgb(0 0 0 / 6%);
}
:global(.todo-create-dialog .el-dialog__header) {
  padding: 0;
  margin: 0;
}
:global(.todo-create-dialog .el-dialog__body) {
  padding: 0;
}
:global(.el-overlay.todo-create-overlay) {
  background: rgb(0 0 0 / 12%);
}
:global(html.dark .el-overlay.todo-create-overlay) {
  background: rgb(0 0 0 / 45%);
}
.todo-create-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
}
.todo-create-header h2 {
  padding-top: 3px;
  color: var(--text-primary);
  font-size: 21px;
  font-weight: 600;
  line-height: 1.4;
  letter-spacing: -0.4px;
}
.todo-create-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 32px;
  width: 32px;
  height: 32px;
  border: 0;
  border-radius: 50%;
  background: var(--bg-primary);
  color: var(--text-primary);
  box-shadow: 0 3px 12px rgb(0 0 0 / 9%);
  cursor: pointer;
  transition: background 0.15s;
}
.todo-create-close:hover {
  background: var(--bg-tertiary);
}
.todo-create-description {
  margin: 22px 0;
  color: var(--text-secondary);
  font-size: 17px;
  line-height: 1.5;
  letter-spacing: 0;
}
.todo-create-start {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: 100%;
  min-height: 48px;
  padding: 12px 20px;
  border: 0;
  border-radius: 999px;
  background: #075bc7;
  color: #fff;
  font: inherit;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.5;
  cursor: pointer;
  transition:
    background 0.15s,
    transform 0.15s;
}
.todo-create-start:hover {
  background: #064fab;
}
.todo-create-start:active {
  transform: scale(0.99);
}
.todo-create-start:focus-visible,
.todo-create-close:focus-visible {
  outline: 3px solid #75adf5;
  outline-offset: 4px;
}
.todo-editor {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding-top: 4px;
}
.todo-editor textarea,
.todo-editor input {
  width: 100%;
  min-width: 0;
  padding: 10px 12px;
  font: inherit;
  color: var(--text-primary);
  background: var(--bg-primary);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
}
.todo-editor textarea {
  resize: vertical;
  min-height: 92px;
}
.todo-reminder-toggle {
  align-self: flex-start;
  border: 0;
  background: none;
  padding: 3px 0;
  font: inherit;
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
}
.todo-reminder-toggle:hover {
  color: var(--text-primary);
}
.todo-reminder-fields {
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.todo-date-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}
.todo-editor-hint {
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.6;
}
.todo-editor-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 6px;
}
.todo-button {
  padding: 8px 16px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg-primary);
  color: var(--text-primary);
  font: inherit;
  cursor: pointer;
}
.todo-button.primary {
  background: var(--settings-action-primary);
  color: var(--settings-action-primary-fg);
  border-color: var(--settings-action-primary);
}
button:disabled,
input:disabled {
  opacity: 0.5;
  cursor: default;
}
.todos-error {
  color: var(--danger);
  font-size: 13px;
  margin-top: 14px;
  overflow-wrap: anywhere;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
:global(html.dark .todos-page .tracking-heading:not(.muted)) {
  color: #72ca88;
}
@media (hover: none) {
  .row-more {
    opacity: 1;
  }
}
@media (max-width: 600px) {
  :global(.el-dialog.todo-create-dialog) {
    padding: 22px;
    border-radius: 32px;
  }
  .todo-create-description {
    font-size: 16px;
  }
  .todos-view {
    padding: 30px 24px 48px;
  }
  .todos-header h1 {
    font-size: 30px;
  }
  .todos-tracking {
    margin-top: 36px;
  }
  .todos-create {
    margin-top: 40px;
  }
  .todo-row {
    gap: 12px;
  }
}
</style>
