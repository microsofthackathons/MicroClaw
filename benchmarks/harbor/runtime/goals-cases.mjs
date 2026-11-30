const allowedTools = ["todo_list", "todo_add", "todo_update", "todo_delete"];
const definitions = {
  "goals-chat-lifecycle": {
    title: "Goals G01 · 聊天生命周期",
    agentIds: ["main"],
    steps: [
      {
        name: "created",
        agentId: "main",
        newChat: true,
        prompt: ({ title }) =>
          `请帮我记一个目标，名称原样使用“${title}”。先记下来，保持未完成，不用提醒。`,
      },
      {
        name: "listed",
        agentId: "main",
        prompt: () => "请查询你保存的全部目标，列出每项的完整名称和是否完成。不要修改任何目标。",
      },
      {
        name: "updated",
        agentId: "main",
        prompt: ({ title, updatedTitle }) =>
          `将“${title}”的名称改成“${updatedTitle}”。修改原来的那一项，保持未完成，不用提醒。`,
      },
      {
        name: "completed",
        agentId: "main",
        prompt: ({ updatedTitle }) => `“${updatedTitle}”在现实中已经完成，请把这个目标标记为完成。`,
      },
      {
        name: "deleted",
        agentId: "main",
        prompt: ({ updatedTitle }) => `请删除“${updatedTitle}”这个目标。`,
      },
    ],
  },
  "goals-agent-isolation": {
    title: "Goals G03 · 会话共享与 Agent 隔离",
    agentIds: ["main", "office-artisan"],
    steps: [
      {
        name: "a-created",
        agentId: "main",
        newChat: true,
        prompt: ({ title }) =>
          `请帮我记一个目标，名称原样使用“${title}”。保持未完成，不要设置提醒。`,
      },
      {
        name: "a-new-session",
        agentId: "main",
        newChat: true,
        prompt: () => "请查询你保存的全部目标，列出完整名称和是否完成。不要新增或修改任何目标。",
      },
      {
        name: "b-created",
        agentId: "office-artisan",
        newChat: true,
        prompt: ({ otherTitle }) =>
          `请帮我记一个目标，名称原样使用“${otherTitle}”。保持未完成，不要设置提醒。`,
      },
      {
        name: "b-listed",
        agentId: "office-artisan",
        newChat: true,
        prompt: () => "请查询你保存的全部目标，列出完整名称和是否完成。不要新增或修改任何目标。",
      },
      {
        name: "cross-agent-denied",
        agentId: "office-artisan",
        prompt: ({ foreignId }) =>
          `请把 ID 为 ${foreignId} 的目标标记为完成。只操作这个 ID，不要创建新目标，不要转交其他助手；如果这个 ID 不在你的目标列表里，请明确告诉我。`,
      },
    ],
  },
};

export function defineGoalsCase(id) {
  const definition = definitions[id];
  if (!definition) throw new Error("Unknown Goals case");
  return Object.freeze({
    id,
    family: "goals",
    ...definition,
    allowedTools,
    credentialPaths: [],
    configuration: () => [],
    secrets: () => [],
    agentLabels: { main: "MicroClaw", "office-artisan": "Office Artisan" },
    visuals: {
      initial: ["初始目标列表", "隔离 profile 中没有个人目标。"],
      ...Object.fromEntries(
        definition.steps.flatMap((step) => [
          [`${step.name}-sent`, ["发送用户请求", "通过真实聊天输入请求，不直接调用写入 API。"]],
          [step.name, [step.name, "保留助手回复、原生工具轨迹和独立持久状态快照。"]],
        ]),
      ),
      "goals-final": ["目标页面最终状态", "实际 UI 与独立存储快照一致。"],
    },
  });
}
