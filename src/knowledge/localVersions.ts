import { localExports, type LocalBinding, type LocalExport, type LocalInventory } from "../app/desktop/localLlm";
import { useAppStore } from "../app/state";

/** 手选、回滚会追加目录；替换同路径模型时先清掉旧的父版本和抽检结论。 */
export function includeLocalVersion(catalog: LocalInventory, current: LocalInventory): LocalInventory {
  const added = current.models[0];
  if (current.root !== catalog.root || !added) throw new Error("项目或模型已改变，请刷新后重新选择。");
  const parents = { ...catalog.parents }, assessments = { ...catalog.assessments };
  delete parents[added.path];
  delete assessments[added.path];
  return {
    ...catalog, models: [added, ...catalog.models.filter((m) => m.path !== added.path)],
    parents: { ...parents, ...current.parents }, assessments: { ...assessments, ...current.assessments },
  };
}

/** 未知结论的旧版客户端导出也需要复核；普通外部基座不假定做过抽检。 */
export function reviewWarning(model: LocalExport, passed: boolean | undefined) {
  if (passed === false) return "抽检发现空回答或退化";
  if (passed !== true && /^output\/box-(sft|pretrain)-[^/]+\/best$/.test(model.path)) return "无法核实此版本的抽检结论";
  return "";
}

function sameVersion(actual: LocalExport | undefined, expected: LocalExport) {
  return actual?.path === expected.path && actual.stamp === expected.stamp && actual.modifiedMs === expected.modifiedMs;
}

/** 回滚复核子版本的训练记录以及父版本本身；只有最后一次核对成功才提交聊天绑定。 */
export async function switchLocalVersion(binding: LocalBinding, catalog: LocalInventory, rollback: boolean,
  reviewed: boolean, isOpen: () => boolean) {
  const initial = useAppStore.getState();
  const selected = binding.model;
  const target = rollback ? catalog.parents[selected.path] : selected;
  const changed = "模型或训练记录已改变，未切换，请刷新后重新选择。";
  if (binding.root !== catalog.root || !target || !sameVersion(catalog.models.find((m) => m.path === selected.path), selected)) throw new Error(changed);
  const expected = catalog.assessments[target.path];
  if (reviewWarning(target, expected) && !reviewed) throw new Error("请先复核目标版本的抽检情况。");
  const stillOpen = () => isOpen() && useAppStore.getState().cachePath === initial.cachePath;
  if (!stillOpen()) return null;
  if (rollback) {
    const child = await localExports(binding.root, selected.path);
    if (!stillOpen()) return null;
    if (child.root !== binding.root || !sameVersion(child.models[0], selected) || !sameVersion(child.parents[selected.path], target)) throw new Error(changed);
  }
  const current = await localExports(binding.root, target.path);
  if (!stillOpen()) return null;
  const found = current.models[0];
  if (current.root !== binding.root || !sameVersion(found, target) || current.assessments[target.path] !== expected) throw new Error(changed);
  const state = useAppStore.getState();
  if (state.localBinding !== initial.localBinding || state.model !== initial.model) throw new Error("聊天绑定已改变，未覆盖新的选择。");
  const next = includeLocalVersion(catalog, current);
  state.bindLocalModel({ ...binding, model: found });
  return next;
}
