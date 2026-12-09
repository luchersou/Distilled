/**
 * Actions and models: grouping state with the code that changes it.
 *
 * An action is a function whose writes form one batch, and whose reads
 * subscribe to nothing (calling it from an effect must not make the effect
 * depend on what the action happened to read).
 *
 * A model is a factory of signals, computeds, effects and actions:
 *
 *   const Counter = createModel((start: number) => {
 *     const count = signal(start)
 *     effect(() => console.log(count.value))   // owned by the model
 *     return { count, increment() { count.value++ } }   // becomes an action
 *   })
 *   const c = new Counter(0); c.increment(); c[Symbol.dispose]()
 *
 * The effects the factory creates are captured (see `runtime.capturedEffects`
 * in the Effect constructor), so disposing the model disposes them all.
 */
import { batch } from './batch.ts'
import type { Effect } from './effect.ts'
import { runtime, untracked } from './graph.ts'
import type { ReadonlySignal } from './signal.ts'

export function action<TArgs extends unknown[], TReturn>(fn: (...args: TArgs) => TReturn): (...args: TArgs) => TReturn {
  return function actionWrapper(this: unknown, ...args: TArgs) {
    return batch(() => untracked(() => fn.apply(this, args)))
  }
}

/** A model holds only signals, actions, and objects of them. */
type ValidateModel<TModel> = {
  [K in keyof TModel]: TModel[K] extends ReadonlySignal<unknown>
    ? TModel[K]
    : TModel[K] extends (...args: any[]) => any
      ? TModel[K]
      : TModel[K] extends object
        ? ValidateModel<TModel[K]>
        : `Property '${K & string}' is not a Signal, Action, or an object that contains only Signals and Actions.`
}

export type Model<TModel> = ValidateModel<TModel> & { [Symbol.dispose](): void }
export type ModelFactory<TModel, TArgs extends any[] = []> = (...args: TArgs) => ValidateModel<TModel>
export type ModelConstructor<TModel, TArgs extends any[] = []> = new (...args: TArgs) => Model<TModel>

export function createModel<TModel, TArgs extends any[] = []>(factory: ModelFactory<TModel, TArgs>): ModelConstructor<TModel, TArgs> {
  // Callable with or without `new`: a function returning an object works for both.
  return function SignalModel(...args: TArgs): Model<TModel> {
    const parentEffects = runtime.capturedEffects
    const effects: Effect[] = []
    runtime.capturedEffects = effects
    let model: Model<TModel>
    try {
      model = factory(...args) as Model<TModel>
    } catch (err) {
      for (const effect of effects) effect.dispose()
      throw err
    } finally {
      // A model made inside another belongs to it too.
      runtime.capturedEffects = parentEffects
      parentEffects?.push(...effects)
    }
    wrapInActions(model as Record<string, unknown>, new Set())
    model[Symbol.dispose] = action(() => {
      for (const effect of effects.splice(0)) effect.dispose()
    })
    return model
  } as unknown as ModelConstructor<TModel, TArgs>
}

/** Turns every method into an action, recursing into plain nested objects (not signals). */
function wrapInActions(object: Record<string, unknown>, visited: Set<object>): void {
  visited.add(object)
  for (const [key, value] of Object.entries(object)) {
    if (typeof value === 'function') {
      object[key] = action(value as (...args: unknown[]) => unknown)
    } else if (typeof value === 'object' && value !== null && !('brand' in value) && !visited.has(value)) {
      wrapInActions(value as Record<string, unknown>, visited)
    }
  }
}
