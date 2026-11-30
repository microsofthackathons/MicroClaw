<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    :stroke-width="strokeWidth"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path
      v-if="category === 'health'"
      d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z"
    />
    <template v-else-if="category === 'relationships'">
      <circle cx="9" cy="7" r="3" />
      <path d="M3 21v-3a6 6 0 0 1 12 0v3M16 4a3 3 0 0 1 0 6M17 14a5 5 0 0 1 4 5v2M3 21h12" />
    </template>
    <path
      v-else-if="category === 'finance'"
      d="M12 2v20M18 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"
    />
    <template v-else-if="category === 'career'">
      <rect x="2" y="7" width="20" height="14" rx="3" />
      <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M2 12a28 28 0 0 0 20 0" />
    </template>
    <template v-else-if="category === 'interests'">
      <path
        d="M12 3a9 9 0 1 0 0 18h1a2 2 0 0 0 1.4-3.4A1.5 1.5 0 0 1 15.5 15H17a4 4 0 0 0 4-4c0-4.4-4-8-9-8Z"
      />
      <circle cx="7.5" cy="9.5" r=".7" />
      <circle cx="11" cy="6.5" r=".7" />
      <circle cx="15" cy="7.5" r=".7" />
      <circle cx="6.5" cy="13.5" r=".7" />
    </template>
    <path
      v-else-if="category === 'productivity'"
      d="M5 16V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v11M5 16h14l3 5H2l3-5Z"
    />
    <template v-else>
      <rect x="3" y="3" width="18" height="18" rx="4" />
      <path d="m7 12 3 3 7-7" />
    </template>
  </svg>
</template>
<script setup lang="ts">
withDefaults(defineProps<{ category: string; size?: number; strokeWidth?: number }>(), {
  size: 24,
  strokeWidth: 1.7,
});
</script>
