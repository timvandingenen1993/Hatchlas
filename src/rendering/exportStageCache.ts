/**
 * Keeps an export's global stages (terrain with water, rivers, mountain
 * drawing, vegetation, ...) between the passes of one worker, so a pass
 * rebuilds only the stages an edit changed. Inputs are compared by identity:
 * a stage built on a kept stage's value stays valid exactly as long as that
 * value does, and settings go in as their stage key.
 */
export class ExportStageCache {
  private readonly stages = new Map<string, { inputs: readonly unknown[]; value: unknown }>();

  /** The value `stage` was last stored with, if it was built from the same inputs. */
  get<T>(stage: string, inputs: readonly unknown[]): T | undefined {
    const kept = this.stages.get(stage);
    if (!kept || kept.inputs.length !== inputs.length) return undefined;
    return kept.inputs.every((input, index) => Object.is(input, inputs[index]))
      ? kept.value as T
      : undefined;
  }

  /** Whether `stage` was last stored with this setting among its inputs, whatever the others were. */
  hasSetting(stage: string, setting: string): boolean {
    return this.stages.get(stage)?.inputs.includes(setting) ?? false;
  }

  set<T>(stage: string, inputs: readonly unknown[], value: T): T {
    this.stages.set(stage, { inputs, value });
    return value;
  }

  /** The kept value for these inputs, or a newly built one. */
  use<T>(stage: string, inputs: readonly unknown[], build: () => T): T {
    return this.get<T>(stage, inputs) ?? this.set(stage, inputs, build());
  }
}

/** Whether two sets of typed arrays hold the same values under the same names. */
export function sameArrayFields(a: object | undefined, b: object | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const left = Object.entries(a);
  if (left.length !== Object.keys(b).length) return false;
  return left.every(([name, value]) => {
    const other = (b as Record<string, unknown>)[name];
    if (!ArrayBuffer.isView(value) || !ArrayBuffer.isView(other)) return Object.is(value, other);
    const first = value as unknown as ArrayLike<number>;
    const second = other as unknown as ArrayLike<number>;
    if (first.length !== second.length) return false;
    for (let index = 0; index < first.length; index++) {
      if (first[index] !== second[index]) return false;
    }
    return true;
  });
}
