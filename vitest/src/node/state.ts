/**
 * The main thread's copy of the task tree.
 *
 * Workers send the tree once, when it is collected, then only changes:
 * `[task id, result]` pairs. The state keeps an index from id to task, so
 * applying a change is one lookup. The reporter reads from here.
 */
import type { File, Task, TaskResultPack } from '../runner/types.ts'
import type { SnapshotResult } from '../snapshot/state.ts'
import type { SerializedError } from '../utils/error.ts'

export class StateManager {
  filesMap = new Map<string, File>()
  idMap = new Map<string, Task>()
  snapshots: SnapshotResult[] = []
  errors: SerializedError[] = []

  collectFiles(files: File[]): void {
    for (const file of files) {
      this.filesMap.set(file.filepath, file)
      const index = (task: Task) => {
        this.idMap.set(task.id, task)
        if (task.type === 'suite') task.tasks.forEach(index)
      }
      index(file)
    }
  }

  /** Returns the tasks that changed. */
  updateTasks(packs: TaskResultPack[]): Task[] {
    const changed: Task[] = []
    for (const [id, result] of packs) {
      const task = this.idMap.get(id)
      if (!task) continue
      if (result) task.result = result
      else delete task.result
      changed.push(task)
    }
    return changed
  }

  /** Before a rerun in watch mode: these files start over. */
  clearFiles(paths: string[]): void {
    for (const path of paths) this.filesMap.delete(path)
    this.snapshots = this.snapshots.filter((s) => !paths.includes(s.filepath))
    this.errors = []
  }

  /** In the order of `paths`, not the order in which the workers finished. */
  getFiles(paths: string[] = [...this.filesMap.keys()]): File[] {
    return paths.map((path) => this.filesMap.get(path)).filter((file) => file !== undefined)
  }
}
